import { z } from 'zod';

const modelAttempt = z.object({
  request_id: z.string().min(1).max(256).nullish(),
  persona_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  requested_model: z.string().min(1).max(200).optional(),
  reported_model: z.string().max(512).optional(),
});
const history = z.object({ task_id: z.string(), model_attempts: z.array(modelAttempt).max(128) });
export const executionReceipt = z.object({
  verification: z.enum(['verified', 'unavailable', 'mismatch']),
  task_id: z.string().nullable(),
  model_attempts: z.array(modelAttempt),
});

/** An alias can resolve to a different served model. Check the requested binding and retain the served identity separately. */
export function verifyExecutionReceipt(raw: unknown, expected: { taskId: string; personaSha256: string; model: string }): z.infer<typeof executionReceipt> {
  const parsed = history.safeParse(raw);
  if (!parsed.success) return { verification: 'unavailable', task_id: null, model_attempts: [] };
  const { task_id, model_attempts } = parsed.data;
  const mismatch = task_id !== expected.taskId || model_attempts.some(m =>
    (m.persona_sha256 !== undefined && m.persona_sha256 !== expected.personaSha256) ||
    (m.requested_model !== undefined && m.requested_model !== expected.model));
  const complete = model_attempts.length > 0 && model_attempts.every(m => m.request_id && m.persona_sha256 && m.requested_model);
  return { verification: mismatch ? 'mismatch' : complete ? 'verified' : 'unavailable', task_id, model_attempts };
}
