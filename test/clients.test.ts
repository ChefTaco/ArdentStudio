import { createRequestContext, isValidTraceparent, runWithRequestContext } from '@hivemagnus/hive-common/context';
import { decodeExecutionHeader, EXECUTION_HEADER } from '@hivemagnus/hive-common/execution';
import { ardentServiceActionRequestSchema, ardentServiceRoutes } from '@hivemagnus/magnus-contracts/ardent-service';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { PersonToken } from '../src/auth/person-token.js';
import { ChatterMostClient } from '../src/clients/chattermost.js';
import { HiveMemClient, HiveMemError } from '../src/clients/hivemem.js';
import { actsForPerson, MAX_SSE_EVENT_BYTES, MagnusClient, MagnusError, parseAgentRef, STUDIO_ACTIONS } from '../src/clients/magnus.js';
import { isServiceTokenError, ServiceTokenProvider } from '../src/clients/service-token.js';
import { ACCESS_TOKEN_TYPE, DELEGATION_EXPIRY_MARGIN_MS, DelegationError, PersonTokenExchange, TOKEN_EXCHANGE_GRANT } from '../src/clients/token-exchange.js';
import { delegatedToken } from './fake-magnus.js';
import { profile } from './helpers.js';

type Call = { url: string; init: RequestInit };
function recorder(answer: (call: Call, index: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const call = { url: String(input), init };
    calls.push(call);
    return answer(call, calls.length - 1);
  }) as typeof fetch;
  return { calls, fetcher };
}
const headers = (call: Call) => new Headers(call.init.headers);
const TOKEN_URL = 'https://identity.example.com/api/v1/oauth/token';
const fixedTokens = { token: async () => 'fixture-service-token', invalidate: () => undefined };
/** The retired header a caller could write itself. Studio must never send it. */
const ACTING_SUBJECT_HEADER = 'x-acting-subject';
/** A signed-in person's own (fake) Studio token, as one request holds it. */
const personToken = (subject = 'subject-operator', token = `fixture-person-token-of-${subject}`) => new PersonToken(subject, token);
/** A delegation that answers without Oathweave, for tests of what Magnus is sent. */
const fixedDelegation = { token: async (person: PersonToken) => delegatedToken(person.subject, 1), forget: () => undefined };
const TASK = '11111111-1111-4111-8111-111111111111';

describe('service tokens', () => {
  it('fetch a client_credentials token, cache it and refresh before expiry', async () => {
    let now = 1_000_000;
    let issued = 0;
    const { calls, fetcher } = recorder(() => Response.json({ access_token: `fixture-token-${++issued}`, expires_in: 300 }));
    const provider = new ServiceTokenProvider({ tokenUrl: TOKEN_URL, clientId: 'ardentstudio-magnus', clientSecret: 'fixture-secret', scope: 'magnus:studio', fetch: fetcher, now: () => now });
    expect(await provider.token()).toBe('fixture-token-1');
    expect(await provider.token()).toBe('fixture-token-1');
    expect(calls).toHaveLength(1);
    const form = new URLSearchParams(String(calls[0]!.init.body));
    expect(Object.fromEntries(form)).toEqual({ grant_type: 'client_credentials', client_id: 'ardentstudio-magnus', client_secret: 'fixture-secret', scope: 'magnus:studio' });
    expect(calls[0]!.init.redirect).toBe('error');
    now += 250_000;
    expect(await provider.token()).toBe('fixture-token-1');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(await provider.token()).toBe('fixture-token-2');
    provider.invalidate();
    expect(await provider.token()).toBe('fixture-token-3');
  });

  it('back off after a failure without leaking the secret', async () => {
    let now = 0;
    const { calls, fetcher } = recorder(() => new Response('fixture-secret echoed', { status: 401 }));
    const provider = new ServiceTokenProvider({ tokenUrl: TOKEN_URL, clientId: 'c', clientSecret: 'fixture-secret', fetch: fetcher, now: () => now });
    const error = await provider.token().then(() => new Error("unexpected success"), (caught: unknown) => caught as Error);
    expect(error.message).toBe('Oathweave token request failed (HTTP 401)');
    await expect(provider.token()).rejects.toThrow(/backing off/);
    expect(calls).toHaveLength(1);
    now += 6_000;
    await expect(provider.token()).rejects.toThrow(/HTTP 401/);
    expect(isServiceTokenError(error)).toBe(true);
    expect(JSON.stringify(error)).not.toContain('fixture-secret');
  });

  it('refuse a plain HTTP token URL', () => {
    const { fetcher } = recorder(() => Response.json({ access_token: 'fixture-token' }));
    for (const tokenUrl of ['http://identity.example.com/api/v1/oauth/token', 'http://127.0.0.1:4200/api/v1/oauth/token']) {
      expect(() => new ServiceTokenProvider({ tokenUrl, clientId: 'c', clientSecret: 'fixture-secret', fetch: fetcher })).toThrow(/https/);
    }
    expect(() => new ServiceTokenProvider({ tokenUrl: 'http://127.0.0.1:4200/api/v1/oauth/token', clientId: 'c', clientSecret: 'fixture-secret', fetch: fetcher, allowInsecureLoopback: true })).not.toThrow();
  });

  it('share one request between concurrent callers and refuse an oversized response', async () => {
    let release: (() => void) | undefined;
    const { calls, fetcher } = recorder(() => new Promise<Response>(resolve => { release = () => resolve(Response.json({ access_token: 'fixture-token', expires_in: 300 })); }));
    const provider = new ServiceTokenProvider({ tokenUrl: TOKEN_URL, clientId: 'c', clientSecret: 'fixture-secret', fetch: fetcher });
    const waiting = Promise.all([provider.token(), provider.token()]);
    await new Promise(resolve => setTimeout(resolve, 0));
    release!();
    expect(await waiting).toEqual(['fixture-token', 'fixture-token']);
    expect(calls).toHaveLength(1);
    const big = recorder(() => Response.json({ access_token: 'x'.repeat(70 * 1024) }));
    const bounded = new ServiceTokenProvider({ tokenUrl: TOKEN_URL, clientId: 'c', clientSecret: 'fixture-secret', fetch: big.fetcher });
    await expect(bounded.token()).rejects.toThrow('Oathweave token response is malformed');
  });
});

