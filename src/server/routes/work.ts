// Decisions and the Studio task mirror. Agents only propose decisions; pinning is a person's act.
import { ardentPreviewSubmitSchema } from '@hivemagnus/magnus-contracts/ardent-service';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ConductorError, publicTask } from '../../conductor/conductor.js';
import { taskLineage } from '../../conductor/lineage.js';
import { ACTIVE_TASK_STATES, TERMINAL_TASK_STATES, type StudioTask } from '../../db/repos/tasks.js';
import type { Store } from '../../db/store.js';
import {
  decisionIdSchema, taskIdSchema,
  type createDecisionRequestSchema, type createTaskRequestSchema, type listTasksQuerySchema, type reassignTaskRequestSchema, type supersedeDecisionRequestSchema,
  type taskRecoveryRequestSchema, variationRequestSchema, variationSchema,
} from '../../shared/browser.js';
import { actorOf, personOf, requireActive, requireProject, type AppDeps } from '../deps.js';
import { ApiError, notFound } from '../errors.js';
import type { createRouter } from '../routing.js';
import { requireTeam } from './room.js';

function requireTask(store: Store, id: string | undefined): StudioTask {
  const parsed = taskIdSchema.safeParse(id);
  const task = parsed.success ? store.tasks.get(parsed.data) : undefined;
  if (!task) throw notFound('Task');
  return task;
}

/** Conductor refusals keep their status and code. */
function conductorError(error: unknown): never {
  if (error instanceof ConductorError) throw new ApiError(error.status, error.code, error.message, error.details);
  throw error;
}

