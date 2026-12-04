// The Studio task mirror. Ardent owns execution; these rows record what Studio asked for,
// under which team revision, where the reply goes, and the Ardent state last observed.
import { parseExecutionContext, type ExecutionContext } from '@hivemagnus/hive-common/execution';
import { newId } from '../../ids.js';
import type { Db } from '../database.js';
import { readJson, writeJson, type Clock } from '../json.js';

export const TASK_MODES = ['turn', 'assignment', 'discussion_turn', 'revision', 'review', 'team_proposal'] as const;
export type TaskMode = typeof TASK_MODES[number];
export const TASK_STATES = ['queued', 'running', 'input_required', 'pausing', 'paused', 'completed', 'partial', 'failed', 'cancelled', 'unknown'] as const;
export type TaskState = typeof TASK_STATES[number];
/** States in which a task may still act; archive waits for none of these. */
export const ACTIVE_TASK_STATES: readonly TaskState[] = ['queued', 'running', 'input_required', 'pausing', 'paused'];
/** Finished states. `input_required` is finished for Ardent; Studio keeps it open until a person answers. */
export const TERMINAL_TASK_STATES: readonly TaskState[] = ['completed', 'partial', 'failed', 'cancelled', 'unknown'];
export type TaskDispatch = 'mission' | 'turn';
/** What the Ardent journal showed of a running task: the model started, and the last tool it tried. */
export interface TaskProgress { model_started: boolean; tool: string | null }
/**
 * A submission frozen on its first attempt. `request` is the exact JSON body sent to Magnus's action
 * route (mission deadline and idempotency key included); every retry, also after a restart, sends it
 * unchanged, so an attempt whose answer was lost is answered with the same Ardent task.
 */
export interface FrozenSubmission {
  v: 1;
  agent_ref: string;
  dispatch: TaskDispatch;
  action: 'task-submit' | 'mission-submit';
  request: string;
  /** The Ardent session the turn runs in, recorded as used once Ardent accepts it. */
  session: { conversation_id: string; role_key: string; agent_ref: string; context: 'direct' | 'mission'; session_id: string } | null;
  /** The newest room message seq the turn showed the agent. */
  seen_seq: number;
  /** The mission deadline (epoch ms), when the request is a mission. No attempt starts after it. */
  deadline_ms: number | null;
  /** The execution context the attempts carry in x-hive-execution (and in the request when Magnus takes it). */
  execution: ExecutionContext | null;
  frozen_at: string;
}

export interface StudioTask {
  id: string; project_id: string; title: string; mode: TaskMode; role_key: string | null; binding_id: string | null;
  assignment_revision: number | null; source: Record<string, unknown>; mission: unknown;
  ardent: { agent_ref: string | null; task_id: string | null; session_id: string | null; event_cursor: number };
  state: TaskState; outcome: unknown; reassigned_from: string | null; created_by: string; created_at: string; updated_at: string;
  conversation_id: string | null; trigger_message_id: string | null; instructions_md: string;
  group_id: string | null; group_position: number; dispatch: TaskDispatch | null; submit_attempts: number; finished_at: string | null;
  progress: TaskProgress;
  /** Execution ancestry (attribution only): the context and its qualified root and parent references. */
  execution: ExecutionContext | null; root_ref: string | null; parent_ref: string | null;
  submit_payload: FrozenSubmission | null;
  /** When the next submission attempt may start (epoch ms), or null. */
  submit_next_at: number | null;
  /** Earlier Ardent task ids of this task, oldest first (continuations). */
  ardent_attempts: string[];
  recovery: unknown;
  /** The workflow node attempt this task runs, or null. */
  workflow: TaskWorkflow | null;
}

export interface TaskWorkflow { run_id: string; node_key: string; attempt: number }

interface TaskRow {
  id: string; project_id: string; title: string; mode: TaskMode; role_key: string | null; binding_id: string | null; assignment_revision: number | null;
  source_json: string; mission_json: string | null; ardent_agent_ref: string | null; ardent_task_id: string | null; ardent_session_id: string | null;
  ardent_event_cursor: number; state: TaskState; outcome_json: string | null; reassigned_from: string | null; created_by: string; created_at: string; updated_at: string;
  conversation_id: string | null; trigger_message_id: string | null; instructions_md: string; group_id: string | null; group_position: number;
  dispatch: TaskDispatch | null; submit_attempts: number; finished_at: string | null; progress_json: string | null;
  execution_json: string | null; root_ref: string | null; parent_ref: string | null; submit_payload_json: string | null; submit_next_at: number | null;
  ardent_attempts_json: string | null; recovery_json: string | null;
  workflow_run_id: string | null; workflow_node_key: string | null; workflow_attempt: number | null;
}

const NO_PROGRESS: TaskProgress = { model_started: false, tool: null };

