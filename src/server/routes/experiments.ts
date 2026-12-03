import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ardentPreviewSubmitSchema } from '@hivemagnus/magnus-contracts/ardent-service';
import { verifyExecutionReceipt } from '../../templates/execution-receipt.js';
import { MagnusError } from '../../clients/magnus.js';
import { Definition, Turn, TurnResult, digest, promptFor, report, revisionFor, schedule } from '../../evaluations/experiment.js';
import { effectiveTemplateDefinition } from '../../templates/definition.js';
import { blindGradeRequestSchema, evaluationCaseInputSchema, experimentRequestSchema } from '../../shared/browser.js';
import { actorOf, personOf, requireActive, requireProject, type AppDeps } from '../deps.js';
import { ApiError, notFound } from '../errors.js';
import type { createRouter } from '../routing.js';

const stored = z.object({ id: z.string(), project_id: z.string(), created_by: z.string(), definition: z.string(), sha256: z.string() });
const attempts = z.object({ model_attempts: z.array(z.object({ request_id: z.string().nullable(), retries:z.number().int().nonnegative().optional(), started_ms: z.number(),
  usage: z.object({ promptTokens: z.number().int().nonnegative(), completionTokens: z.number().int().nonnegative() }).nullish().catch(null) })) });
type Request = z.infer<typeof experimentRequestSchema>;