export function workRoutes(register: ReturnType<typeof createRouter>, deps: AppDeps): void {
  const { store, conductor } = deps;

  // ── Decisions ──

  register('GET', '/projects/{projectId}/decisions', (_c, { params }) => ({ body: { decisions: store.room.decisions(requireProject(store, params.projectId).id) } }));

  register('POST', '/projects/{projectId}/decisions', (_c, { params, body, principal, idempotencyKey }) => {
    const project = requireActive(requireProject(store, params.projectId));
    const input = body as z.infer<typeof createDecisionRequestSchema>;
    const source = input.source_message_id ? store.room.message(input.source_message_id) : undefined;
    if (input.source_message_id && source?.project_id !== project.id) throw new ApiError(422, 'UNKNOWN_MESSAGE', 'source_message_id is not a message of this project');
    const actor = actorOf(principal);
    const decision = store.tx(() => {
      const created = store.room.createDecision({ projectId: project.id, title: input.title, statementMd: input.statement_md, rationaleMd: input.rationale_md,
        sources: source ? [{ kind: 'message', ref: source.id }] : [], decidedBy: actor.userId });
      store.emit(project.id, 'decision.created', { decision: created });
      if (source?.kind === 'decision_proposal') store.emit(project.id, 'message.updated', { message: store.room.updateLinks(source.id, { decision_id: created.id }) });
      store.record(actor, 'decision.pin', { type: 'decision', id: created.id }, { source_message_id: source?.id ?? null }, idempotencyKey);
      return created;
    });
    return { status: 201, body: decision };
  });

  register('POST', '/decisions/{decisionId}/supersede', (_c, { params, body, principal, idempotencyKey }) => {
    const parsed = decisionIdSchema.safeParse(params.decisionId);
    const previous = parsed.success ? store.room.decision(parsed.data) : undefined;
    if (!previous) throw notFound('Decision');
    requireActive(requireProject(store, previous.project_id));
    if (previous.superseded_by) throw new ApiError(409, 'DECISION_SUPERSEDED', 'This decision was already superseded', { superseded_by: previous.superseded_by });
    const input = body as z.infer<typeof supersedeDecisionRequestSchema>;
    const actor = actorOf(principal);
    const decision = store.tx(() => {
      const created = store.room.createDecision({ projectId: previous.project_id, title: input.title, statementMd: input.statement_md, rationaleMd: input.rationale_md,
        sources: [{ kind: 'decision', ref: previous.id }], decidedBy: actor.userId });
      store.emit(previous.project_id, 'decision.created', { decision: created });
      store.emit(previous.project_id, 'decision.updated', { decision: store.room.supersedeDecision(previous.id, created.id) });
      store.record(actor, 'decision.supersede', { type: 'decision', id: previous.id }, { by: created.id }, idempotencyKey);
      return created;
    });
    return { status: 201, body: decision };
  });

  // ── Tasks ──

  register('GET', '/projects/{projectId}/tasks', (_c, { params, query }) => {
    const project = requireProject(store, params.projectId);
    const filter = query as z.infer<typeof listTasksQuerySchema>;
    const states = filter.state === 'active' ? ACTIVE_TASK_STATES : filter.state === 'finished' ? TERMINAL_TASK_STATES : undefined;
    const limit = filter.limit ?? (filter.after ? 100 : undefined);
    const tasks = store.tasks.list(project.id, states, { conversationId: filter.conversation_id, after: filter.after,
      limit: limit === undefined ? undefined : limit + 1 });
    if (limit === undefined) return { body: { tasks: tasks.map(publicTask) } };
    const page = tasks.slice(0, limit);
    const last = page.at(-1);
    return { body: { tasks: page.map(publicTask), nextCursor: last && tasks.length > limit ? `${last.created_at}~${last.id}` : null } };
  });

  register('POST', '/projects/{projectId}/tasks', (_c, { params, body, principal, idempotencyKey }) => {
    const project = requireActive(requireProject(store, params.projectId));
    const input = body as z.infer<typeof createTaskRequestSchema>;
    const revision = requireTeam(store, project.id);
    const role = revision.body.roles.find(item => item.key === input.role_key);
    if (!role?.agent_ref) throw new ApiError(409, 'TEAM_NOT_READY', `Role "${input.role_key}" has no bound agent in team r${revision.revision}`);
    const source = input.source_message_id ? store.room.message(input.source_message_id) : undefined;
    if (input.source_message_id && source?.project_id !== project.id) throw new ApiError(422, 'UNKNOWN_MESSAGE', 'source_message_id is not a message of this project');
    const named = input.conversation_id ? store.room.conversation(input.conversation_id) : undefined;
    if (input.conversation_id && named?.project_id !== project.id) throw new ApiError(422, 'UNKNOWN_CONVERSATION', 'conversation_id is not a conversation of this project');
    const actor = actorOf(principal);
    const task = store.tx(() => {
      const conversation = named ?? (source ? store.room.conversation(source.conversation_id)! : conductor.ensureTeamConversation(project.id, actor.userId));
      const created = conductor.queueTask({ projectId: project.id, title: input.title, mode: input.mode, roleKey: role.key,
        bindingId: role.binding_id ?? store.team.ensureBinding(role.agent_ref!).id, assignmentRevision: revision.revision,
        source: source ? { message_id: source.id } : {}, createdBy: actor.userId, conversationId: conversation.id, triggerMessageId: source?.id ?? null,
        instructionsMd: input.instructions_md });
      store.record(actor, 'task.create', { type: 'task', id: created.id }, { role_key: role.key, mode: input.mode }, idempotencyKey);
      return created;
    });
    conductor.kick();
    return { status: 201, body: publicTask(task) };
  });

  const control = (action: 'pause' | 'resume' | 'cancel') => async (_c: unknown, { params, principal, idempotencyKey }: { params: Record<string, string>; principal: Parameters<typeof actorOf>[0]; idempotencyKey: string | undefined }) => {
    const task = requireTask(store, params.taskId);
    if (action !== 'cancel') requireActive(requireProject(store, task.project_id));
    const actor = actorOf(principal);
    const updated = await conductor[action](task).catch(conductorError);
    store.tx(() => store.record(actor, `task.${action}`, { type: 'task', id: task.id }, { state: updated.state }, idempotencyKey));
    return { body: publicTask(updated) };
  };
  register('POST', '/tasks/{taskId}/pause', control('pause'));
  register('POST', '/tasks/{taskId}/resume', control('resume'));
  register('POST', '/tasks/{taskId}/cancel', control('cancel'));

  // ── Recovery and lineage (Ardent 3.2.0 through Magnus 3.3.0) ──

  register('POST', '/tasks/{taskId}/variations', async (_c, { params, principal, body, idempotencyKey }) => {
    const task = requireTask(store, params.taskId);
    requireActive(requireProject(store, task.project_id));
    const actor = actorOf(principal);
    const input = variationRequestSchema.parse(body);
    if (!task.ardent.agent_ref || ![task.ardent.task_id, ...task.ardent_attempts].includes(input.source_attempt))
      throw new ApiError(409, 'ATTEMPT_UNAVAILABLE', 'Choose an execution attempt recorded on this project task');
    const key = createHash('sha256').update(JSON.stringify([actor.userId, task.id, idempotencyKey])).digest('hex');
    // The node and runtime each reject an unsupported override. Never fall back to a normal preview.
    const request = ardentPreviewSubmitSchema.safeParse({ prompt: input.change, overrides: { variation_of: input.source_attempt, evaluation:{ input_tokens:16000,output_tokens:2048,seconds:120 } }, idempotency_key: key });
    if (!request.success) throw new ApiError(409, 'VARIATION_UNAVAILABLE', 'This Studio build needs the Magnus contract for task variations');
    const context = { person: personOf(principal) };
    const profile = await deps.magnus.status(task.ardent.agent_ref, context);
    if (!profile.capabilities?.task_variation) throw new ApiError(409, 'VARIATION_UNAVAILABLE', 'This profile does not support text-only comparison forks');
    const accepted = await deps.magnus.submitPreview(task.ardent.agent_ref, request.data, context);
    const record = store.tx(() => {
      const saved = store.db.prepare(`INSERT INTO task_variations
        (task_id, variation_id, agent_ref, source_attempt, change_text, created_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (task_id, variation_id) DO NOTHING`).run(task.id, accepted.task_id, task.ardent.agent_ref, input.source_attempt, input.change, store.clock.now().toISOString());
      if (saved.changes) store.record(actor, 'task.variation', { type: 'task', id: task.id }, { variation_id: accepted.task_id, source_attempt: input.source_attempt }, idempotencyKey);
      return variationSchema.parse(store.db.prepare('SELECT * FROM task_variations WHERE task_id = ? AND variation_id = ?').get(task.id, accepted.task_id));
    });
    return { status: 201, body: record };
  });

  register('GET', '/tasks/{taskId}/variations', (_c, { params }) => {
    const task = requireTask(store, params.taskId);
    const rows = store.db.prepare('SELECT * FROM task_variations WHERE task_id = ? ORDER BY created_at DESC, variation_id DESC LIMIT 100').all(task.id);
    return { body: { variations: z.array(variationSchema).parse(rows) } };
  });

  register('GET', '/tasks/{taskId}/variations/{variationId}', async (_c, { params, principal }) => {
    const task = requireTask(store, params.taskId);
    const row = store.db.prepare('SELECT agent_ref FROM task_variations WHERE task_id = ? AND variation_id = ?').get(task.id, params.variationId ?? '');
    if (!row) throw notFound('Variation');
    const ref = z.object({ agent_ref: z.string() }).parse(row).agent_ref;
    const result = await deps.magnus.task(ref, params.variationId!, { person: personOf(principal) });
    return { body: { state: result.state, result: result.result, error: result.error } };
  });

  register('GET', '/tasks/{taskId}/recovery', async (_c, { params }) => {
    const answer = await conductor.recovery(requireTask(store, params.taskId));
    return { body: { ...answer, task: publicTask(answer.task) } };
  });

  register('POST', '/tasks/{taskId}/recovery', async (_c, { params, body, principal, idempotencyKey }) => {
    const task = requireTask(store, params.taskId);
    requireActive(requireProject(store, task.project_id));
    const input = body as z.infer<typeof taskRecoveryRequestSchema>;
    const actor = actorOf(principal);
    const previous = task.ardent.task_id;
    const decided = await conductor.decideRecovery(task, {
      action: input.action, ...(input.call_id ? { call_id: input.call_id } : {}), ...(input.result !== undefined ? { result: input.result } : {}),
      ...(input.note ? { note: input.note } : {}), ...(input.deadline_seconds ? { deadline_seconds: input.deadline_seconds } : {}),
    }).catch(conductorError);
    store.tx(() => store.record(actor, 'task.recovery', { type: 'task', id: task.id }, {
      action: input.action, call_id: input.call_id ?? null, ardent_task_id: previous, continuation_task_id: decided.recovery.continuation_task_id ?? null, state: decided.task.state,
    }, idempotencyKey));
    return { body: { task: publicTask(decided.task), recovery: decided.recovery } };
  });

  register('GET', '/tasks/{taskId}/lineage', async (_c, { params }) => {
    const task = requireTask(store, params.taskId);
    return { body: await taskLineage(task, { store, magnus: deps.magnus, runtime: ref => conductor.runtimeOf(ref), instance: conductor.instanceId }) };
  });

  register('POST', '/tasks/{taskId}/reassign', async (_c, { params, body, principal, idempotencyKey }) => {
    const task = requireTask(store, params.taskId);
    const project = requireActive(requireProject(store, task.project_id));
    const input = body as z.infer<typeof reassignTaskRequestSchema>;
    if (task.mode === 'team_proposal') throw new ApiError(409, 'NOT_REASSIGNABLE', 'Ask for a new team proposal with the agent you want instead');
    const revision = requireTeam(store, project.id);
    const role = revision.body.roles.find(item => item.key === input.role_key);
    if (!role?.agent_ref) throw new ApiError(409, 'TEAM_NOT_READY', `Role "${input.role_key}" has no bound agent in team r${revision.revision}`);
    if (task.mode === 'discussion_turn') throw new ApiError(409, 'NOT_REASSIGNABLE', 'Discussion turns follow the discussion\'s participants');
    if (task.workflow || store.workflows.nodeOfTask(task.id)) throw new ApiError(409, 'NOT_REASSIGNABLE', 'Workflow nodes run their spec\'s role; retry or skip the node instead');
    if (!TERMINAL_TASK_STATES.includes(task.state) && task.state !== 'input_required') await conductor.cancel(task).catch(conductorError);
    const actor = actorOf(principal);
    const created = store.tx(() => {
      const next = conductor.queueTask({ projectId: project.id, title: task.title, mode: task.mode, roleKey: role.key,
        bindingId: role.binding_id ?? store.team.ensureBinding(role.agent_ref!).id, assignmentRevision: revision.revision,
        source: { ...task.source, reassigned_from_role: task.role_key }, createdBy: actor.userId, conversationId: task.conversation_id,
        triggerMessageId: task.trigger_message_id, instructionsMd: task.instructions_md, reassignedFrom: task.id });
      store.record(actor, 'task.reassign', { type: 'task', id: task.id }, { to: next.id, role_key: role.key }, idempotencyKey);
      return next;
    });
    conductor.kick();
    return { status: 201, body: publicTask(created) };
  });
}
