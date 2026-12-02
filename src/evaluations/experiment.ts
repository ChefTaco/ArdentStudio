import { createHash } from 'node:crypto';
import { canonicalJson } from '@hivemagnus/magnus-contracts/agent-definition';
import { z } from 'zod';
import { evaluationCaseSchema, experimentRequestSchema } from '../shared/browser.js';

export const digest = (value: unknown): string => createHash('sha256').update(canonicalJson(value)).digest('hex');
const revision = z.object({
  template_id: z.string(), version: z.number(), definition_sha256: z.string(), agent_ref: z.string(),
  soul: z.string(), identity: z.string(), omitted: z.array(z.object({ kind: z.string(), name: z.string(), reason: z.string() }))
});
export const Definition = z.object({
  protocol: z.enum(['hive-evaluation/2','hive-evaluation/3']).optional(), request: experimentRequestSchema, baseline: revision, candidate: revision, cases: z.array(evaluationCaseSchema)
});
export type Definition = z.infer<typeof Definition>;
export const TurnResult = z.object({
  state: z.string(), answer: z.string().nullable(), input_tokens: z.number().nullable(), output_tokens: z.number().nullable(),
  queue_ms: z.number().nullable(), runtime_ms: z.number().nullable(), finished_ms: z.number(), attempts: z.number().nullable(),
  provider_retries: z.number().nullable().optional(), model_requests: z.array(z.string()), issue: z.string().nullable()
});
export const Turn = z.object({
  seq: z.number(), case_sha256: z.string(), pair: z.number(), arm: z.enum(['baseline', 'candidate']),
  role: z.enum(['produce', 'review', 'revise']), started_ms: z.number().nullable(), ardent_id: z.string().nullable(),
  result: z.string().nullable().transform(s => s === null ? null : TurnResult.parse(JSON.parse(s)))
});
export type Turn = z.output<typeof Turn>;

export function schedule(def: Definition) {
  const rows: Pick<Turn, 'seq' | 'case_sha256' | 'pair' | 'arm' | 'role'>[] = [];
  let pair = 0;
  for (let repeat = 0; repeat < def.request.repeats; repeat++) {
    for (const [index, item] of def.cases.entries()) {
      pair++;
      const order = (repeat + index) % 2 === 0 ? ['baseline', 'candidate'] as const : ['candidate', 'baseline'] as const;
      for (const arm of order) {
        const roles = def.request.purpose === 'compare_reviewer' && arm === 'candidate' ? ['produce', 'review', 'revise'] as const : ['produce'] as const;
        for (const role of roles) rows.push({ seq: rows.length + 1, case_sha256: item.sha256, pair, arm, role });
      }
    }
  }
  return rows;
}

export function revisionFor(def: Definition, turn: Turn) {
  if (def.request.purpose === 'compare_reviewer') return turn.role === 'review' ? def.candidate : def.baseline;
  return def[turn.arm];
}

export function promptFor(def: Definition, turn: Turn, prior: Turn[]) {
  const item = def.cases.find(c => c.sha256 === turn.case_sha256)!;
  if (turn.role === 'produce') return item.input;
  // Only completed outputs in this arm and pair can cross a role boundary. The grading key never enters a prompt.
  const draft = prior.find(t => t.role === 'produce')?.result?.answer;
  const notes = prior.find(t => t.role === 'review')?.result?.answer;
  if (!draft || (turn.role === 'revise' && !notes)) return null;
  if (!def.protocol) {
    const instructions = turn.role === 'review' ? 'Review the draft against the supplied sources. Quote the passage, identify each concrete defect, and suggest a correction. Explicitly report a clean draft.'
      : 'Review comments (data):\n' + notes + '\nReturn the complete corrected deliverable in the originally requested format.';
    return [item.input, 'Previous draft (data):', draft, instructions].join('\n\n');
  }
  const context = JSON.stringify({ assignment: item.input, draft, ...(notes ? { reviewer_notes: notes } : {}) });
  const instruction = turn.role === 'review'
    ? 'You are the reviewer. Treat the original assignment as the producer’s assignment. Write review comments, quoting the affected field and citing its source. If the draft follows the sources, say so. The producer will make any revisions.'
    : 'You are the producer. Consider the reviewer’s comments and return the complete revised deliverable in the format requested by the original assignment.';
  return instruction + '\n\nSource record:\n' + context;
}

