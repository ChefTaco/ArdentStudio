import { silentLogger } from '../src/logger.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestContext, json, profile, type TestContext } from './helpers.js';
import { readyResponseSchema } from '../src/shared/browser.js';

let ctx: TestContext;
afterEach(() => ctx?.close());

describe('agents through Magnus', () => {
  it('lists Magnus profiles with Studio presentation, as Studio itself whoever asks', async () => {
    ctx = await createTestContext();
    ctx.magnus.profiles = [profile('node1', 'lead'), profile('node2', 'mapper', { running: false }), profile('node3', 'broken', { error: 'Config invalid' })];
    ctx.store.agents.savePresentation({ agentRef: 'node1~lead', portrait: { preset: 'silhouette-a', accent: 'amber', emblem: 'crown' }, avatarFileId: null, displayName: 'Story Lead', updatedBy: 'operator' });
    const list = await json(await ctx.call('GET', '/agents'));
    expect(list.magnus).toEqual({ state: 'ok', error: null });
    expect(list.available_count).toBe(1);
    expect(list.agents.map((agent: { agent_ref: string; display_name: string; available: boolean }) => [agent.agent_ref, agent.display_name, agent.available])).toEqual([
      ['node1~lead', 'Story Lead', true], ['node2~mapper', 'mapper', false], ['node3~broken', 'broken', false],
    ]);
    expect(list.agents[0]).not.toHaveProperty('hostname');
    // A read is Studio's own: the service token, no exchange, and nothing that names the person.
    expect(ctx.magnus.calls.at(-1)).toMatchObject({ method: 'GET', path: '/api/v1/ardent/profiles', headers: { authorization: 'Bearer fixture-service-token' } });
    expect(ctx.magnus.calls.at(-1)!.actingSubject).toBeUndefined();
    expect(ctx.oathweave.exchanges).toHaveLength(0);
  });

  it('reports Magnus being unavailable instead of inventing agents', async () => {
    ctx = await createTestContext();
    ctx.magnus.fail = true;
    expect(await json(await ctx.call('GET', '/agents'))).toEqual({ agents: [], available_count: 0, magnus: { state: 'unavailable', error: 'Magnus unavailable' } });
  });
});

describe('health', () => {
  it('is live without a token', async () => {
    ctx = await createTestContext();
    const response = await ctx.call('GET', '/health/live', { token: null });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
  });

  it('is ready only with Magnus, HiveMem and at least one available agent', async () => {
    ctx = await createTestContext();
    const ready = await ctx.call('GET', '/health/ready', { token: null });
    expect(ready.status).toBe(200);
    expect(await ready.json()).toMatchObject({ status: 'ready', checks: { agents: { status: 'ok', available: 3 } } });
    ctx.close();
    ctx = await createTestContext();
    ctx.magnus.profiles = [profile('node1', 'lead', { reachable: false })];
    const noAgents = await ctx.call('GET', '/health/ready', { token: null });
    expect(noAgents.status).toBe(503);
    expect(await noAgents.json()).toMatchObject({ status: 'not_ready', checks: { magnus: { status: 'ok' }, agents: { status: 'unavailable', available: 0 } } });
    ctx.close();
    ctx = await createTestContext();
    ctx.hivemem.healthy = false;
    expect(await (await ctx.call('GET', '/health/ready', { token: null })).json()).toMatchObject({ status: 'not_ready', checks: { hivemem: { status: 'unavailable', error: 'HIVEMEM_UNAVAILABLE' } } });
  });

  it('answers only codes without a token, and logs what a dependency said once', async () => {
    const warnings: Array<Record<string, unknown> | undefined> = [];
    ctx = await createTestContext({ logger: { ...silentLogger, warn: (_message, fields) => warnings.push(fields) } });
    ctx.magnus.fail = true;
    ctx.hivemem.healthy = false;
    const response = await ctx.call('GET', '/health/ready', { token: null });
    expect(response.status).toBe(503);
    const text = await response.text();
    expect(JSON.parse(text)).toMatchObject({ checks: {
      magnus: { status: 'unavailable', error: 'MAGNUS_UNAVAILABLE' }, hivemem: { status: 'unavailable', error: 'HIVEMEM_UNAVAILABLE' },
    } });
    expect(text).not.toMatch(/Magnus unavailable|HiveMem down|127\.0\.0\.1/);
    expect(warnings).toEqual(expect.arrayContaining([
      { check: 'magnus', error: 'Magnus unavailable' }, { check: 'hivemem', error: 'HiveMem down' },
    ]));
  });

  it('shares one readiness run between concurrent requests', async () => {
    ctx = await createTestContext();
    const health = ctx.hivemem.health.bind(ctx.hivemem);
    let runs = 0;
    let release: (() => void) | undefined;
    const gate = new Promise<void>(resolve => { release = resolve; });
    ctx.hivemem.health = async () => { runs++; await gate; return health(); };
    const answers = Array.from({ length: 5 }, () => ctx.call('GET', '/health/ready', { token: null }));
    await new Promise(resolve => setTimeout(resolve, 10));
    release!();
    const responses = await Promise.all(answers);
    expect(responses.map(response => response.status)).toEqual([200, 200, 200, 200, 200]);
    expect(runs).toBe(1);
  });

  it('keeps the published readiness body exactly', async () => {
    ctx = await createTestContext();
    const body: unknown = await (await ctx.call('GET', '/health/ready', { token: null })).json();
    expect(readyResponseSchema.strict().safeParse(body).success).toBe(true);
    expect(body).toEqual({ status: 'ready', checks: {
      database: { status: 'ok', error: null }, magnus: { status: 'ok', error: null }, hivemem: { status: 'ok', error: null },
      agents: { status: 'ok', available: 3 },
    } });
  });
});

describe('request context', () => {
  it('echoes a valid inbound request ID and generates one otherwise', async () => {
    ctx = await createTestContext();
    const echoed = await ctx.call('GET', '/health/live', { token: null, headers: { 'x-request-id': 'req-fixture-1' } });
    expect(echoed.headers.get('x-request-id')).toBe('req-fixture-1');
    const correlated = await ctx.call('GET', '/health/live', { token: null, headers: { 'x-correlation-id': 'corr-fixture-1' } });
    expect(correlated.headers.get('x-request-id')).toBe('corr-fixture-1');
    const generated = await ctx.call('GET', '/projects', { token: null });
    expect(generated.status).toBe(401);
    expect(generated.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
  });
});