export function experimentRoutes(register: ReturnType<typeof createRouter>, { store, magnus }: AppDeps): void {
  const load = (project: string, id: string) => {
    const row = store.db.prepare('SELECT * FROM project_experiments WHERE project_id=? AND id=?').get(project, id);
    if (!row) throw notFound('Project experiment');
    const experiment = stored.parse(row);
    const definition = Definition.parse(JSON.parse(experiment.definition));
    const turns = z.array(Turn).parse(store.db.prepare('SELECT * FROM experiment_turns WHERE experiment_id=? ORDER BY seq').all(id));
    const human = z.array(z.object({ seq:z.number(), check_index:z.number(), passed:z.number() })).parse(store.db.prepare(
      'SELECT seq,check_index,passed FROM experiment_grades WHERE experiment_id=? AND passed IS NOT NULL').all(id));
    return { experiment, definition, turns, human };
  };
  const snapshot = ({ experiment, definition, turns, human }: ReturnType<typeof load>) => ({
    id: experiment.id, sha256: experiment.sha256, state: turns.every(t => t.result) ? 'finished' : turns.some(t => t.started_ms !== null) ? 'running' : 'ready',
    report: report(definition, turns, human)
  });

  async function freeze(projectId: string, spec: Request['baseline']) {
    const version = store.templates.version(spec.template_id, spec.version);
    if (!version || version.kind !== 'agent') throw notFound('Agent template version');
    const source = store.tasks.get(spec.source_task_id);
    if (source?.project_id !== projectId || !source.ardent.agent_ref) throw notFound('Project agent task');
    const { definition, omitted } = await effectiveTemplateDefinition(store,version);
    return { template_id: spec.template_id, version: spec.version, definition_sha256: definition.sha256, persona_sha256: definition.persona.sha256,
      agent_ref: source.ardent.agent_ref, soul: definition.persona.soul_md, identity: definition.persona.identity_md, omitted };
  }

  register('POST', '/projects/{projectId}/experiments', async (_c, { params, body, principal, idempotencyKey }) => {
    const project = requireActive(requireProject(store, params.projectId));
    const actor = actorOf(principal);
    const request = experimentRequestSchema.parse(body);
    const cases = request.cases.map(sha256 => {
      const row = store.db.prepare('SELECT payload,created_at FROM evaluation_cases WHERE project_id=? AND sha256=?').get(project.id, sha256);
      if (!row) throw notFound('Evaluation case');
      const saved = z.object({ payload: z.string(), created_at: z.string() }).parse(row);
      return { ...evaluationCaseInputSchema.parse(JSON.parse(saved.payload)), created_at: saved.created_at, sha256 };
    });
    const [baseline, candidate] = await Promise.all([freeze(project.id, request.baseline), freeze(project.id, request.candidate)]);
    const definition = Definition.parse({ protocol: 'hive-evaluation/3', sampling:{temperature:0,top_p:1,seed:0,thinking:false}, case_set_sha256:digest(request.cases), request, baseline, candidate, cases });
    const id = randomUUID();
    store.tx(() => {
      store.db.prepare('INSERT INTO project_experiments VALUES (?,?,?,?,?,?)').run(id, project.id, digest(definition), JSON.stringify(definition), actor.userId, store.clock.now().toISOString());
      const add = store.db.prepare('INSERT INTO experiment_turns (experiment_id, seq,case_sha256,pair,arm,role) VALUES (?,?,?,?,?,?)');
      const addGrade = store.db.prepare('INSERT INTO experiment_grades(id,experiment_id,seq,check_index) VALUES (?,?,?,?)');
      for (const t of schedule(definition)) {
        add.run(id,t.seq,t.case_sha256,t.pair,t.arm,t.role);
        if (t.role !== 'review') definition.cases.find(c=>c.sha256===t.case_sha256)!.checks.forEach((check,index)=>{
          if (check.kind === 'human') addGrade.run(randomUUID(),id,t.seq,index);
        });
      }
      store.record(actor, 'experiment.create', { type: 'project', id: project.id }, { experiment_id: id }, idempotencyKey);
    });
    return { status: 201, body: snapshot(load(project.id, id)) };
  });
  register('GET', '/projects/{projectId}/experiments', (_c, { params }) => {
    const project = requireProject(store, params.projectId);
    const experiments = store.db.prepare(`SELECT e.id,e.created_at,CASE WHEN NOT EXISTS
      (SELECT 1 FROM experiment_turns t WHERE t.experiment_id=e.id AND t.result IS NULL) THEN 'finished'
      WHEN EXISTS (SELECT 1 FROM experiment_turns t WHERE t.experiment_id=e.id AND t.started_ms IS NOT NULL) THEN 'running' ELSE 'ready' END AS state
      FROM project_experiments e WHERE e.project_id=? ORDER BY e.created_at DESC,e.id DESC LIMIT 100`).all(project.id);
    return { body: { experiments } };
  });
  register('GET','/projects/{projectId}/experiments/{experimentId}/blind-grades',(_c,{params}) => {
    const { definition,turns,experiment } = load(requireProject(store,params.projectId).id,params.experimentId!);
    const rows = z.array(z.object({id:z.uuid(),seq:z.number(),check_index:z.number()})).parse(store.db.prepare(
      'SELECT id,seq,check_index FROM experiment_grades WHERE experiment_id=? AND passed IS NULL ORDER BY id').all(experiment.id));
    const pending = rows.flatMap(row=>{
      const turn = turns.find(t=>t.seq===row.seq)!;
      const item = definition.cases.find(c=>c.sha256===turn.case_sha256)!;
      const check = item.checks[row.check_index];
      return turn.result?.state==='completed' && turn.result.answer && check?.kind==='human'
        ? [{id:row.id,prompt:item.input,answer:turn.result.answer,label:check.label,criterion:check.criterion}] : [];
    });
    return {body:{pending}};
  });
  register('POST','/projects/{projectId}/experiments/{experimentId}/blind-grades/{gradeId}',(_c,{params,principal,body,idempotencyKey}) => {
    const project = requireActive(requireProject(store,params.projectId));
    const {experiment,turns} = load(project.id,params.experimentId!);
    const row = store.db.prepare('SELECT seq,passed FROM experiment_grades WHERE id=? AND experiment_id=?').get(params.gradeId!,experiment.id);
    if (!row) throw notFound('Evaluation criterion');
    const {seq,passed} = z.object({seq:z.number(),passed:z.number().nullable()}).parse(row);
    const value = Number(blindGradeRequestSchema.parse(body).passed);
    if (!turns.some(t=>t.seq===seq && t.result?.state==='completed')) throw new ApiError(409,'ANSWER_PENDING','Wait for a completed answer');
    if (passed!==null && passed!==value) throw new ApiError(409,'GRADE_ALREADY_RECORDED','A decision already exists for this criterion');
    const actor=actorOf(principal);
    store.tx(()=>{
      const saved=store.db.prepare('UPDATE experiment_grades SET passed=?,graded_by=?,graded_at=? WHERE id=? AND passed IS NULL').run(value,actor.userId,store.clock.now().toISOString(),params.gradeId!);
      if(saved.changes) store.record(actor,'experiment.grade',{type:'project',id:project.id},{experiment_id:experiment.id,grade_id:params.gradeId},idempotencyKey);
    });
    return {body:{ok:true}};
  });
  register('GET', '/projects/{projectId}/experiments/{experimentId}', (_c, { params }) => ({
    body: snapshot(load(requireProject(store, params.projectId).id, params.experimentId ?? ''))
  }));
  register('POST', '/projects/{projectId}/experiments/{experimentId}/advance', async (_c, { params, principal }) => {
    const project = requireActive(requireProject(store, params.projectId));
    const id = params.experimentId ?? '';
    const actor = actorOf(principal);
    const read = () => load(project.id, id);
    const { experiment, definition, turns } = read();
    if (experiment.created_by !== actor.userId) throw new ApiError(403, 'EXPERIMENT_OWNER_REQUIRED', 'Only the person who started the experiment can advance it');
    const t = turns.find(t => !t.result);
    if (!t) return { body: snapshot(read()) };
    const clock = () => store.clock.now().getTime();
    const finish = (result: z.infer<typeof TurnResult>) => {
      store.db.prepare('UPDATE experiment_turns SET result=? WHERE experiment_id=? AND seq=? AND result IS NULL').run(JSON.stringify(result),id,t.seq);
    };
    const incomplete = (issue: string) => finish({ state: 'incomplete', answer: null, input_tokens: null, output_tokens: null,
      queue_ms: null, runtime_ms: null, finished_ms: clock(), attempts: null, model_requests: [], issue });
    const profile = revisionFor(definition, t);
    const context = { person: personOf(principal) };
    if (t.ardent_id) {
      const task = await magnus.task(profile.agent_ref, t.ardent_id, context);
      if (task.state !== 'running' && task.state !== 'queued') {
        const rawHistory = await magnus.taskLineage(profile.agent_ref, task.id, context).catch((error: unknown) => {
          if (profile.persona_sha256 && error instanceof MagnusError &&
            ([404, 410].includes(error.status) ||
              (error.status === 409 && ['AGENT_UPGRADE_REQUIRED', 'unsupported_capability'].includes(error.code)))) return null;
          throw error;
        });
        const history = attempts.safeParse(rawHistory);
        const receipt = profile.persona_sha256 ? verifyExecutionReceipt(rawHistory, {
          taskId: t.ardent_id, personaSha256: profile.persona_sha256, model: definition.request.model
        }) : undefined;
        const unverified = task.state === 'completed' && receipt && receipt.verification !== 'verified';
        const models = history.data?.model_attempts ?? [];
        const retries = models.length && models.every(m=>m.retries!==undefined) ? models.reduce((a,m)=>a+m.retries!,0) : null;
        const metered = models.length > 0 && models.every(m => m.usage) && !(retries && retries > 0);
        const queued = models[0] ? Math.max(0,models[0].started_ms-task.created_ms) : null;
        finish({ state: unverified ? 'incomplete' : task.state, ...(receipt ? { execution_receipt: receipt } : {}), answer: task.result, input_tokens: metered ? models.reduce((s,m) => s + m.usage!.promptTokens,0) : null,
          output_tokens: metered ? models.reduce((s,m) => s + m.usage!.completionTokens,0) : null,
          queue_ms: queued, runtime_ms: Math.max(0,task.updated_ms-task.created_ms), finished_ms: definition.protocol==='hive-evaluation/3' && task.updated_ms >= (t.started_ms ?? 0) ? task.updated_ms : clock(),
          ...(definition.protocol==='hive-evaluation/3' ? {observed_ms:clock()} : {}), attempts: history.success ? models.length : null, provider_retries:retries,
          model_requests: models.flatMap(m => m.request_id ? [m.request_id] : []), issue: unverified ? 'Execution evidence '+receipt.verification+' for the frozen persona or model binding' : task.error });
      }
      return { body: snapshot(read()) };
    }
    const previous = turns.filter(row => row.pair === t.pair && row.arm === t.arm && row.seq < t.seq);
    const prompt = promptFor(definition,t,previous);
    if (!prompt || previous.some(row => row.result?.state !== 'completed')) {
      incomplete('Required earlier turn did not produce a completed answer');
      return { body: snapshot(read()) };
    }
    // Each arm has the same total ceilings; divide B's allowance among its three calls.
    const count = turns.filter(row => row.pair === t.pair && row.arm === t.arm).length;
    const budget = definition.request.budget;
    const input = { prompt, overrides: { soul: profile.soul, identity: profile.identity, skills_enabled: [], model: definition.request.model,
      evaluation: { ...(definition.sampling ? {fixed_sampling:true} : {}), input_tokens: Math.floor(budget.input_tokens/count), output_tokens: Math.floor(budget.output_tokens/count),
        seconds: Math.floor(budget.seconds/count) } }, idempotency_key: digest([id,t.seq]) };
    if (prompt.length > 16000) { incomplete('Role inputs exceed the preview prompt limit'); return { body: snapshot(read()) }; }
    const checked = ardentPreviewSubmitSchema.safeParse(input);
    if (!checked.success) throw new ApiError(409,'EVALUATION_UNAVAILABLE','This Studio build needs a Magnus contract for isolated evaluations');
    const status = await magnus.status(profile.agent_ref,context);
    if ((status.capabilities?.evaluation ?? 0) < (definition.sampling ? 2 : 1)) throw new ApiError(409,'EVALUATION_UNAVAILABLE','A compatible tool-free evaluation profile is required');
    store.db.prepare('UPDATE experiment_turns SET started_ms=COALESCE(started_ms,?) WHERE experiment_id=? AND seq=?').run(clock(),id,t.seq);
    try {
      // Parallel clients and retries after a lost reply submit the same body under the same remote idempotency key.
      const accepted = await magnus.submitPreview(profile.agent_ref, checked.data, context);
      store.db.prepare('UPDATE experiment_turns SET ardent_id=COALESCE(ardent_id,?) WHERE experiment_id=? AND seq=?').run(accepted.task_id,id,t.seq);
    } catch (error) {
      if (error instanceof MagnusError && [400,403,409,422].includes(error.status)) throw new ApiError(409,'EVALUATION_REFUSED','Magnus refused this evaluation. Check profile capabilities and permissions.');
      throw error;
    }
    return { body: snapshot(read()) };
  });
}
