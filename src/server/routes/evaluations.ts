import { createHash } from 'node:crypto';
import { canonicalJson } from '@hivemagnus/magnus-contracts/agent-definition';
import { z } from 'zod';
import { evaluationCaseInputSchema, evaluationCaseSchema } from '../../shared/browser.js';
import { actorOf, requireActive, requireProject, type AppDeps } from '../deps.js';
import { ApiError, notFound } from '../errors.js';
import type { createRouter } from '../routing.js';

function caseView(row: unknown) {
  const record = z.object({ sha256: z.string(), payload: z.string(), created_at: z.string() }).parse(row);
  const payload = evaluationCaseInputSchema.parse(JSON.parse(record.payload));
  return evaluationCaseSchema.parse({ ...payload, sha256: record.sha256, created_at: record.created_at });
}

export function evaluationRoutes(register: ReturnType<typeof createRouter>, { store }: AppDeps): void {
  register('GET', '/projects/{projectId}/evaluation-cases', (_c, { params }) => {
    const project = requireProject(store, params.projectId);
    const rows = store.db.prepare('SELECT * FROM evaluation_cases WHERE project_id = ? ORDER BY created_at DESC, sha256 DESC LIMIT 100').all(project.id);
    return { body: { cases: rows.map(caseView) } };
  });

  register('POST', '/projects/{projectId}/evaluation-cases', (_c, { params, body, principal, idempotencyKey }) => {
    const project = requireActive(requireProject(store, params.projectId));
    const input = evaluationCaseInputSchema.parse(body);
    const labels = input.checks.map(c=>c.label.trim().toLowerCase());
    if (new Set(labels).size !== labels.length || (input.checks.some(c=>c.kind==='json_field') && labels.includes('bare json object')))
      throw new ApiError(422,'DUPLICATE_CHECK','Use a distinct name for every criterion. Bare JSON object is the built-in formatting check.');
    const task = store.tasks.get(input.source_task_id);
    if (task?.project_id !== project.id) throw notFound('Project task');
    if (input.source_revision_id) {
      const revision = store.review.revision(input.source_revision_id);
      if (!revision || revision.source_task_id !== task.id || store.review.deliverable(revision.deliverable_id)?.project_id !== project.id)
        throw notFound('Reviewed revision of this task');
    }
    const get = store.db.prepare('SELECT * FROM evaluation_cases WHERE project_id = ? AND sha256 = ?');
    if (input.parent_sha256 && !get.get(project.id, input.parent_sha256)) throw notFound('Parent evaluation case');
    // Only the operator's previewed, redacted payload is stored. Keep the answer key out of project knowledge.
    const payload = canonicalJson(input);
    const sha256 = createHash('sha256').update(payload).digest('hex');
    const saved = store.tx(() => {
      const added = store.db.prepare('INSERT INTO evaluation_cases VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING')
        .run(project.id, sha256, payload, store.clock.now().toISOString());
      if (added.changes) store.record(actorOf(principal), 'evaluation.case.save', { type: 'project', id: project.id },
        { sha256, source_task_id: task.id }, idempotencyKey);
      return caseView(get.get(project.id, sha256));
    });
    return { status: 201, body: saved };
  });
}