const toTask = (row: TaskRow): StudioTask => ({
  id: row.id, project_id: row.project_id, title: row.title, mode: row.mode, role_key: row.role_key, binding_id: row.binding_id,
  assignment_revision: row.assignment_revision, source: readJson(row.source_json, {}), mission: readJson<unknown>(row.mission_json, null),
  ardent: { agent_ref: row.ardent_agent_ref, task_id: row.ardent_task_id, session_id: row.ardent_session_id, event_cursor: row.ardent_event_cursor },
  state: row.state, outcome: readJson<unknown>(row.outcome_json, null), reassigned_from: row.reassigned_from, created_by: row.created_by,
  created_at: row.created_at, updated_at: row.updated_at, conversation_id: row.conversation_id, trigger_message_id: row.trigger_message_id,
  instructions_md: row.instructions_md, group_id: row.group_id, group_position: row.group_position, dispatch: row.dispatch,
  submit_attempts: row.submit_attempts, finished_at: row.finished_at, progress: { ...NO_PROGRESS, ...readJson<Partial<TaskProgress>>(row.progress_json, {}) },
  execution: parseExecutionContext(readJson<unknown>(row.execution_json, null)) ?? null, root_ref: row.root_ref, parent_ref: row.parent_ref,
  submit_payload: readJson<FrozenSubmission | null>(row.submit_payload_json, null), submit_next_at: row.submit_next_at,
  ardent_attempts: readJson<string[]>(row.ardent_attempts_json, []), recovery: readJson<unknown>(row.recovery_json, null),
  workflow: row.workflow_run_id && row.workflow_node_key && row.workflow_attempt !== null
    ? { run_id: row.workflow_run_id, node_key: row.workflow_node_key, attempt: row.workflow_attempt } : null,
});

export class TaskRepository {
  constructor(private readonly db: Db, private readonly clock: Clock) {}

