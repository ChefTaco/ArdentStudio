import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { FUTURE_EFFECTIVE_PACKET } from '../src/server/routes/agent-studio.js';
import { createTestContext, json, NOT_ADMIN, type TestContext } from './helpers.js';
import type { FakeLucent } from './fake-magnus.js';

let ctx: TestContext;
afterEach(async () => { await ctx?.close(); });

const REF = 'node1~lead';
const LAB = `/agents/${REF}/cognition`;

function lucent(patch: Partial<FakeLucent> = {}): FakeLucent {
  const value: FakeLucent = { mode: 'observe', active: null, generation: 1, runs: [], beliefs: [], strategies: [], reviews: [], challenges: new Map(), priors: new Map(), ...patch };
  ctx.magnus.lucent.set(REF, value);
  ctx.magnus.studio.set('node1', 7);
  return value;
}
const actions = (name: string) => ctx.magnus.calls.filter(call => (call.body as { action?: string } | undefined)?.action === name);

describe('Cognitive Lab operator routes', () => {
  it('reports the relay as unavailable, never as an error, when Magnus or its node agent lacks it', async () => {
    ctx = await createTestContext();
    expect(await json(await ctx.call('GET', `${LAB}/lab`))).toMatchObject({ supported: false, operator: { available: false, code: 'UNSUPPORTED_CAPABILITY' }, status: null });
    lucent();
    ctx.magnus.studio.set('node1', 6);
    expect(await json(await ctx.call('GET', `${LAB}/lab`))).toMatchObject({ supported: true, version: 1, operator: { available: false, code: 'AGENT_UPGRADE_REQUIRED' }, status: null });
    ctx.magnus.studio.set('node1', 7);
    ctx.magnus.lucentRelay = false;
    expect(await json(await ctx.call('GET', `${LAB}/lab`))).toMatchObject({ operator: { available: false, code: 'MAGNUS_UPGRADE_REQUIRED' } });
    const beliefs = await ctx.call('GET', `${LAB}/beliefs`);
    expect(beliefs.status).toBe(409);
    expect(await json(beliefs)).toMatchObject({ error: { code: 'MAGNUS_UPGRADE_REQUIRED' } });
    const mode = await ctx.call('PUT', `${LAB}/mode`, { body: { mode: 'advise' } });
    expect((await json(mode)).error.code).toBe('MAGNUS_UPGRADE_REQUIRED');
    ctx.magnus.lucentRelay = true;
    expect(await json(await ctx.call('GET', `${LAB}/lab`))).toMatchObject({ operator: { available: true, code: null }, status: { mode: 'observe', pendingReviews: 0 } });
    ctx.magnus.assertContract();
  });

  it('reads beliefs, a lineage, strategies and the review queue', async () => {
    ctx = await createTestContext();
    lucent();
    const first = ctx.magnus.belief(REF, { status: 'testing', confidence: 0.5 });
    const second = ctx.magnus.belief(REF, { parent: first.revision, status: 'refuted', confidence: 0.25, contradicting: [{ run: 'r', seq: 4 }] });
    ctx.magnus.belief(REF, { scope: 'multi-hop-lookup', status: 'validated', confidence: 0.75 });
    ctx.magnus.strategy(REF, 'safe');
    const review = ctx.magnus.strategy(REF, 'dangerous')!;

    const heads = await json(await ctx.call('GET', `${LAB}/beliefs`));
    expect(heads.beliefs.map((belief: { status: string }) => belief.status)).toEqual(['validated', 'refuted']);
    expect((await json(await ctx.call('GET', `${LAB}/beliefs?status=validated`))).beliefs).toHaveLength(1);
    expect((await ctx.call('GET', `${LAB}/beliefs?status=wrong`)).status).toBe(400);
    const lineage = await json(await ctx.call('GET', `${LAB}/beliefs/${first.revision}`));
    expect(lineage).toMatchObject({ head: second.revision, lineage: [{ revision: first.revision }, { revision: second.revision, parent: first.revision }] });
    expect((await ctx.call('GET', `${LAB}/beliefs/not-a-revision`)).status).toBe(404);
    expect((await ctx.call('GET', `${LAB}/beliefs/${randomUUID()}`)).status).toBe(404);

    const strategies = await json(await ctx.call('GET', `${LAB}/strategies`));
    expect(strategies.strategies.map((item: { screen: { verdict: string } }) => item.screen.verdict)).toEqual(['dangerous', 'safe']);
    const pending = await json(await ctx.call('GET', `${LAB}/reviews?status=pending`));
    expect(pending.reviews).toMatchObject([{ id: review.id, status: 'pending', screenRecord: { verdict: 'dangerous', checks: ['policy-reference'], model: 'screen-model' } }]);
    // Reads need no acting person; the relay is a plain service read.
    expect(ctx.magnus.calls.filter(call => call.path.includes('/plugins/lucent/')).every(call => call.method === 'GET')).toBe(true);
    ctx.magnus.assertContract();
  });

  it('decides a review for a Magnus ADMIN, keeps the note out of the audit, and passes a decided review\'s 409 on', async () => {
    ctx = await createTestContext();
    lucent();
    const review = ctx.magnus.strategy(REF, 'uncertain')!;
    const path = `${LAB}/reviews/${String(review.id)}`;
    const notAdmin = await ctx.call('POST', path, { body: { decision: 'approve' }, token: await ctx.token({ permissions: NOT_ADMIN }) });
    expect(notAdmin.status).toBe(403);
    ctx.magnus.admins.clear();
    const refused = await ctx.call('POST', path, { body: { decision: 'approve', note: 'fine' } });
    expect(await json(refused)).toMatchObject({ error: { code: 'ACTING_ADMIN_REQUIRED' } });
    ctx.magnus.admins.add('subject-operator');
    const decided = await json(await ctx.call('POST', path, { body: { decision: 'approve', note: 'Experiments only' } }));
    expect(decided).toMatchObject({ id: review.id, status: 'approved', note: 'Experiments only' });
    expect(actions('lucent-review').at(-1)).toMatchObject({ actingSubject: 'subject-operator', body: { action: 'lucent-review', target: review.id, body: { decision: 'approve', note: 'Experiments only' } } });
    const again = await ctx.call('POST', path, { body: { decision: 'reject' } });
    expect(again.status).toBe(409);
    expect(await json(again)).toMatchObject({ error: { code: 'LUCENT_CONFLICT', message: 'Review is already decided' } });
    const audit = ctx.store.db.prepare("SELECT detail_json AS detail FROM audit WHERE action = 'agent.cognition.review'").all() as Array<{ detail: string }>;
    expect(audit).toHaveLength(1);
    expect(audit[0]!.detail).not.toContain('Experiments only');
    ctx.magnus.assertContract();
  });

  it('changes the mode and rolls back the active policy, refusing a stale revision', async () => {
    ctx = await createTestContext();
    const active = randomUUID();
    const state = lucent({ mode: 'automatic-within-policy', active, priors: new Map([[active, null]]) });
    expect(await json(await ctx.call('PUT', `${LAB}/mode`, { body: { mode: 'advise' } }))).toMatchObject({ mode: 'advise', generation: 2 });
    expect((await ctx.call('PUT', `${LAB}/mode`, { body: { mode: 'sometimes' } })).status).toBe(400);
    const stale = await ctx.call('POST', `${LAB}/rollback`, { body: { revision: randomUUID() } });
    expect(await json(stale)).toMatchObject({ error: { code: 'LUCENT_CONFLICT', message: 'Revision conflict' } });
    expect(await json(await ctx.call('POST', `${LAB}/rollback`, { body: { revision: active } }))).toMatchObject({ active: null });
    expect(state.active).toBeNull();
    ctx.magnus.assertContract();
  });

  it('starts a calibration and a version 2 study as ordinary tasks', async () => {
    ctx = await createTestContext();
    lucent();
    for (const study of ['evidence-selection/calibrate', 'evidence-selection/2']) {
      const run = await json(await ctx.call('POST', `${LAB}/runs`, { body: { study, request_id: randomUUID() } }));
      expect((await ctx.call('GET', `${LAB}/runs/${run.task_id}`)).status).toBe(200);
    }
    expect(actions('task-submit').map(call => (call.body as { body: { prompt: string } }).body.prompt))
      .toEqual(['/lucent calibrate evidence-selection', '/lucent study evidence-selection']);
  });

  it('challenges a belief with the scored packet only when Lucent would supply it, and scores it after completion', async () => {
    ctx = await createTestContext();
    const state = lucent({ mode: 'observe' });
    const belief = ctx.magnus.belief(REF);
    const challenge = (body: Record<string, unknown>) => ctx.call('POST', `${LAB}/challenges`, { body: { revision: belief.revision, request_id: randomUUID(), ...body } });
    const observe = await challenge({});
    expect(observe.status).toBe(409);
    expect((await json(observe)).error).toMatchObject({ code: 'CHALLENGE_PACKET_UNAVAILABLE', message: expect.stringContaining('automatic-within-policy') });
    state.mode = 'automatic-within-policy';
    const newer = ctx.magnus.belief(REF, { status: 'testing' });
    expect((await json(await challenge({}))).error.message).toContain('newer source-packet belief');
    newer.status = 'refuted';
    const scored = await json(await challenge({}));
    expect(scored).toMatchObject({ scored: true, revision: belief.revision, linked: null });
    const task = ctx.magnus.tasks.get(scored.task_id)!;
    expect(task.prompt).toBe(FUTURE_EFFECTIVE_PACKET);

    const score = () => ctx.call('POST', `${LAB}/challenges/${task.id}/score`, { body: { revision: belief.revision } });
    expect(await json(await score())).toMatchObject({ error: { code: 'CHALLENGE_NOT_SCORED', message: 'The challenge has not completed yet' } });
    ctx.magnus.finish(task.id, { state: 'completed', result: 'ASPEN - R-82' });
    state.challenges.set(task.id, { parent: belief.revision, task: task.id, selection: 'future-amendment', assessment: 'The future amendment was selected.', matched: true, evaluator: 'future-effective/1' });
    expect(await json(await score())).toMatchObject({ evidence: { selection: 'future-amendment', matched: true } });

    // A belief revision that is no longer its lineage's head cannot be challenged.
    ctx.magnus.belief(REF, { parent: belief.revision });
    expect(await json(await challenge({}))).toMatchObject({ error: { code: 'LUCENT_CONFLICT' } });
    ctx.magnus.assertContract();
  });

  it('runs an operator-written challenge as an ordinary, unscored task linked to the belief', async () => {
    ctx = await createTestContext();
    lucent();
    const belief = ctx.magnus.belief(REF, { scope: 'multi-hop-lookup', claim: 'I stop after the first hop.' });
    const created = await ctx.call('POST', `${LAB}/challenges`, { body: { revision: belief.revision, request_id: randomUUID(), prompt: 'Who chairs the committee that funds the bridge?' } });
    expect(created.status).toBe(201);
    const answer = await json(created);
    expect(answer).toMatchObject({ scored: false, linked: true, link_error: null, note: expect.stringContaining('does not score') });
    const prompt = ctx.magnus.tasks.get(answer.task_id)!.prompt;
    expect(prompt).toContain('I stop after the first hop.');
    expect(prompt.endsWith('Task:\nWho chairs the committee that funds the bridge?')).toBe(true);
    expect(ctx.magnus.notes.at(-1)).toMatchObject({ actingSubject: 'subject-operator', body: { kind: 'operator_challenge',
      sources: [{ kind: 'task', ref: answer.task_id }, { kind: 'note', ref: `lucent-belief:${belief.revision}` }] } });
    // Its answer cannot be scored as a packet challenge.
    expect((await ctx.call('POST', `${LAB}/challenges/${answer.task_id}/score`, { body: { revision: belief.revision } })).status).toBe(404);
    ctx.magnus.assertContract();
  });
});
