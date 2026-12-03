// What Studio presents to Magnus for a signed-in person, route by route: that person's own token,
// exchanged at Oathweave once per request, and nothing Studio writes itself.
import { afterEach, describe, expect, it } from 'vitest';
import { createProject, createTestContext, EMBERPATH_KEY, json, publishTeam, waitFor, type TestContext } from './helpers.js';

let ctx: TestContext;
afterEach(async () => { await ctx?.close(); });

const REF = 'node1~lead';
const action = (call: { body?: unknown }) => (call.body as { action?: string } | undefined)?.action;
const newAgent = { node_id: 'node3', profile: 'cartographer', soul_md: 'S', identity_md: 'I', model: { emberpath_alias: 'fixture' }, emberpath_client_key: EMBERPATH_KEY };

describe('acting for the signed-in person', () => {
  it('exchanges that request\'s own token once, and Magnus sees the person only through it', async () => {
    ctx = await createTestContext();
    ctx.magnus.skillMap.set(REF, [{ name: 'research', enabled: false }]);
    const token = await ctx.token();
    await ctx.call('PUT', `/agents/${REF}/draft`, { token, body: { draft: { soul: 'Calm and exact.', skills_enabled: ['research'], model: 'fixture-alias' } } });
    const before = ctx.oathweave.exchanges.length;
    const sent = ctx.magnus.calls.length;
    const applied = await json(await ctx.call('POST', `/agents/${REF}/apply`, { token, body: { parts: ['soul', 'skills', 'model'] } }));
    expect(applied.results.map((result: { status: string }) => result.status)).toEqual(['applied', 'applied', 'applied']);
    // One request, several Magnus changes, one exchange: of exactly the token the browser sent.
    const calls = ctx.magnus.calls.slice(sent);
    expect(calls.filter(call => call.method === 'POST').length).toBeGreaterThanOrEqual(3);
    expect(ctx.oathweave.exchanges).toHaveLength(before + 1);
    expect(ctx.oathweave.exchanges.at(-1)).toMatchObject({ subject: 'subject-operator', subjectToken: token,
      form: { client_id: 'ardentstudio-magnus', audience: 'magnus', scope: 'magnus:view magnus:operate magnus:admin' } });
    for (const call of calls.filter(item => item.method === 'POST' || item.path.endsWith('/config'))) expect(call.actingSubject, `${call.method} ${call.path}`).toBe('subject-operator');
    for (const call of ctx.magnus.calls) {
      expect(call.headers['x-acting-subject']).toBeUndefined();
      // The person's Studio token goes to Oathweave only, never to Magnus.
      expect(call.headers.authorization).not.toContain(token);
    }
    // The next request exchanges again, even for the same person and token.
    await ctx.call('PUT', `/agents/${REF}/draft`, { token, body: { draft: { model: 'other-alias' } } });
    expect(ctx.oathweave.exchanges).toHaveLength(before + 2);
  });

  it('keeps people apart: each request carries its own person', async () => {
    ctx = await createTestContext();
    ctx.magnus.admins.add('subject-member');
    const [operator, member] = await Promise.all([ctx.token(), ctx.token({ sub: 'subject-member' })]);
    const save = (token: string, text: string) => ctx.call('PUT', `/agents/${REF}/draft`, { token, body: { draft: { soul: text } } })
      .then(() => ctx.call('POST', `/agents/${REF}/apply`, { token, body: { parts: ['soul'] } }));
    // Two people at once. A person's draft of an agent is one record, so the operator's second save follows the
    // first: started together, whichever apply came second could find the draft already applied and send nothing.
    await Promise.all([save(operator, 'From the operator.'), save(member, 'From the member.')]);
    await save(operator, 'Operator again.');
    const saves = ctx.magnus.calls.filter(call => action(call) === 'identity-save');
    expect(saves).toHaveLength(3);
    for (const call of saves) {
      const text = ((call.body as { body: { text: string } }).body.text);
      expect(call.actingSubject, text).toBe(text.includes('member') ? 'subject-member' : 'subject-operator');
    }
    expect(ctx.oathweave.exchanges.map(exchange => exchange.subject).sort()).toEqual(['subject-member', 'subject-operator', 'subject-operator']);
    // Every exchange was of the token its own request arrived with.
    for (const exchange of ctx.oathweave.exchanges) expect(exchange.subjectToken).toBe(exchange.subject === 'subject-member' ? member : operator);
  });

  it('follows the person\'s own Magnus role: an ADMIN action is refused for someone who is not one', async () => {
    ctx = await createTestContext();
    const member = await ctx.token({ sub: 'subject-member' });
    const refused = await ctx.call('POST', '/agents', { token: member, body: newAgent });
    expect(refused.status).toBe(403);
    expect((await json(refused)).error.code).toBe('ACTING_ADMIN_REQUIRED');
    expect(ctx.magnus.calls.find(call => call.path === '/api/v1/ardent/agents')?.actingSubject).toBe('subject-member');
    expect((await ctx.call('POST', '/agents', { body: newAgent })).status).toBe(201);
    expect(ctx.magnus.calls.filter(call => call.path === '/api/v1/ardent/agents').at(-1)?.actingSubject).toBe('subject-operator');
  });

  it('fails closed with a clear error when Oathweave has no exchange policy, and sends Magnus nothing for the person', async () => {
    ctx = await createTestContext();
    ctx.oathweave.refuse = { error: 'unauthorized_client', error_description: 'Client is not authorized for token exchange' };
    await ctx.call('PUT', `/agents/${REF}/draft`, { body: { base: { config_revision: 'c'.repeat(64) }, draft: { soul: 'Calm.', model: 'fixture-alias' } } });
    const sent = ctx.magnus.calls.length;

    const created = await ctx.call('POST', '/agents', { body: newAgent });
    expect(created.status).toBe(409);
    const { error } = await json(created);
    expect(error.code).toBe('TOKEN_EXCHANGE_NOT_CONFIGURED');
    expect(error.message).toMatch(/Oathweave does not let the client ardentstudio-magnus exchange a sign-in for the audience magnus/);
    expect(error.message).toMatch(/add that client's IAM_TOKEN_EXCHANGE_POLICIES entry and restart Oathweave.*IAM_MACHINE_CLIENT_SECRETS.*registered by hand also needs the token-exchange grant/);
    // It names no Oathweave version: which release can do it is the documentation's to say.
    expect(error.message).not.toMatch(/\d+\.\d+\.\d+/);
    expect(JSON.stringify(error)).not.toContain(EMBERPATH_KEY);

    const applied = await json(await ctx.call('POST', `/agents/${REF}/apply`, { body: { parts: ['soul', 'model'] } }));
    expect(applied.results).toMatchObject([{ part: 'soul', status: 'failed', code: 'TOKEN_EXCHANGE_NOT_CONFIGURED' }, { part: 'model', status: 'failed', code: 'TOKEN_EXCHANGE_NOT_CONFIGURED' }]);
    expect(applied.results[0].error).toMatch(/IAM_TOKEN_EXCHANGE_POLICIES/);
    expect(applied.draft.draft).toEqual({ soul: 'Calm.', model: 'fixture-alias' });

    const installed = await ctx.call('POST', `/agents/${REF}/skills/install`, { body: { source: 'hiveskills', name: 'research', version: '1.0.0' } });
    expect([installed.status, (await json(installed)).error.code]).toEqual([409, 'TOKEN_EXCHANGE_NOT_CONFIGURED']);
    const mode = await ctx.call('PUT', `/agents/${REF}/cognition/mode`, { body: { mode: 'observe' } });
    expect([mode.status, (await json(mode)).error.code]).toEqual([409, 'TOKEN_EXCHANGE_NOT_CONFIGURED']);

    // Nothing was sent to Magnus for the person: no action, no service-token stand-in, no header.
    const after = ctx.magnus.calls.slice(sent);
    expect(after.filter(call => call.method === 'POST')).toEqual([]);
    expect(after.filter(call => call.path.endsWith('/config'))).toEqual([]);
    expect(after.every(call => call.actingSubject === undefined && call.headers['x-acting-subject'] === undefined)).toBe(true);
    // What needs no person keeps working: reads are Studio's own.
    expect((await json(await ctx.call('GET', '/agents'))).magnus).toEqual({ state: 'ok', error: null });
    // Once the policy exists, the same requests go through without a restart.
    ctx.oathweave.refuse = undefined;
    expect((await ctx.call('POST', '/agents', { body: newAgent })).status).toBe(201);
  });

  it('says so when the person holds no Magnus permission, or Oathweave is down', async () => {
    ctx = await createTestContext();
    ctx.oathweave.refuse = { error: 'invalid_scope', error_description: 'None of the requested permissions can be delegated' };
    const denied = await ctx.call('POST', '/agents', { body: newAgent });
    expect(denied.status).toBe(403);
    expect((await json(denied)).error).toMatchObject({ code: 'MAGNUS_ACCESS_REQUIRED', message: expect.stringContaining('holds no Magnus permission') });
    ctx.oathweave.refuse = undefined;
    ctx.oathweave.unreachable = true;
    const down = await ctx.call('POST', '/agents', { body: newAgent });
    expect(down.status).toBe(503);
    expect((await json(down)).error.code).toBe('TOKEN_EXCHANGE_UNAVAILABLE');
    expect(ctx.magnus.calls.some(call => call.path === '/api/v1/ardent/agents')).toBe(false);
  });

  it('gets a new delegated token once when Magnus answers that one ran out', async () => {
    ctx = await createTestContext();
    await ctx.call('PUT', `/agents/${REF}/draft`, { body: { draft: { soul: 'Calm.' } } });
    const before = ctx.oathweave.exchanges.length;
    // The token the next exchange will issue is refused once, as an expired one would be.
    ctx.magnus.expiredDelegations.add(`fixture-delegated~subject-operator~${before + 1}`);
    const applied = await json(await ctx.call('POST', `/agents/${REF}/apply`, { body: { parts: ['soul'] } }));
    expect(applied.results[0]).toMatchObject({ part: 'soul', status: 'applied' });
    expect(ctx.oathweave.exchanges).toHaveLength(before + 2);
  });
});

describe('Studio\'s own work', () => {
  it('runs a team turn with the service token: no person, no exchange', async () => {
    ctx = await createTestContext();
    const project = await createProject(ctx);
    await publishTeam(ctx, project.id);
    const direct = await json(await ctx.call('POST', `/projects/${project.id}/conversations`, { body: { kind: 'direct', role_key: 'mapper' } }));
    const exchanged = ctx.oathweave.exchanges.length;
    const posted = await json(await ctx.call('POST', `/conversations/${direct.id}/messages`, { body: { body_md: 'How big is the valley?' } }));
    const [ardent] = await ctx.magnus.submitted(1);
    await waitFor(() => ctx.store.tasks.get(posted.tasks[0].id)!.ardent.task_id && ctx.magnus.openStreams(ardent!.id));
    ctx.magnus.finish(ardent!.id, { state: 'completed', result: JSON.stringify({ outcome: 'complete', summary: 'Twelve miles.' }) });
    await waitFor(() => ctx.store.room.messageForArdentTask(ardent!.id));
    // The conductor submitted, followed and read the turn after the request that asked for it had ended.
    const turn = ctx.magnus.calls.filter(call => call.path.includes('/installations/'));
    expect(turn.some(call => ['mission-submit', 'task-submit'].includes(action(call) ?? ''))).toBe(true);
    for (const call of turn) {
      expect(call.actingSubject, `${call.method} ${call.path}`).toBeUndefined();
      expect(call.headers.authorization).toBe('Bearer fixture-service-token');
      expect(call.headers['x-acting-subject']).toBeUndefined();
    }
    expect(ctx.oathweave.exchanges).toHaveLength(exchanged);
  });
});