  create(input: { projectId: string; title: string; mode: TaskMode; roleKey?: string | null; bindingId?: string | null; assignmentRevision?: number | null;
    source?: Record<string, unknown>; mission?: unknown; agentRef?: string | null; reassignedFrom?: string | null; createdBy: string;
    conversationId?: string | null; triggerMessageId?: string | null; instructionsMd?: string; groupId?: string | null; groupPosition?: number; state?: 'queued' | 'paused';
    workflow?: TaskWorkflow }): StudioTask {
    const id = newId('task');
    const now = this.clock.now().toISOString();
    this.db.prepare(`INSERT INTO tasks (id, project_id, title, mode, role_key, binding_id, assignment_revision, source_json, mission_json, ardent_agent_ref,
      state, reassigned_from, created_by, created_at, updated_at, conversation_id, trigger_message_id, instructions_md, group_id, group_position,
      workflow_run_id, workflow_node_key, workflow_attempt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, input.projectId, input.title, input.mode, input.roleKey ?? null, input.bindingId ?? null, input.assignmentRevision ?? null,
      writeJson(input.source ?? {}), input.mission === undefined ? null : writeJson(input.mission), input.agentRef ?? null,
      input.state ?? 'queued', input.reassignedFrom ?? null, input.createdBy, now, now, input.conversationId ?? null, input.triggerMessageId ?? null,
      input.instructionsMd ?? '', input.groupId ?? null, input.groupPosition ?? 0,
      input.workflow?.run_id ?? null, input.workflow?.node_key ?? null, input.workflow?.attempt ?? null);
    return this.get(id)!;
  }

  get(id: string): StudioTask | undefined {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined;
    return row ? toTask(row) : undefined;
  }

  list(projectId: string, states?: readonly TaskState[], options: {
    conversationId?: string | undefined; after?: string | undefined; limit?: number | undefined;
  } = {}): StudioTask[] {
    if (states?.length === 0) return [];
    const conditions = ['project_id = ?'];
    const values: (string | number)[] = [projectId];
    if (states) {
      conditions.push(`state IN (${states.map(() => '?').join(', ')})`);
      values.push(...states);
    }
    if (options.conversationId) {
      conditions.push('conversation_id = ?');
      values.push(options.conversationId);
    }
    if (options.after) {
      const [createdAt, id] = options.after.split('~');
      conditions.push('(created_at, id) > (?, ?)');
      values.push(createdAt!, id!);
    }
    const sql = `SELECT * FROM tasks WHERE ${conditions.join(' AND ')} ORDER BY created_at, id`;
    const rows = options.limit === undefined
      ? this.db.prepare(sql).all(...values)
      : this.db.prepare(`${sql} LIMIT ?`).all(...values, options.limit);
    return (rows as TaskRow[]).map(toTask);
  }

  active(projectId: string): StudioTask[] {
    return this.list(projectId, ACTIVE_TASK_STATES);
  }

  /** Queued tasks Ardent has not accepted yet, across projects, oldest first. */
  unsubmitted(): StudioTask[] {
    return (this.db.prepare("SELECT * FROM tasks WHERE state = 'queued' AND ardent_task_id IS NULL ORDER BY created_at, id").all() as TaskRow[]).map(toTask);
  }

  /** Tasks Ardent accepted that have not finished: the conductor follows each of them. */
  following(): StudioTask[] {
    return (this.db.prepare(`SELECT * FROM tasks WHERE ardent_task_id IS NOT NULL AND state IN ('queued', 'running', 'pausing', 'paused')
      ORDER BY created_at, id`).all() as TaskRow[]).map(toTask);
  }

  /** Tasks ahead of this one in its ordering group. */
  groupBefore(task: StudioTask): StudioTask[] {
    if (!task.group_id) return [];
    return (this.db.prepare('SELECT * FROM tasks WHERE group_id = ? AND group_position < ? ORDER BY group_position, created_at')
      .all(task.group_id, task.group_position) as TaskRow[]).map(toTask);
  }

  inGroup(groupId: string): StudioTask[] {
    return (this.db.prepare('SELECT * FROM tasks WHERE group_id = ? ORDER BY group_position, created_at').all(groupId) as TaskRow[]).map(toTask);
  }

  inConversation(conversationId: string): StudioTask[] {
    return (this.db.prepare('SELECT * FROM tasks WHERE conversation_id = ? ORDER BY created_at, id').all(conversationId) as TaskRow[]).map(toTask);
  }

  /** The task of one workflow node attempt, if it was created. */
  forWorkflowNode(runId: string, nodeKey: string, attempt: number): StudioTask | undefined {
    const row = this.db.prepare('SELECT * FROM tasks WHERE workflow_run_id = ? AND workflow_node_key = ? AND workflow_attempt = ?').get(runId, nodeKey, attempt) as TaskRow | undefined;
    return row ? toTask(row) : undefined;
  }

  /** Every node task of a workflow run, oldest first. */
  inWorkflowRun(runId: string): StudioTask[] {
    return (this.db.prepare('SELECT * FROM tasks WHERE workflow_run_id = ? ORDER BY workflow_node_key, workflow_attempt').all(runId) as TaskRow[]).map(toTask);
  }

  /** Active tasks of one agent binding in a project. */
  activeForBinding(projectId: string, bindingId: string): StudioTask[] {
    return this.list(projectId, ACTIVE_TASK_STATES).filter(task => task.binding_id === bindingId && task.state !== 'input_required');
  }

  /** Record the Ardent task once it is accepted. Idempotent for the same Ardent task. */
  attachArdent(id: string, ardent: { agentRef: string; taskId: string; sessionId: string | null; dispatch?: TaskDispatch; mission?: unknown }): StudioTask {
    this.db.prepare(`UPDATE tasks SET ardent_agent_ref = ?, ardent_task_id = ?, ardent_session_id = ?, dispatch = COALESCE(?, dispatch),
      mission_json = COALESCE(?, mission_json), updated_at = ? WHERE id = ? AND (ardent_task_id IS NULL OR ardent_task_id = ?)`)
      .run(ardent.agentRef, ardent.taskId, ardent.sessionId, ardent.dispatch ?? null, ardent.mission === undefined ? null : writeJson(ardent.mission),
        this.clock.now().toISOString(), id, ardent.taskId);
    return this.get(id)!;
  }

  byArdentTask(agentRef: string, taskId: string): StudioTask | undefined {
    const row = this.db.prepare('SELECT * FROM tasks WHERE ardent_agent_ref = ? AND ardent_task_id = ?').get(agentRef, taskId) as TaskRow | undefined;
    return row ? toTask(row) : undefined;
  }

  setState(id: string, state: TaskState, outcome?: unknown): StudioTask {
    const now = this.clock.now().toISOString();
    const finished = TERMINAL_TASK_STATES.includes(state) || state === 'input_required';
    this.db.prepare('UPDATE tasks SET state = ?, outcome_json = COALESCE(?, outcome_json), finished_at = CASE WHEN ? THEN COALESCE(finished_at, ?) ELSE NULL END, updated_at = ? WHERE id = ?')
      .run(state, outcome === undefined ? null : writeJson(outcome), finished ? 1 : 0, now, now, id);
    return this.get(id)!;
  }

  /** Record the task's execution context and its root and parent references. */
  setExecution(id: string, execution: ExecutionContext): StudioTask {
    this.db.prepare('UPDATE tasks SET execution_json = ?, root_ref = ?, parent_ref = ?, updated_at = ? WHERE id = ?')
      .run(writeJson(execution), execution.root, execution.parent ?? null, this.clock.now().toISOString(), id);
    return this.get(id)!;
  }

  /** Freeze the first submission attempt. A submission already frozen is kept, so a retry can never change it. */
  freezeSubmission(id: string, submission: FrozenSubmission): StudioTask {
    this.db.prepare('UPDATE tasks SET submit_payload_json = COALESCE(submit_payload_json, ?), updated_at = ? WHERE id = ?')
      .run(writeJson(submission), this.clock.now().toISOString(), id);
    return this.get(id)!;
  }

  /** When the next submission attempt may start (epoch ms), or null to clear it. */
  setSubmitNextAt(id: string, at: number | null): void {
    this.db.prepare('UPDATE tasks SET submit_next_at = ?, updated_at = ? WHERE id = ?').run(at, this.clock.now().toISOString(), id);
  }

  /** Count a failed submission attempt; returns the new count. */
  countAttempt(id: string): number {
    return (this.db.prepare('UPDATE tasks SET submit_attempts = submit_attempts + 1, updated_at = ? WHERE id = ? RETURNING submit_attempts')
      .get(this.clock.now().toISOString(), id) as { submit_attempts: number }).submit_attempts;
  }

  /** Record what the journal showed of the task's progress. Returns the task. */
  noteProgress(id: string, progress: Partial<TaskProgress>): StudioTask {
    const current = this.get(id);
    if (!current) throw new Error(`No task ${id}`);
    this.db.prepare('UPDATE tasks SET progress_json = ?, updated_at = ? WHERE id = ?').run(writeJson({ ...current.progress, ...progress }), this.clock.now().toISOString(), id);
    return this.get(id)!;
  }

  /** Active tasks started by a hand-off from one of these tasks. */
  handedOffFrom(projectId: string, taskIds: ReadonlySet<string>): StudioTask[] {
    return this.active(projectId).filter(task => typeof task.source.from_task === 'string' && taskIds.has(task.source.from_task));
  }

  /** Record the task's last observed Ardent recovery (C3), or null to clear it. */
  setRecovery(id: string, recovery: unknown): StudioTask {
    this.db.prepare('UPDATE tasks SET recovery_json = ?, updated_at = ? WHERE id = ?').run(recovery === null ? null : writeJson(recovery), this.clock.now().toISOString(), id);
    return this.get(id)!;
  }

  /**
   * Follow a continuation: the previous Ardent task id joins ardent_attempts (oldest first), the
   * continuation becomes the task's Ardent task, its journal is read from the start and the task runs
   * again. The unique (ardent_agent_ref, ardent_task_id) index keeps one Studio task per Ardent task.
   */
  switchArdent(id: string, continuationTaskId: string, recovery: unknown): StudioTask {
    const current = this.get(id);
    if (!current?.ardent.task_id) throw new Error(`Task ${id} has no Ardent task`);
    const attempts = [...current.ardent_attempts, current.ardent.task_id];
    const now = this.clock.now().toISOString();
    this.db.prepare(`UPDATE tasks SET ardent_attempts_json = ?, ardent_task_id = ?, ardent_event_cursor = 0, recovery_json = ?, state = 'running',
      finished_at = NULL, updated_at = ? WHERE id = ?`).run(writeJson(attempts), continuationTaskId, recovery === null ? null : writeJson(recovery), now, id);
    return this.get(id)!;
  }

  /** Tasks Ardent holds for a decision: Studio state unknown with a recovery awaiting one. */
  held(): StudioTask[] {
    return (this.db.prepare(`SELECT * FROM tasks WHERE state = 'unknown' AND ardent_task_id IS NOT NULL AND recovery_json IS NOT NULL
      AND json_extract(recovery_json, '$.status') = 'awaiting_decision' ORDER BY created_at, id`).all() as TaskRow[]).map(toTask);
  }

  /** Tasks whose execution parent is this reference (hand-offs, reassignments, the next discussion turn). */
  withParent(projectId: string, parentRef: string): StudioTask[] {
    return (this.db.prepare('SELECT * FROM tasks WHERE project_id = ? AND parent_ref = ? ORDER BY created_at, id').all(projectId, parentRef) as TaskRow[]).map(toTask);
  }

  /** Tasks created by reassigning this one. */
  reassignedFrom(id: string): StudioTask[] {
    return (this.db.prepare('SELECT * FROM tasks WHERE reassigned_from = ? ORDER BY created_at, id').all(id) as TaskRow[]).map(toTask);
  }

  /** Cursors only move forward, so a replayed journal page cannot rewind the follower. */
  advanceCursor(id: string, cursor: number): void {
    this.db.prepare('UPDATE tasks SET ardent_event_cursor = MAX(ardent_event_cursor, ?), updated_at = ? WHERE id = ?').run(cursor, this.clock.now().toISOString(), id);
  }
}