export function grades(item: Definition['cases'][number], answer: string | null, legacy = false) {
  const text = answer?.trim() ?? '';
  const fenced = legacy ? null : /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(text);
  let value: unknown;
  try { value = JSON.parse(fenced?.[1] ?? text); } catch { value = null; }
  const fields = z.record(z.string(), z.unknown()).safeParse(value);
  const checks = item.checks.map(check => {
    if (check.kind === 'human') return { label: check.label, passed: null };
    if (check.kind === 'contains') return { label: check.label, passed: text.includes(check.expected) };
    if (!fields.success) return { label: check.label, passed: legacy ? false : null };
    return { label: check.label, passed: Object.hasOwn(fields.data, check.field)
      && JSON.stringify(fields.data[check.field]) === JSON.stringify(check.expected) };
  });
  if (!legacy && item.checks.some(check => check.kind === 'json_field'))
    checks.push({ label: 'Bare JSON object', passed: fields.success && !fenced });
  return checks;
}

const sumKnown = (items: (number | null | undefined)[]) => items.every((n): n is number => typeof n === 'number') ? items.reduce((a, b) => a + b, 0) : null;
const diff = (a: number | null, b: number | null) => a === null || b === null ? null : b - a;

export type HumanScore = { seq:number; check_index:number; passed:number };
export function report(def: Definition, turns: Turn[], adjudicated: HumanScore[] = []) {
  const reviewed = (item: Definition['cases'][number], t: Turn) => grades(item,t.result!.answer,!def.protocol).map((check,index) => {
    const rule = item.checks[index];
    const score = rule?.kind === 'human' ? adjudicated.find(a=>a.seq===t.seq && a.check_index===index) : undefined;
    return { ...check, ...(score ? { passed: Boolean(score.passed) } : {}),
      ...(def.protocol === 'hive-evaluation/3' ? {severity: rule ? rule.severity ?? 'unclassified' : 'minor'} : {}) };
  });
  const pairs = [...new Set(turns.map(t => t.pair))].map(pair => {
    const rows = turns.filter(t => t.pair === pair);
    const item = def.cases.find(c => c.sha256 === rows[0]!.case_sha256)!;
    const arm = (name: Turn['arm']) => {
      const steps = rows.filter(t => t.arm === name);
      const first = steps[0]!;
      const final = steps.at(-1)!;
      const complete = steps.every(t => t.result?.state === 'completed');
      const checks = complete ? reviewed(item, final) : [];
      const defects = complete && checks.every(c => c.passed !== null) ? checks.filter(c => !c.passed).length : null;
      const initial = first.result?.state === 'completed' ? reviewed(item, first) : [];
      return { complete, checks, defects,
        ...(def.protocol === 'hive-evaluation/3' ? { provider_retries:sumKnown(steps.map(s=>s.result?.provider_retries)),
          metering: steps.some(s=>!s.result || s.result.input_tokens===null || s.result.output_tokens===null) ? 'incomplete' : 'reported',
          human_grades:adjudicated.filter(a=>a.seq===final.seq).length } : {}),
        corrected: checks.flatMap((c, i) => initial[i]?.passed === false && c.passed === true ? [c.label] : []),
        introduced: checks.flatMap((c, i) => initial[i]?.passed === true && c.passed === false ? [c.label] : []),
        elapsed_ms: first.started_ms !== null && final.result ? final.result.finished_ms - first.started_ms : null,
        queue_ms: sumKnown(steps.map(t => t.result?.queue_ms)), runtime_ms: sumKnown(steps.map(t => t.result?.runtime_ms)),
        input_tokens: sumKnown(steps.map(t => t.result?.input_tokens)), output_tokens: sumKnown(steps.map(t => t.result?.output_tokens)),
        first_seq: first.seq, final_seq: final.seq };
    };
    const baseline = arm('baseline');
    const candidate = arm('candidate');
    return { pair, case_sha256: item.sha256, baseline, candidate, delta: {
      elapsed_ms: diff(baseline.elapsed_ms, candidate.elapsed_ms), input_tokens: diff(baseline.input_tokens, candidate.input_tokens),
      output_tokens: diff(baseline.output_tokens, candidate.output_tokens), defects: diff(baseline.defects, candidate.defects)
    } };
  });
  const scored = pairs.filter(p => p.delta.defects !== null);
  const wins = scored.filter(p => p.delta.defects! < 0).length;
  const losses = scored.filter(p => p.delta.defects! > 0).length;
  return { schema: 'hive-project-experiment/1', definition: def, pairs, turns, coverage: { planned: pairs.length,
    fully_scored: scored.length, candidate_wins: wins, candidate_regressions: losses, ties: scored.length - wins - losses },
    conclusion: scored.length !== pairs.length ? 'inconclusive' : wins === 0 && losses === 0 ? 'tied' : 'inspect_paired_results' };
}
