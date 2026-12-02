import { describe, expect, it } from 'vitest';
import { grades, promptFor, report, schedule, type Definition, type Turn } from '../src/evaluations/experiment.js';

const digest = 'a'.repeat(64);
const sample: Definition['cases'][number] = { sha256: digest, created_at: '2026-01-01', title: 'Preflight', input: 'Summarize the packet',
  checks: [{ kind: 'json_field', field: 'preflight', label: 'Required command', expected: 'hidden-gold-command' }], source_task_id: 'tsk_parent' };
const template = { template_id: 'tpl_example', version: 1, source_task_id: 'tsk_parent' };
const revision = { ...template, definition_sha256: digest, agent_ref: 'node~profile', soul: 'Careful', identity: 'Analyst', omitted: [] };
const def: Definition = { protocol: 'hive-evaluation/2', request: { purpose: 'compare_reviewer', cases: [digest], baseline: template, candidate: template, model: 'fixture', repeats: 2,
  budget: { input_tokens: 3000, output_tokens: 300, seconds: 120 } }, baseline: revision, candidate: revision, cases: [sample] };
const turns = (): Turn[] => schedule(def).map(row => ({ ...row, ardent_id: null, started_ms: row.seq * 1000, result: null }));

describe('matched workflow evaluations', () => {
  it('counterbalances the arms and keeps reference answers out of each model request', () => {
    const rows = turns();
    expect(rows.map(r => r.arm[0] + r.role)).toEqual(['bproduce','cproduce','creview','crevise','cproduce','creview','crevise','bproduce']);
    expect(promptFor(def,rows[0]!,[])).toBe(sample.input);
    expect(promptFor(def,rows[2]!,[])).toBeNull();
    expect(promptFor(def,rows[0]!,[])).not.toContain('hidden-gold-command');
  });
  it('scores final defects, accounts for all role calls, and preserves missing meters and incomplete pairs', () => {
    const rows = turns();
    for (const t of rows.slice(0,4)) t.result = { state: 'completed', answer: t.role === 'revise' ? '{"preflight":"hidden-gold-command"}' : '{}',
      finished_ms: t.started_ms! + 100, runtime_ms: 100, queue_ms: 2, attempts: 1, model_requests: [], issue: null,
      input_tokens: 20, output_tokens: t.role === 'review' ? null : 5 };
    const results = report(def, rows);
    expect(results.pairs[0]?.candidate).toMatchObject({ corrected: ['Required command'], defects: 0, input_tokens: 60, output_tokens: null });
    expect(results.pairs[0]?.delta.defects).toBe(-1);
    expect(results.coverage).toMatchObject({ planned: 2, fully_scored: 1 });
    expect(results.conclusion).toBe('inconclusive');
    expect(grades({ ...sample, checks: [{ kind: 'human', label: 'Readable', criterion: 'Actionable' }] },'answer')[0]?.passed).toBeNull();
  });
  it('resolves a human criterion only for its graded answer and keeps the severity attached', () => {
    const definition: Definition = { ...def, protocol:'hive-evaluation/3', cases:[{ ...sample, checks:[{
      kind:'human',label:'Actionable',criterion:'Operator can execute the prerequisite',severity:'major'
    }] }] };
    const rows=turns();
    for(const row of rows) row.result={ state:'completed',answer:'Returned brief',finished_ms:1100,runtime_ms:100,queue_ms:1,attempts:1,model_requests:[],
      issue:null,input_tokens:10,output_tokens:4,provider_retries:0 };
    const blind=report(definition,rows,[{seq:1,check_index:0,passed:0},{seq:4,check_index:0,passed:1}]);
    expect(blind.pairs[0]!.baseline.checks).toEqual([{label:'Actionable',passed:false,severity:'major'}]);
    expect(blind.pairs[0]!.delta.defects).toBe(-1);
    expect(blind.pairs[1]!.delta.defects).toBeNull();
  });

  it('exposes reviewer claims against a passing field as well as unscored claims', () => {
    const definition: Definition = {...def,protocol:'hive-evaluation/3'};
    const rows=turns();
    for(const row of rows.slice(0,4)) row.result={state:'completed',answer:'{"preflight":"hidden-gold-command"}',finished_ms:2000,
      input_tokens:10,output_tokens:3,queue_ms:0,runtime_ms:50,attempts:1,model_requests:[],issue:null};
    const issue={quote:'command',source:'A1',issue:'Check the command'};
    rows[2]!.result!.answer=JSON.stringify({findings:[{...issue,field:'preflight'},{...issue,field:'tone'}]});
    expect(report(definition,rows).pairs[0]!.candidate.reviewer_findings?.map(f=>f.assessment)).toEqual(['draft_passed_check','outside_scored_rubric']);
  });

  it('does not award inherited JSON properties or score malformed output', () => {
    expect(grades(sample, 'broken')).toEqual([{ label: 'Required command', passed: null }, { label: 'Bare JSON object', passed: false }]);
    expect(grades(sample, '```json\n{"preflight":"hidden-gold-command"}\n```')).toEqual([{ label: 'Required command', passed: true }, { label: 'Bare JSON object', passed: false }]);
    expect(grades(sample, '{}')[0]?.passed).toBe(false);
  });
});