describe('Magnus client', () => {
  it('lists profiles with the service token, also for a person, and names nobody in a header', async () => {
    const { calls, fetcher } = recorder(() => Response.json({ success: true, data: [profile('node1', 'lead')] }));
    const client = new MagnusClient({ baseUrl: 'https://magnus.example.com/', tokens: fixedTokens, delegation: fixedDelegation, fetch: fetcher });
    const profiles = await client.listProfiles({ person: personToken() });
    expect(profiles[0]).toMatchObject({ id: 'lead', nodeId: 'node1' });
    expect(calls[0]!.url).toBe('https://magnus.example.com/api/v1/ardent/profiles');
    expect(headers(calls[0]!).get('authorization')).toBe('Bearer fixture-service-token');
    await client.listProfiles();
    for (const call of calls) expect(headers(call).has(ACTING_SUBJECT_HEADER)).toBe(false);
  });

  it('reads allow-listed resources and runs the released actions', async () => {
    const { calls, fetcher } = recorder(call => {
      if (call.url.endsWith('/skills')) return Response.json({ success: true, data: { skills: [{ name: 'research', enabled: true, hash: 'x' }] } });
      if (call.url.includes('/events')) return Response.json({ success: true, data: { events: [{ sequence: 3, task_id: TASK, kind: 'task_completed', created_ms: 1 }] } });
      return Response.json({ success: true, data: { task_id: TASK, state: 'queued' } });
    });
    const client = new MagnusClient({ baseUrl: 'https://magnus.example.com', tokens: fixedTokens, fetch: fetcher });
    expect(await client.skills('node1~lead')).toEqual([{ name: 'research', enabled: true, hash: 'x' }]);
    expect(calls[0]!.url).toBe('https://magnus.example.com/api/v1/ardent/installations/node1/profiles/lead/skills');
    expect((await client.taskEvents('node1~lead', TASK, 2))[0]!.sequence).toBe(3);
    expect(calls[1]!.url).toBe(`https://magnus.example.com/api/v1/ardent/installations/node1/profiles/lead/tasks/${TASK}/events?after=2`);
    expect(await client.submitTask('node1~lead', { prompt: 'Outline the adventure', idempotency_key: TASK })).toEqual({ task_id: TASK, state: 'queued' });
    expect(calls[2]!.url).toBe('https://magnus.example.com/api/v1/ardent/installations/node1/profiles/lead/action');
    expect(JSON.parse(String(calls[2]!.init.body))).toEqual({ action: 'task-submit', body: { prompt: 'Outline the adventure', idempotency_key: TASK } });
    await expect(client.submitTask('node1~lead', { prompt: 'x'.repeat(16_001), idempotency_key: TASK })).rejects.toThrow(/16000/);
    await expect(client.cancelTask('node1~lead', 'not-a-task')).rejects.toThrow(/task ID/);
    await client.cancelTask('node1~lead', TASK);
    expect(JSON.parse(String(calls[3]!.init.body))).toEqual({ action: 'task-cancel', target: TASK });
  });

  it('maps Magnus errors, and renews a rejected service token once', async () => {
    let invalidated = 0;
    const tokens = { token: async () => `fixture-token-${invalidated}`, invalidate: () => { invalidated++; } };
    const { calls, fetcher } = recorder((_call, index) => index === 0 ? new Response('', { status: 401 })
      : Response.json({ success: false, error: { code: 'DEPENDENCY_UNAVAILABLE', message: 'Ardent node unavailable' } }, { status: 503 }));
    const client = new MagnusClient({ baseUrl: 'https://magnus.example.com', tokens, fetch: fetcher });
    const error = await client.listProfiles().catch((caught: unknown) => caught as MagnusError);
    expect(error).toBeInstanceOf(MagnusError);
    expect(error).toMatchObject({ status: 503, code: 'DEPENDENCY_UNAVAILABLE', message: 'Ardent node unavailable' });
    expect(invalidated).toBe(1);
    expect(headers(calls[1]!).get('authorization')).toBe('Bearer fixture-token-1');
  });

  it('calls the Studio routes with their Magnus shapes', async () => {
    const { calls, fetcher } = recorder(call => call.url.endsWith('/stream?after=4')
      ? new Response('event: task.delta\ndata: {"step":1,"text":"Hel"}\n\nid: 5\nevent: task.event\ndata: {"sequence":5}\n\n', { headers: { 'content-type': 'text/event-stream' } })
      : call.url.endsWith('/installations/node1') ? Response.json({ success: true, data: { installed: true, version: '2.2.0', owner: 'operator', profiles: [], checkedAt: 'x',
        nodeId: 'node1', nodeName: 'Node 1', hostname: 'node1.example.com', reachable: true, error: null, capabilities: { studio: 2 } } })
        : call.url.includes('/action') && JSON.parse(String(call.init.body)).action === 'session-open'
          ? Response.json({ success: true, data: { id: TASK, caller: 'management', context: 'mission', key: 'studio:k', created_ms: 1, updated_ms: 1 } })
          : Response.json({ success: true, data: { operationId: 'op-1', task_id: TASK, state: 'queued', steps: [] } }));
    const client = new MagnusClient({ baseUrl: 'https://magnus.example.com', tokens: fixedTokens, delegation: fixedDelegation, fetch: fetcher });
    expect(await client.studioLevel('node1')).toBe(2);
    expect((await client.openSession('node1~lead', { key: 'studio:k', context: 'mission' })).id).toBe(TASK);
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ action: 'session-open', body: { key: 'studio:k', context: 'mission' } });
    const mission = { id: 'tsk_1', revision: 1, parent_task: null, constraints: [], allowed_actions: ['observe' as const], resources: ['tool:team_ask_user'],
      deadline: 4_000_000_000, acceptance_criteria: ['Reply'], expected_artifacts: [] };
    await client.submitMission('node1~lead', { session_id: TASK, objective: 'Draft', mission, idempotency_key: 'tsk_1' });
    expect(JSON.parse(String(calls[2]!.init.body))).toMatchObject({ action: 'mission-submit', body: { session_id: TASK, objective: 'Draft', mission } });
    await expect(client.submitMission('node1~lead', { objective: 'Draft', mission: { ...mission, resources: [] }, idempotency_key: 'tsk_1' })).rejects.toThrow(/Mission is invalid/);
    await expect(client.submitMission('node1~lead', { objective: 'Draft', mission, idempotency_key: 'tsk_1',
      context_items: [{ title: 'Big', text: 'x'.repeat(70_000) }] })).rejects.toThrow(/64 KiB/);
    const events = [];
    for await (const event of client.streamTask('node1~lead', TASK, { after: 4 })) events.push(event);
    expect(events).toEqual([{ event: 'task.delta', data: '{"step":1,"text":"Hel"}' }, { event: 'task.event', data: '{"sequence":5}', id: '5' }]);
    const deploy = { nodeId: 'node1', profile: 'mapper', soul_md: 'Soul', identity_md: 'Identity', model: { emberpath_alias: 'fixture' }, skills: [], hivemem: true as const };
    const before = calls.length;
    await expect(client.createAgent(deploy, {})).rejects.toMatchObject({ name: 'DelegationError', code: 'PERSON_TOKEN_REQUIRED' });
    expect(calls).toHaveLength(before);
    expect(await client.createAgent(deploy, { person: personToken() })).toEqual({ operationId: 'op-1' });
    expect(headers(calls.at(-1)!).get('authorization')).toBe(`Bearer ${delegatedToken('subject-operator', 1)}`);
    expect(calls.at(-1)!.url).toBe('https://magnus.example.com/api/v1/ardent/agents');
    // Magnus #164's write-only Emberpath client key goes on as it came, and a malformed one never leaves.
    await client.createAgent({ ...deploy, emberpath_client_key: 'fixture-emberpath-client-key-0001' }, { person: personToken() });
    expect(JSON.parse(String(calls.at(-1)!.init.body))).toMatchObject({ model: { emberpath_alias: 'fixture' }, emberpath_client_key: 'fixture-emberpath-client-key-0001' });
    expect(JSON.parse(String(calls.at(-2)!.init.body))).not.toHaveProperty('emberpath_client_key');
    const sentBefore = calls.length;
    await expect(client.createAgent({ ...deploy, emberpath_client_key: 'not a key' }, { person: personToken() })).rejects.toThrow();
    expect(calls).toHaveLength(sentBefore);
    await expect(client.createAgent({ ...deploy, model: { base_url: 'https://user:secret@llm.example.com', model: 'm' } }, { person: personToken() })).rejects.toThrow();
    expect(STUDIO_ACTIONS).toEqual(['session-open', 'mission-submit', 'task-pause', 'task-resume', 'preview-submit', 'development-note', 'skill-install']);
  });

  it('parses agent references strictly', () => {
    expect(parseAgentRef('node-1~lead_2')).toEqual({ nodeId: 'node-1', profile: 'lead_2' });
    for (const bad of ['node1', 'node1~', '~lead', 'a~b~c', 'node/1~lead', '../x~y']) expect(() => parseAgentRef(bad), bad).toThrow();
    // A part of only dots would be a path segment that leaves the profile's routes.
    for (const bad of ['..~..', '.~lead', 'node1~..', '...~lead', 'node1~.']) expect(() => parseAgentRef(bad), bad).toThrow();
    expect(parseAgentRef('node.1~lead.v2')).toEqual({ nodeId: 'node.1', profile: 'lead.v2' });
  });

  it('never builds a Magnus URL from a reference part that is only dots', async () => {
    const { calls, fetcher } = recorder(() => Response.json({ success: true, data: {} }));
    const client = new MagnusClient({ baseUrl: 'https://magnus.example.com', tokens: fixedTokens, fetch: fetcher });
    // Unchecked, these would be normalized to /api/v1/ardent/skills and /api/v1/ardent, outside any profile.
    await expect(client.skills('..~..')).rejects.toMatchObject({ code: 'INVALID_AGENT_REF' });
    await expect(client.action('..~lead', 'session-open', { body: {} })).rejects.toMatchObject({ code: 'INVALID_AGENT_REF' });
    await expect(client.getInstallation('..')).rejects.toMatchObject({ code: 'INVALID_AGENT_REF' });
    await expect(client.studioLevel('.')).rejects.toMatchObject({ code: 'INVALID_AGENT_REF' });
    expect(calls).toEqual([]);
    await client.skills('node.1~lead.v2').catch(() => undefined);
    expect(calls[0]!.url).toBe('https://magnus.example.com/api/v1/ardent/installations/node.1/profiles/lead.v2/skills');
  });

  it('sends prepared submissions byte for byte, with `execution` only when given', async () => {
    const { calls, fetcher } = recorder(() => Response.json({ success: true, data: { task_id: TASK, state: 'queued' } }));
    const client = new MagnusClient({ baseUrl: 'https://magnus.example.com', tokens: fixedTokens, fetch: fetcher });
    const plain = client.prepareSubmission({ action: 'task-submit', body: { prompt: 'Draft', idempotency_key: TASK } });
    expect(plain).toEqual({ action: 'task-submit', request: JSON.stringify({ action: 'task-submit', body: { prompt: 'Draft', idempotency_key: TASK } }) });
    const execution = { v: 1 as const, root: 'hx1:studio:local:request:msg_1', self: 'hx1:studio:local:task:tsk_1', attempt: 1 };
    const carried = client.prepareSubmission({ action: 'task-submit', body: { prompt: 'Draft', idempotency_key: TASK } }, execution);
    expect(JSON.parse(carried.request)).toEqual({ action: 'task-submit', body: { prompt: 'Draft', idempotency_key: TASK }, execution });
    expect(() => client.prepareSubmission({ action: 'task-submit', body: { prompt: '', idempotency_key: TASK } })).toThrow(MagnusError);
    expect(await client.submitPrepared('node1~lead', carried, { execution })).toEqual({ task_id: TASK, state: 'queued' });
    await client.submitPrepared('node1~lead', carried, { execution });
    expect(calls[0]!.init.body).toBe(carried.request);
    expect(calls[1]!.init.body).toBe(carried.request);
    expect(decodeExecutionHeader(headers(calls[0]!).get(EXECUTION_HEADER))).toEqual(execution);
  });

  it('sends a request id and traceparent on every call: the current request\'s, or new ones for background work', async () => {
    const { calls, fetcher } = recorder(() => Response.json({ success: true, data: [] }));
    const client = new MagnusClient({ baseUrl: 'https://magnus.example.com', tokens: fixedTokens, fetch: fetcher });
    await client.listProfiles();
    await client.listProfiles();
    const [first, second] = calls.map(headers);
    expect(first!.get('x-request-id')).toBeTruthy();
    expect(first!.get('x-request-id')).not.toBe(second!.get('x-request-id'));
    expect(isValidTraceparent(first!.get('traceparent'))).toBe(true);
    expect(first!.has(EXECUTION_HEADER)).toBe(false);
    const execution = { v: 1 as const, root: 'hx1:studio:local:request:msg_1', self: 'hx1:studio:local:task:tsk_1' };
    const request = createRequestContext(new Headers({ 'x-request-id': 'req-fixture-1', traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' }));
    request.execution = { v: 1, root: 'hx1:studio:local:request:other' };
    await runWithRequestContext(request, () => client.listProfiles());
    await runWithRequestContext(request, () => client.listProfiles({ execution }));
    expect(headers(calls[2]!).get('x-request-id')).toBe('req-fixture-1');
    expect(headers(calls[2]!).get('traceparent')).toContain('0af7651916cd43dd8448eb211c80319c');
    expect(decodeExecutionHeader(headers(calls[2]!).get(EXECUTION_HEADER))?.root).toBe('hx1:studio:local:request:other');
    // A call's own execution context replaces the request's.
    expect(decodeExecutionHeader(headers(calls[3]!).get(EXECUTION_HEADER))).toEqual(execution);
  });

  it('keeps the Retry-After Magnus sent on its error', async () => {
    const { fetcher } = recorder(() => Response.json({ success: false, error: { code: 'RATE_LIMITED', message: 'Slow down' } }, { status: 429, headers: { 'retry-after': '7' } }));
    const client = new MagnusClient({ baseUrl: 'https://magnus.example.com', tokens: fixedTokens, fetch: fetcher });
    const error = await client.listProfiles().catch((caught: unknown) => caught as MagnusError);
    expect(error).toMatchObject({ status: 429, code: 'RATE_LIMITED', retryAfterMs: 7_000 });
  });

  it('reads the optional lineage level of a node agent', async () => {
    const installation = (capabilities: unknown) => Response.json({ success: true, data: { installed: true, version: '3.2.0', owner: 'operator', profiles: [], checkedAt: 'x',
      nodeId: 'node1', nodeName: 'Node 1', hostname: 'node1.example.com', reachable: true, error: null, capabilities } });
    let answer = installation({ studio: 4, lineage: 1, recovery: 1 });
    const client = new MagnusClient({ baseUrl: 'https://magnus.example.com', tokens: fixedTokens, fetch: (async () => answer) as typeof fetch });
    expect((await client.getInstallation('node1')).capabilities).toMatchObject({ studio: 4, lineage: 1 });
    answer = installation({ studio: 3 });
    expect((await client.getInstallation('node1')).capabilities?.lineage).toBeUndefined();
  });

  it('calls only routes and actions the published Magnus service contract allows', async () => {
    const { calls, fetcher } = recorder(() => Response.json({ success: false, error: { code: 'NOT_FOUND', message: 'fixture' } }, { status: 404 }));
    const client = new MagnusClient({ baseUrl: 'https://magnus.example.com', tokens: fixedTokens, delegation: fixedDelegation, fetch: fetcher });
    const ref = 'node1~lead';
    const acting = { person: personToken() };
    const revision = 'a'.repeat(64);
    const mission = { id: 'tsk_1', revision: 1, parent_task: null, constraints: [], allowed_actions: ['observe' as const], resources: ['tool:team_ask_user'],
      deadline: 4_000_000_000, acceptance_criteria: ['Reply'], expected_artifacts: [] };
    const attempts: Array<() => Promise<unknown>> = [
      () => client.listProfiles(), () => client.listInstallations(), () => client.getInstallation('node1'),
      () => client.status(ref), () => client.memoryStatus(ref), () => client.task(ref, TASK), () => client.skills(ref), () => client.taskEvents(ref, TASK),
      () => client.identity(ref, 'soul'), () => client.config(ref, acting), () => client.artifact(ref, revision),
      () => client.submitTask(ref, { prompt: 'Draft', idempotency_key: TASK }), () => client.cancelTask(ref, TASK),
      () => client.saveIdentity(ref, 'soul', { text: 'Soul', revision }, acting), () => client.setSkill(ref, 'research', { enabled: true, revision }, acting),
      () => client.installSkill(ref, { source: 'hiveskills', name: 'research', version: '1.0.0' }, acting),
      () => client.saveConfig(ref, { text: 'execution: {}', revision }, acting),
      () => client.openSession(ref, { key: 'studio:k' }), () => client.submitMission(ref, { objective: 'Draft', mission, idempotency_key: 'tsk_1' }),
      () => client.pauseTask(ref, TASK), () => client.resumeTask(ref, TASK), () => client.submitPreview(ref, { prompt: 'Hello' }, acting),
      () => client.addDevelopmentNote(ref, { kind: 'note', title: 'T', body: 'B' }, acting),
      () => client.taskArtifacts(ref, TASK), () => client.artifactManifest(ref, revision), () => client.development(ref, { limit: 5 }),
      async () => { for await (const _ of client.streamTask(ref, TASK)) break; },
      () => client.createAgent({ nodeId: 'node1', profile: 'mapper', soul_md: 'Soul', identity_md: 'Identity', model: { emberpath_alias: 'fixture' }, hivemem: true }, acting),
      () => client.agentOperation('op-1'), async () => { for await (const _ of client.streamAgentOperation('op-1')) break; },
      () => client.resumeAgentOperation('op-1', acting),
      () => client.submitPrepared(ref, client.prepareSubmission({ action: 'task-submit', body: { prompt: 'Draft', idempotency_key: TASK } })),
      () => client.submitPrepared(ref, client.prepareSubmission({ action: 'mission-submit', body: { objective: 'Draft', mission, idempotency_key: 'tsk_1' } })),
    ];
    for (const attempt of attempts) await expect(attempt()).rejects.toBeInstanceOf(MagnusError);
    expect(calls).toHaveLength(attempts.length);

    const routes = ardentServiceRoutes.map(route => ({
      method: route.method,
      pattern: new RegExp(`^/api/v1${route.path.replace('{resource}', '.+').replace(/\{[A-Za-z]+\}/g, '[^/]+')}$`),
    }));
    const actions = new Set(ardentServiceActionRequestSchema.options.map(option => option.shape.action.value));
    for (const call of calls) {
      const url = new URL(call.url);
      expect(routes.some(route => route.method === call.init.method && route.pattern.test(url.pathname)), `${call.init.method} ${url.pathname}`).toBe(true);
      if (url.pathname.endsWith('/action')) {
        expect(actions.has(JSON.parse(String(call.init.body)).action)).toBe(true);
        // Without `execution` every action request also passes today's strict Magnus schema.
        expect(ardentServiceActionRequestSchema.safeParse(JSON.parse(String(call.init.body))).success, String(call.init.body)).toBe(true);
      }
    }
    for (const action of STUDIO_ACTIONS) expect(actions.has(action), action).toBe(true);
  });
});

describe('acting for a person in Magnus (token exchange)', () => {
  const CLIENT_SECRET = 'fixture-magnus-client-secret';
  const REF = 'node1~lead';
  const revision = 'a'.repeat(64);
  const okAnswer = () => Response.json({ success: true, data: { kind: 'soul', name: 'SOUL.md', text: 'Soul', revision } });
  /** Oathweave's token endpoint and Magnus behind one recorded fetch. */
  function world(options: { oathweave?: (call: Call, exchange: number) => Response | Promise<Response>; magnus?: (call: Call) => Response | Promise<Response>; now?: () => number; expiresIn?: number } = {}) {
    const exchanges: Call[] = [];
    const magnusCalls: Call[] = [];
    const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const call = { url: String(input), init };
      if (call.url === TOKEN_URL) {
        exchanges.push(call);
        if (options.oathweave) return options.oathweave(call, exchanges.length);
        const subject = new URLSearchParams(String(init.body)).get('subject_token')!.replace('fixture-person-token-of-', '').replace(/-request-\d+$/, '');
        return Response.json({ access_token: delegatedToken(subject, exchanges.length), issued_token_type: ACCESS_TOKEN_TYPE, token_type: 'Bearer', expires_in: options.expiresIn ?? 120 });
      }
      magnusCalls.push(call);
      return options.magnus ? options.magnus(call) : okAnswer();
    }) as typeof fetch;
    let invalidated = 0;
    const tokens = { token: async () => 'fixture-service-token', invalidate: () => { invalidated++; } };
    const delegation = new PersonTokenExchange({ tokenUrl: TOKEN_URL, clientId: 'ardentstudio-magnus', clientSecret: CLIENT_SECRET, fetch: fetcher, ...(options.now ? { now: options.now } : {}) });
    const client = new MagnusClient({ baseUrl: 'https://magnus.example.com', tokens, delegation, fetch: fetcher });
    return { client, delegation, exchanges, magnusCalls, invalidations: () => invalidated };
  }
  const bearer = (call: Call) => headers(call).get('authorization');
  const refusal = (error: string, description?: string, status = 400) => () => Response.json({ error, ...(description ? { error_description: description } : {}) }, { status });

  it('exchanges the person\'s own token as Studio\'s Magnus client and presents the result, with no acting-subject header', async () => {
    const { client, exchanges, magnusCalls } = world();
    const person = personToken('subject-operator');
    await client.saveIdentity(REF, 'soul', { text: 'Soul', revision }, { person });
    expect(exchanges).toHaveLength(1);
    expect(exchanges[0]!.init).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(headers(exchanges[0]!).get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(Object.fromEntries(new URLSearchParams(String(exchanges[0]!.init.body)))).toEqual({
      grant_type: TOKEN_EXCHANGE_GRANT, client_id: 'ardentstudio-magnus', client_secret: CLIENT_SECRET,
      subject_token: 'fixture-person-token-of-subject-operator', subject_token_type: ACCESS_TOKEN_TYPE, requested_token_type: ACCESS_TOKEN_TYPE,
      audience: 'magnus', scope: 'magnus:view magnus:operate magnus:admin',
    });
    expect(magnusCalls).toHaveLength(1);
    expect(bearer(magnusCalls[0]!)).toBe(`Bearer ${delegatedToken('subject-operator', 1)}`);
    // Magnus gets neither a header naming the person, nor the person's Studio token, nor Studio's client secret.
    expect(headers(magnusCalls[0]!).has(ACTING_SUBJECT_HEADER)).toBe(false);
    expect([...headers(magnusCalls[0]!).entries()].filter(([name]) => name !== 'authorization').flat().join(' ')).not.toContain('subject-operator');
    const sent = JSON.stringify([...headers(magnusCalls[0]!).entries()]) + String(magnusCalls[0]!.init.body);
    expect(sent).not.toContain('fixture-person-token-of-subject-operator');
    expect(sent).not.toContain(CLIENT_SECRET);
  });

  it('uses the delegated token for every action and the configuration read, and the service token for other reads', async () => {
    const { client, exchanges, magnusCalls } = world({ magnus: call => call.url.endsWith('/config') ? Response.json({ success: true, data: { text: 'execution: {}', revision } })
      : call.init.method === 'GET' ? Response.json({ success: true, data: { version: '3.9.0', profile: 'lead', backend: 'llamacpp', tasks: 0, kind: 'soul', name: 'SOUL.md', text: 'Soul', revision } })
      : Response.json({ success: true, data: { task_id: TASK, state: 'queued' } }) });
    const person = personToken();
    await client.status(REF, { person });
    await client.identity(REF, 'soul', { person });
    expect(exchanges).toHaveLength(0);
    expect(magnusCalls.map(bearer)).toEqual(['Bearer fixture-service-token', 'Bearer fixture-service-token']);
    await client.config(REF, { person });
    await client.submitTask(REF, { prompt: 'Draft', idempotency_key: TASK }, { person });
    await client.cancelTask(REF, TASK, { person });
    expect(magnusCalls.slice(2).map(bearer)).toEqual(Array(3).fill(`Bearer ${delegatedToken('subject-operator', 1)}`));
    // Studio's own work (no person) keeps the service token and its own reach.
    await client.submitTask(REF, { prompt: 'Draft', idempotency_key: TASK });
    await client.config(REF);
    expect(magnusCalls.slice(5).map(bearer)).toEqual(['Bearer fixture-service-token', 'Bearer fixture-service-token']);
    expect(exchanges).toHaveLength(1);
    for (const call of magnusCalls) expect(headers(call).has(ACTING_SUBJECT_HEADER)).toBe(false);
    expect(actsForPerson('POST', '/api/v1/ardent/agents')).toBe(true);
    expect(actsForPerson('GET', '/api/v1/ardent/installations/node1/profiles/lead/config')).toBe(true);
    for (const path of ['/api/v1/ardent/profiles', '/api/v1/ardent/installations/node1/profiles/lead/config/schema', '/api/v1/ardent/installations/node1/profiles/config',
      '/api/v1/ardent/installations/node1/profiles/lead/tasks']) expect(actsForPerson('GET', path), path).toBe(false);
  });

  it('exchanges once per request and never reuses a token across requests or people', async () => {
    const { client, exchanges, magnusCalls } = world();
    // One request: several calls, also concurrent ones, share one exchange.
    const first = personToken('subject-operator', 'fixture-person-token-of-subject-operator-request-1');
    await Promise.all([client.saveIdentity(REF, 'soul', { text: 'Soul', revision }, { person: first }), client.saveIdentity(REF, 'identity', { text: 'Soul', revision }, { person: first })]);
    await client.saveIdentity(REF, 'soul', { text: 'Soul', revision }, { person: first });
    expect(exchanges).toHaveLength(1);
    // The same person's next request, even with the very same token text, exchanges again.
    const second = personToken('subject-operator', 'fixture-person-token-of-subject-operator-request-1');
    await client.saveIdentity(REF, 'soul', { text: 'Soul', revision }, { person: second });
    expect(exchanges).toHaveLength(2);
    // Two people at once: each call carries its own person's token, never the other's.
    const [alice, bob] = [personToken('subject-alice'), personToken('subject-bob')];
    await Promise.all([...Array(4).keys()].map(index => client.saveIdentity(REF, 'soul', { text: 'Soul', revision }, { person: index % 2 ? bob : alice })));
    expect(exchanges).toHaveLength(4);
    const subjects = exchanges.slice(2).map(call => new URLSearchParams(String(call.init.body)).get('subject_token'));
    expect(subjects.sort()).toEqual(['fixture-person-token-of-subject-alice', 'fixture-person-token-of-subject-bob']);
    const lastFour = magnusCalls.slice(-4).map(bearer);
    expect(lastFour.filter(value => /~subject-alice~/.test(value ?? ''))).toHaveLength(2);
    expect(lastFour.filter(value => /~subject-bob~/.test(value ?? ''))).toHaveLength(2);
    expect(lastFour.some(value => /subject-operator/.test(value ?? ''))).toBe(false);
  });

  it('never keeps a delegated token beyond its short life', async () => {
    let now = 1_000_000;
    const { client, exchanges, magnusCalls } = world({ now: () => now, expiresIn: 60 });
    const person = personToken();
    const save = () => client.saveIdentity(REF, 'soul', { text: 'Soul', revision }, { person });
    await save();
    now += 60_000 - DELEGATION_EXPIRY_MARGIN_MS - 1;
    await save();
    expect(exchanges).toHaveLength(1);
    // Inside the margin before its end it is no longer handed out, even within the same request.
    now += 1;
    await save();
    expect(exchanges).toHaveLength(2);
    expect(magnusCalls.map(bearer)).toEqual([1, 1, 2].map(serial => `Bearer ${delegatedToken('subject-operator', serial)}`));
    // A lifetime Oathweave would never issue is cut to fifteen minutes.
    const long = world({ now: () => now, expiresIn: 86_400 });
    const other = personToken();
    await long.client.saveIdentity(REF, 'soul', { text: 'Soul', revision }, { person: other });
    now += 15 * 60_000 - DELEGATION_EXPIRY_MARGIN_MS;
    await long.client.saveIdentity(REF, 'soul', { text: 'Soul', revision }, { person: other });
    expect(long.exchanges).toHaveLength(2);
  });

  it('fails closed with a clear error when Oathweave has no exchange policy yet, and never falls back to the service token', async () => {
    for (const error of ['unauthorized_client', 'invalid_target', 'unsupported_grant_type']) {
      const { client, exchanges, magnusCalls } = world({ oathweave: refusal(error, 'Client is not authorized for token exchange') });
      const person = personToken();
      const failure = await client.createAgent({ nodeId: 'node1', profile: 'mapper', soul_md: 'Soul', identity_md: 'Identity', model: { emberpath_alias: 'fixture' }, hivemem: true }, { person })
        .then(() => undefined, (caught: unknown) => caught);
      expect(failure, error).toBeInstanceOf(DelegationError);
      expect(failure, error).not.toBeInstanceOf(MagnusError);
      expect(failure).toMatchObject({ code: 'TOKEN_EXCHANGE_NOT_CONFIGURED', status: 409 });
      expect((failure as Error).message).toMatch(/restart Oathweave/);
      expect((failure as Error).message).toMatch(/registered by hand also needs the token-exchange grant/);
      expect((failure as Error).message).toMatch(/IAM_TOKEN_EXCHANGE_POLICIES/);
      expect((failure as Error).message).toContain('ardentstudio-magnus');
      // Magnus was never called: not with the service token, and not with a header.
      expect(magnusCalls).toHaveLength(0);
      // A refusal is not remembered: the next call asks Oathweave again.
      await expect(client.saveIdentity(REF, 'soul', { text: 'Soul', revision }, { person })).rejects.toBeInstanceOf(DelegationError);
      expect(exchanges).toHaveLength(2);
      expect(magnusCalls).toHaveLength(0);
    }
  });

  it('explains the other refusals, and never puts a token or the client secret in an error', async () => {
    const person = personToken();
    const cases: Array<[Parameters<typeof world>[0], string, number, RegExp]> = [
      [{ oathweave: refusal('invalid_scope', 'None of the requested permissions can be delegated') }, 'MAGNUS_ACCESS_REQUIRED', 403, /holds no Magnus permission/],
      [{ oathweave: refusal('invalid_request', 'subject_token was not issued to this client') }, 'TOKEN_EXCHANGE_REFUSED', 409, /subject_token was not issued to this client.*subjectAudiences/],
      [{ oathweave: refusal('invalid_request', 'subject_token is invalid, expired or revoked') }, 'TOKEN_EXCHANGE_REFUSED', 409, /Sign in again/],
      [{ oathweave: refusal('invalid_client', undefined, 401) }, 'TOKEN_EXCHANGE_UNAVAILABLE', 503, /refused Studio's own Magnus client/],
      [{ oathweave: () => new Response(`upstream said ${CLIENT_SECRET} fixture-person-token-of-subject-operator`, { status: 502 }) }, 'TOKEN_EXCHANGE_UNAVAILABLE', 503, /HTTP 502/],
      [{ oathweave: () => { throw new TypeError('fetch failed'); } }, 'TOKEN_EXCHANGE_UNAVAILABLE', 503, /could not be reached/],
      [{ oathweave: () => Response.json({ access_token: 'fixture-delegated', token_type: 'Bearer', expires_in: 120 }) }, 'TOKEN_EXCHANGE_UNAVAILABLE', 503, /cannot use/],
      [{ oathweave: () => Response.json({ access_token: 'x'.repeat(70 * 1024), issued_token_type: ACCESS_TOKEN_TYPE, token_type: 'Bearer', expires_in: 120 }) }, 'TOKEN_EXCHANGE_UNAVAILABLE', 503, /cannot use|HTTP 200/],
    ];
    for (const [options, code, status, message] of cases) {
      const { client, magnusCalls } = world(options);
      const failure = await client.saveConfig(REF, { text: 'execution: {}', revision }, { person }).then(() => undefined, (caught: unknown) => caught) as DelegationError;
      expect(failure, code).toBeInstanceOf(DelegationError);
      expect(failure).toMatchObject({ code, status });
      expect(failure.message).toMatch(message);
      expect(magnusCalls, code).toHaveLength(0);
      const shown = `${failure.message} ${JSON.stringify(failure)} ${inspect(failure, { depth: 6 })}`;
      expect(shown).not.toContain(CLIENT_SECRET);
      expect(shown).not.toContain('fixture-person-token-of-subject-operator');
    }
  });

  it('exchanges again once when Magnus answers 401 for a delegated token, and leaves the service token alone', async () => {
    let answers = 0;
    const { client, exchanges, magnusCalls, invalidations } = world({ magnus: () => ++answers === 1 ? Response.json({ success: false, error: { code: 'UNAUTHORIZED', message: 'expired' } }, { status: 401 }) : okAnswer() });
    await client.saveIdentity(REF, 'soul', { text: 'Soul', revision }, { person: personToken() });
    expect(exchanges).toHaveLength(2);
    expect(magnusCalls.map(bearer)).toEqual([1, 2].map(serial => `Bearer ${delegatedToken('subject-operator', serial)}`));
    expect(invalidations()).toBe(0);
    // A second 401 is the answer: no loop.
    const stubborn = world({ magnus: () => Response.json({ success: false, error: { code: 'UNAUTHORIZED', message: 'expired' } }, { status: 401 }) });
    await expect(stubborn.client.saveIdentity(REF, 'soul', { text: 'Soul', revision }, { person: personToken() })).rejects.toMatchObject({ status: 401 });
    expect(stubborn.magnusCalls).toHaveLength(2);
    expect(stubborn.exchanges).toHaveLength(2);
  });

  it('cannot act for a person without an exchange or without the person\'s token', async () => {
    const { calls, fetcher } = recorder(okAnswer);
    const bare = new MagnusClient({ baseUrl: 'https://magnus.example.com', tokens: fixedTokens, fetch: fetcher });
    await expect(bare.saveIdentity(REF, 'soul', { text: 'Soul', revision }, { person: personToken() })).rejects.toMatchObject({ name: 'DelegationError', code: 'TOKEN_EXCHANGE_UNAVAILABLE' });
    const { client, exchanges, magnusCalls } = world();
    await expect(client.submitPreview(REF, { prompt: 'Hello' }, {})).rejects.toMatchObject({ code: 'PERSON_TOKEN_REQUIRED' });
    await expect(client.addDevelopmentNote(REF, { kind: 'note', title: 'T', body: 'B' }, {})).rejects.toMatchObject({ code: 'PERSON_TOKEN_REQUIRED' });
    await expect(client.resumeAgentOperation('op-1', {})).rejects.toMatchObject({ code: 'PERSON_TOKEN_REQUIRED' });
    expect([calls.length, exchanges.length, magnusCalls.length]).toEqual([0, 0, 0]);
  });

  it('keeps the person\'s token out of anything that prints or serializes it, and refuses a plain HTTP token endpoint', () => {
    const person = personToken('subject-operator', 'fixture-person-token-never-shown');
    expect(person.reveal()).toBe('fixture-person-token-never-shown');
    for (const shown of [JSON.stringify(person), JSON.stringify({ context: { person } }), String(person), `${person}`, inspect(person, { depth: 6, showHidden: true }), inspect({ person }), Object.keys(person).join(',')])
      expect(shown).not.toContain('never-shown');
    expect(JSON.parse(JSON.stringify(person))).toEqual({ subject: 'subject-operator' });
    for (const tokenUrl of ['http://identity.example.com/api/v1/oauth/token', 'http://127.0.0.1:4200/api/v1/oauth/token', 'https://user:secret@identity.example.com/token'])
      expect(() => new PersonTokenExchange({ tokenUrl, clientId: 'c', clientSecret: CLIENT_SECRET })).toThrow(/https/);
    expect(() => new PersonTokenExchange({ tokenUrl: 'http://127.0.0.1:4200/api/v1/oauth/token', clientId: 'c', clientSecret: CLIENT_SECRET, allowInsecureLoopback: true })).not.toThrow();
  });
});

describe('HiveMem client', () => {
  it('creates the workspace and syncs a source with preview before apply', async () => {
    const { calls, fetcher } = recorder(call => call.url.endsWith('/v1/workspaces')
      ? Response.json({ workspace_id: 'ardentstudio-prj', owner_agent_id: 'ardentstudio' }, { status: 201 })
      : Response.json({ mode: JSON.parse(String(call.init.body)).mode, workspace_id: 'w', project_id: 'p', source_id: 's', revision: 'r', created: 1, superseded: 0, retired: 0, unchanged: 0 }));
    const client = new HiveMemClient({ baseUrl: 'https://hivemem.example.com/', tokens: fixedTokens, fetch: fetcher });
    await client.ensureWorkspace({ workspace_id: 'ardentstudio-prj', title: 'Project' });
    expect(JSON.parse(String(calls[0]!.init.body))).toMatchObject({ workspace_id: 'ardentstudio-prj', title: 'Project' });
    const result = await client.syncKnowledgeSourceChecked({ workspace_id: 'w', project_id: 'p', source_id: 's', source_uri: 'ardentstudio://x', revision: 'r', observed_at: '2026-11-08T00:00:00.000Z', chunks: [] });
    expect([result.preview.mode, result.applied.mode]).toEqual(['preview', 'apply']);
    expect(calls.slice(1).map(call => [call.url, JSON.parse(String(call.init.body)).mode])).toEqual([
      ['https://hivemem.example.com/v1/knowledge/sources/sync', 'preview'], ['https://hivemem.example.com/v1/knowledge/sources/sync', 'apply'],
    ]);
  });

  it('reports HiveMem errors by their detail', async () => {
    const { fetcher } = recorder(() => Response.json({ detail: 'content_hash does not match source chunk content' }, { status: 400 }));
    const client = new HiveMemClient({ baseUrl: 'https://hivemem.example.com', tokens: fixedTokens, fetch: fetcher });
    await expect(client.syncKnowledgeSource({ mode: 'preview', workspace_id: 'w', project_id: 'p', source_id: 's', source_uri: 'u', revision: 'r', observed_at: 'x', chunks: [] }))
      .rejects.toEqual(new HiveMemError('content_hash does not match source chunk content', 400));
  });

  it('refreshes the service token once after a 401 and retries the request', async () => {
    let issued = 0;
    let invalidated = 0;
    const tokens = { token: async () => `fixture-token-${++issued}`, invalidate: () => { invalidated++; } };
    const workspace = { workspace_id: 'ardentstudio-prj', owner_agent_id: 'ardentstudio' };
    const sent: (string | null)[] = [];
    const { calls, fetcher } = recorder((call, index) => {
      sent.push(headers(call).get('authorization'));
      return index === 0 ? Response.json({ detail: 'token expired' }, { status: 401 }) : Response.json(workspace);
    });
    const client = new HiveMemClient({ baseUrl: 'https://hivemem.example.com', tokens, fetch: fetcher });
    await expect(client.ensureWorkspace({ workspace_id: 'ardentstudio-prj', title: 'Project' })).resolves.toMatchObject(workspace);
    expect(invalidated).toBe(1);
    expect(sent).toEqual(['Bearer fixture-token-1', 'Bearer fixture-token-2']);
    expect(calls.every(call => call.init.redirect === 'error')).toBe(true);
  });

  it('gives up after a second 401', async () => {
    let invalidated = 0;
    const tokens = { token: async () => 'fixture-service-token', invalidate: () => { invalidated++; } };
    const { calls, fetcher } = recorder(() => Response.json({ detail: 'not authorized' }, { status: 401 }));
    const client = new HiveMemClient({ baseUrl: 'https://hivemem.example.com', tokens, fetch: fetcher });
    await expect(client.ensureWorkspace({ workspace_id: 'w', title: 'Project' })).rejects.toEqual(new HiveMemError('not authorized', 401));
    expect([calls.length, invalidated]).toEqual([2, 1]);
  });

  it('propagates the request ID and trace context of the current request', async () => {
    const { calls, fetcher } = recorder(() => Response.json({ workspace_id: 'w', owner_agent_id: 'ardentstudio' }));
    const client = new HiveMemClient({ baseUrl: 'https://hivemem.example.com', tokens: fixedTokens, fetch: fetcher });
    const traceparent = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
    const context = createRequestContext({ 'x-request-id': 'req-hivemem-1', traceparent });
    await runWithRequestContext(context, () => client.ensureWorkspace({ workspace_id: 'w', title: 'Project' }));
    const sent = headers(calls[0]!);
    expect(sent.get('x-request-id')).toBe('req-hivemem-1');
    expect(sent.get('traceparent')).toMatch(/^00-0af7651916cd43dd8448eb211c80319c-[0-9a-f]{16}-01$/);
    expect(sent.get('traceparent')).not.toBe(traceparent);
    await client.ensureWorkspace({ workspace_id: 'w', title: 'Project' });
    expect(headers(calls[1]!).has('x-request-id')).toBe(false);
    expect(headers(calls[1]!).has('traceparent')).toBe(false);
  });

  it('reports a non-JSON error by its status and probes health without a token', async () => {
    const { calls, fetcher } = recorder(call => call.url.endsWith('/v1/health') ? Response.json({ status: 'ok' }) : new Response('<html>Bad gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } }));
    const client = new HiveMemClient({ baseUrl: 'https://hivemem.example.com', tokens: fixedTokens, fetch: fetcher });
    await expect(client.ensureWorkspace({ workspace_id: 'w', title: 'Project' })).rejects.toEqual(new HiveMemError('HiveMem answered HTTP 502', 502));
    expect(calls).toHaveLength(1);
    await expect(client.health()).resolves.toEqual({ status: 'ok' });
    expect(headers(calls[1]!).has('authorization')).toBe(false);
  });
});

describe('ChatterMost client', () => {
  it('posts a labelled announcement and never reveals the webhook URL', async () => {
    const url = 'https://chat.example.com/api/v4/webhooks/incoming/hook/fixture-secret';
    const { calls, fetcher } = recorder((_call, index) => index === 0 ? Response.json({ id: 'post' }) : new Response('', { status: 404 }));
    const client = new ChatterMostClient(url, fetcher);
    await client.announce({ text: 'Decision pinned: map scale 1:50', link: 'https://console.example.com/studio/p/prj' });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ text: 'Decision pinned: map scale 1:50\nhttps://console.example.com/studio/p/prj', username: 'Ardent Project Studio' });
    const error = await client.announce({ text: "again" }).then(() => new Error("unexpected success"), (caught: unknown) => caught as Error);
    expect(error.message).toBe('ChatterMost webhook answered HTTP 404');
    expect(error.message).not.toContain('fixture-secret');
  });
});

describe('Magnus event streams', () => {
  const magnusStream = (body: BodyInit | ReadableStream<Uint8Array>, init: ResponseInit = {}) => {
    const { calls, fetcher } = recorder(() => new Response(body, { headers: { 'content-type': 'text/event-stream' }, ...init }));
    return { calls, client: new MagnusClient({ baseUrl: 'https://magnus.example.com', tokens: fixedTokens, fetch: fetcher }) };
  };
  const drain = async (events: AsyncIterable<unknown>) => { const seen = []; for await (const event of events) seen.push(event); return seen; };

  it('handle multi-line data, comments, ids and CRLF, and drop data-less and unterminated events', async () => {
    const { client } = magnusStream(': hello\r\nevent: a\r\ndata: one\r\ndata: two\r\nid: 7\r\n\r\nid: 8\n\nevent: empty\n\ndata: plain\n\nevent: cut\ndata: x');
    expect(await drain(client.streamTask('node1~lead', TASK))).toEqual([{ event: 'a', data: 'one\ntwo', id: '7' }, { event: 'message', data: 'plain' }]);
  });

  it('keep an event whole when a chunk ends between CR and LF', async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of ['event: operation\r', '\ndata: one\r', '\n\r', '\nevent: done\rdata: two\r\r']) controller.enqueue(encoder.encode(part));
        controller.close();
      },
    });
    const { client } = magnusStream(body);
    expect(await drain(client.streamAgentOperation('op-1'))).toEqual([{ event: 'operation', data: 'one' }, { event: 'done', data: 'two' }]);
  });

  it('accept an event of 4 MiB and refuse a larger one', async () => {
    const at = (size: number) => magnusStream(`data: ${'x'.repeat(size - 'data: '.length - 1)}\n\n`).client;
    expect(await drain(at(MAX_SSE_EVENT_BYTES).streamTask('node1~lead', TASK))).toHaveLength(1);
    await expect(drain(at(MAX_SSE_EVENT_BYTES + 1).streamTask('node1~lead', TASK))).rejects.toThrow(/larger than the limit/);
  });

  it('stop reading and cancel the body when the caller aborts', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode('event: task.delta\ndata: {}\n\n')); },
      cancel() { cancelled = true; },
    });
    const { client } = magnusStream(body);
    const abort = new AbortController();
    const iterator = client.streamTask('node1~lead', TASK, { signal: abort.signal })[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toEqual({ event: 'task.delta', data: '{}' });
    const pending = iterator.next();
    abort.abort(new Error('stopped'));
    await expect(pending).rejects.toThrow('stopped');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(cancelled).toBe(true);
  });

  it('keep Magnus errors for a refused stream', async () => {
    const { client } = magnusStream(JSON.stringify({ success: false, error: { code: 'NOT_FOUND', message: 'No such task' } }), { status: 404, headers: { 'content-type': 'application/json' } });
    const error = await drain(client.streamTask('node1~lead', TASK)).then(() => new Error('unexpected success'), (caught: unknown) => caught as Error);
    expect(error).toBeInstanceOf(MagnusError);
    expect(error).toMatchObject({ status: 404 });
  });
});
