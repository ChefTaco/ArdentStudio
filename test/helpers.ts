import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportJWK, generateKeyPair, SignJWT, createLocalJWKSet, type JWK, type JWTVerifyGetKey } from 'jose';
import { AgentDirectory } from '../src/agents/directory.js';
import { OperationRelay } from '../src/agents/operations.js';
import type { IdentityLink } from '../src/auth/links.js';
import { createAuthenticator, createOathweaveVerifier } from '../src/auth/authenticator.js';
import { BlobStore } from '../src/blobs/store.js';
import type { KnowledgeSyncRequest, KnowledgeSyncResponse } from '../src/clients/hivemem.js';
import { MagnusClient } from '../src/clients/magnus.js';
import { ACCESS_TOKEN_TYPE, PersonTokenExchange, TOKEN_EXCHANGE_GRANT } from '../src/clients/token-exchange.js';
import { Conductor, type ConductorOptions } from '../src/conductor/conductor.js';
import { LiveText } from '../src/conductor/live.js';
import type { DocxConverter } from '../src/review/docx.js';
import { attachReview } from '../src/review/index.js';
import type { ArtifactImporter } from '../src/review/importer.js';
import { openDatabase } from '../src/db/database.js';
import type { Clock } from '../src/db/json.js';
import { Store } from '../src/db/store.js';
import { EventBus } from '../src/events/bus.js';
import { KnowledgeSync } from '../src/knowledge/sync.js';
import { silentLogger, type Logger } from '../src/logger.js';
import { createApp } from '../src/server/app.js';
import { ARDENT_STUDIO_API_PREFIX, ARDENT_STUDIO_PERMISSIONS, IDEMPOTENCY_HEADER } from '../src/shared/browser.js';
import { TeamProposer } from '../src/team/proposals.js';
import { loadSeedTemplates } from '../src/templates/seeds.js';
import { delegatedToken, fakeProfile, FakeMagnusServer } from './fake-magnus.js';

export const ISSUER = 'https://identity.example.com';
export const JWKS_URL = 'https://identity.example.com/jwks';
export const USERINFO_URL = 'https://identity.example.com/userinfo';
export const ALL = [...ARDENT_STUDIO_PERMISSIONS];

export interface Keys {
  privateKey: CryptoKey;
  jwks: JWTVerifyGetKey;
  /** The public key as the identity provider publishes it in its key set. */
  publicJwk: JWK;
}

export async function makeKeys(): Promise<Keys> {
  const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
  const jwk = { ...await exportJWK(publicKey), kid: 'fixture-key', alg: 'RS256' };
  return { privateKey, jwks: createLocalJWKSet({ keys: [jwk] }), publicJwk: jwk };
}

export async function signToken(keys: Keys, claims: { sub?: string; permissions?: string[]; roles?: string[]; aud?: string; actorType?: string; lifetime?: number; iss?: string; sessionId?: string | null } = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = {
    actorType: claims.actorType ?? 'USER',
    clientId: 'hivexui-ardentstudio',
    permissions: claims.permissions ?? ALL,
    roles: claims.roles ?? [],
  };
  if (claims.sessionId !== null) payload.sessionId = claims.sessionId ?? 'fixture-session';
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'RS256', kid: 'fixture-key' })
    .setIssuer(claims.iss ?? ISSUER)
    .setAudience(claims.aud ?? 'ardentstudio')
    .setSubject(claims.sub ?? 'subject-operator')
    .setJti(crypto.randomUUID())
    .setIssuedAt(now)
    .setExpirationTime(now + (claims.lifetime ?? 600))
    .sign(keys.privateKey);
}

/** A client-credentials (service) token: its subject is its client ID and it has no session. */
export async function signServiceToken(keys: Keys, claims: { clientId?: string; permissions?: string[]; aud?: string } = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const clientId = claims.clientId ?? 'cindertrace-collector';
  return new SignJWT({ actorType: 'SERVICE_ACCOUNT', clientId, token_type: 'access', permissions: claims.permissions ?? ['ardentstudio:audit:read'], roles: [] })
    .setProtectedHeader({ alg: 'RS256', kid: 'fixture-key' })
    .setIssuer(ISSUER)
    .setAudience(claims.aud ?? 'ardentstudio')
    .setSubject(clientId)
    .setJti(crypto.randomUUID())
    .setIssuedAt(now)
    .setExpirationTime(now + 600)
    .sign(keys.privateKey);
}

/** A userinfo endpoint that answers for any subject unless it is revoked. */
export function userinfoFetch(revoked: Set<string> = new Set()): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    const token = auth.slice(7);
    const sub = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as { sub: string };
    if (String(input) !== USERINFO_URL || revoked.has(sub.sub)) return new Response('{}', { status: 401 });
    return Response.json({ sub: sub.sub, name: `Name of ${sub.sub}` });
  }) as typeof fetch;
}

export const TOKEN_URL = 'https://identity.example.com/api/v1/oauth/token';
export const MAGNUS_CLIENT_ID = 'ardentstudio-magnus';
export const MAGNUS_CLIENT_SECRET = 'fixture-magnus-client-secret';

/**
 * Oathweave's token endpoint for the token-exchange grant only (RFC 8693), as Studio's Magnus client calls it:
 * a person's Studio token in, a token for the audience magnus out. `refuse` answers every exchange with that
 * OAuth error instead, as Oathweave does without a policy (unauthorized_client) or for a person without a
 * Magnus permission (invalid_scope).
 */
export class FakeOathweave {
  /** One entry per exchange: who it was for, and the form without the client secret and the person's token. */
  exchanges: Array<{ subject: string; form: Record<string, string>; subjectToken: string }> = [];
  refuse: { status?: number; error: string; error_description?: string } | undefined;
  /** Lifetime of the tokens it issues, in seconds. */
  expiresIn = 120;
  /** Answer the next exchange with a network failure. */
  unreachable = false;

  readonly fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    if (String(input) !== TOKEN_URL || init.method !== 'POST' || init.redirect !== 'error') return new Response('{}', { status: 404 });
    if (this.unreachable) throw new TypeError('fetch failed');
    const form = Object.fromEntries(new URLSearchParams(String(init.body)));
    if (form.grant_type !== TOKEN_EXCHANGE_GRANT) return Response.json({ error: 'unsupported_grant_type' }, { status: 400 });
    if (form.client_id !== MAGNUS_CLIENT_ID || form.client_secret !== MAGNUS_CLIENT_SECRET) return Response.json({ error: 'invalid_client' }, { status: 401 });
    const { client_secret: _secret, subject_token: subjectToken = '', ...rest } = form;
    let claims: { sub?: string; aud?: string };
    try { claims = JSON.parse(Buffer.from(subjectToken.split('.')[1] ?? '', 'base64url').toString()) as { sub?: string; aud?: string }; }
    catch { return Response.json({ error: 'invalid_request', error_description: 'subject_token is invalid, expired or revoked' }, { status: 400 }); }
    this.exchanges.push({ subject: claims.sub ?? '', form: rest, subjectToken });
    if (this.refuse) return Response.json({ error: this.refuse.error, ...(this.refuse.error_description ? { error_description: this.refuse.error_description } : {}) }, { status: this.refuse.status ?? 400 });
    if (form.subject_token_type !== ACCESS_TOKEN_TYPE || form.audience !== 'magnus' || claims.aud !== 'ardentstudio' || !claims.sub)
      return Response.json({ error: 'invalid_request', error_description: 'subject_token was not issued to this client' }, { status: 400 });
    return Response.json({ access_token: delegatedToken(claims.sub, this.exchanges.length), issued_token_type: ACCESS_TOKEN_TYPE, token_type: 'Bearer', expires_in: this.expiresIn, scope: form.scope ?? '' });
  }) as typeof fetch;
}

export const LINKS: IdentityLink[] = [
  { issuer: ISSUER, subject: 'subject-operator', localUserId: 'operator' },
  { issuer: ISSUER, subject: 'subject-viewer', localUserId: 'viewer', permissions: ['ardentstudio:projects:read', 'ardentstudio:templates:read'] },
  { issuer: ISSUER, subject: 'subject-member', localUserId: 'member', displayName: 'Member Person' },
];
/** Every Studio permission except ardentstudio:agents:admin: a linked person who is not a Studio admin. */
export const NOT_ADMIN = ALL.filter(permission => permission !== 'ardentstudio:agents:admin');

export const profile = fakeProfile;
export { FakeMagnusServer };

export class FakeHiveMem {
  workspaces = new Map<string, unknown>();
  syncs: KnowledgeSyncRequest[] = [];
  failSync = 0;
  failWorkspace = false;
  healthy = true;

  health = async () => { if (!this.healthy) throw new Error('HiveMem down'); return { status: 'ok' }; };
  ensureWorkspace = async (input: { workspace_id: string }) => {
    if (this.failWorkspace) throw new Error('HiveMem unavailable');
    this.workspaces.set(input.workspace_id, input);
    return { workspace_id: input.workspace_id, owner_agent_id: 'ardentstudio' };
  };
  /** Held syncs wait for this before they answer (a slow HiveMem). */
  gate: Promise<void> | undefined;
  syncKnowledgeSourceChecked = async (body: Omit<KnowledgeSyncRequest, 'mode'>): Promise<{ preview: KnowledgeSyncResponse; applied: KnowledgeSyncResponse }> => {
    if (this.gate) await this.gate;
    if (this.failSync > 0) { this.failSync--; throw new Error('HiveMem answered HTTP 503'); }
    const result = (mode: 'preview' | 'apply'): KnowledgeSyncResponse => ({ mode, workspace_id: body.workspace_id, project_id: body.project_id, source_id: body.source_id,
      revision: body.revision, created: body.chunks.length, superseded: 0, retired: 0, unchanged: 0 });
    this.syncs.push({ ...body, mode: 'preview' }, { ...body, mode: 'apply' });
    return { preview: result('preview'), applied: result('apply') };
  };
}

/** A fake Emberpath client key (Magnus #164's pattern): New Agent and definition installs of an alias need one. */
export const EMBERPATH_KEY = 'fixture-emberpath-client-key-0001';

export class ManualClock implements Clock {
  constructor(public current = new Date('2026-11-08T12:00:00.000Z')) {}
  now(): Date { return new Date(this.current); }
  advance(ms: number): void { this.current = new Date(this.current.getTime() + ms); }
}

export interface TestContext {
  dir: string;
  store: Store;
  blobs: BlobStore;
  bus: EventBus;
  app: ReturnType<typeof createApp>;
  magnus: FakeMagnusServer;
  magnusClient: MagnusClient;
  /** The token exchange Studio runs to act for a person in Magnus. */
  oathweave: FakeOathweave;
  conductor: Conductor;
  importer: ArtifactImporter;
  operations: OperationRelay;
  live: LiveText;
  hivemem: FakeHiveMem;
  knowledge: KnowledgeSync;
  keys: Keys;
  revoked: Set<string>;
  token: (claims?: Parameters<typeof signToken>[1]) => Promise<string>;
  serviceToken: (claims?: Parameters<typeof signServiceToken>[1]) => Promise<string>;
  call: (method: string, path: string, options?: { token?: string | null; body?: unknown; raw?: BodyInit; headers?: Record<string, string>; key?: string | null }) => Promise<Response>;
  close: () => Promise<void>;
}

let keyCache: Promise<Keys> | undefined;

export async function createTestContext(options: { clock?: Clock; maxBlobBytes?: number; heartbeatMs?: number; streamRecheckMs?: number; seed?: boolean; conductor?: Partial<ConductorOptions>; docx?: DocxConverter; agentCacheMs?: number; logger?: Logger; people?: readonly IdentityLink[] } = {}): Promise<TestContext> {
  const dir = mkdtempSync(join(tmpdir(), 'ardent-studio-test-'));
  const clock = options.clock ?? { now: () => new Date() };
  const db = openDatabase(join(dir, 'studio.sqlite'));
  const bus = new EventBus();
  const store = new Store(db, clock, bus);
  const blobs = new BlobStore(db, dir, options.maxBlobBytes ?? 64 * 1024 * 1024, clock);
  if (options.seed !== false) loadSeedTemplates(store);
  const keys = await (keyCache ??= makeKeys());
  const revoked = new Set<string>();
  const authenticate = createAuthenticator(
    createOathweaveVerifier({ issuer: ISSUER, jwksUrl: JWKS_URL, userinfoUrl: USERINFO_URL }, { keys: keys.jwks, fetch: userinfoFetch(revoked) }), LINKS);
  const magnus = await new FakeMagnusServer().start();
  const oathweave = new FakeOathweave();
  const delegation = new PersonTokenExchange({ tokenUrl: TOKEN_URL, clientId: MAGNUS_CLIENT_ID, clientSecret: MAGNUS_CLIENT_SECRET, fetch: oathweave.fetch });
  const magnusClient = new MagnusClient({ baseUrl: magnus.url, tokens: { token: async () => 'fixture-service-token', invalidate: () => undefined }, delegation, timeoutMs: 5_000 });
  const hivemem = new FakeHiveMem();
  const knowledge = new KnowledgeSync(store, blobs, hivemem, silentLogger);
  const agents = new AgentDirectory(magnusClient, store, { cacheMs: options.agentCacheMs ?? 0 });
  const live = new LiveText(bus);
  const conductor = new Conductor({ store, blobs, magnus: magnusClient, agents, live, logger: silentLogger, presenceMs: 3_600_000, submitRetryMs: 20,
    follower: { pollMinMs: 20, pollMaxMs: 50, pollWindowMs: 300, reconnectMs: 10 }, ...options.conductor });
  const importer = attachReview({ store, blobs, magnus: magnusClient, conductor, logger: silentLogger, retryMs: 20, maxAttempts: 2 });
  importer.start();
  const operations = new OperationRelay(store, magnusClient, options.logger ?? silentLogger, { pollMs: 20, onFinished: () => agents.invalidate() });
  const proposer = new TeamProposer(store, agents, conductor);
  const app = createApp({ operations, proposer, store, blobs, bus, authenticate, agents, hivemem, knowledge, logger: options.logger ?? silentLogger, conductor, live, magnus: magnusClient, docx: options.docx, people: options.people ?? LINKS,
    ...(options.heartbeatMs ? { heartbeatMs: options.heartbeatMs } : {}), ...(options.streamRecheckMs ? { streamRecheckMs: options.streamRecheckMs } : {}) });
  let counter = 0;
  const token = (claims?: Parameters<typeof signToken>[1]) => signToken(keys, claims);
  const serviceToken = (claims?: Parameters<typeof signServiceToken>[1]) => signServiceToken(keys, claims);
  const defaultToken = await token();
  const call: TestContext['call'] = async (method, path, call = {}) => {
    const headers: Record<string, string> = { ...call.headers };
    const bearer = call.token === undefined ? defaultToken : call.token;
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    if (method !== 'GET' && call.key !== null) headers[IDEMPOTENCY_HEADER] = call.key ?? `fixture-key-${++counter}-${Date.now()}`;
    let body: BodyInit | undefined = call.raw;
    if (call.body !== undefined) { body = JSON.stringify(call.body); headers['content-type'] = 'application/json'; }
    return app.request(`${ARDENT_STUDIO_API_PREFIX}${path}`, { method, headers, ...(body !== undefined ? { body } : {}) });
  };
  return {
    dir, store, blobs, bus, app, magnus, magnusClient, oathweave, conductor, importer, operations, live, hivemem, knowledge, keys, revoked, token, serviceToken, call,
    close: async () => {
      await conductor.stop(); await importer.stop(); await operations.stop(); await magnus.close(); db.close(); rmSync(dir, { recursive: true, force: true });
      magnus.assertContract();
    },
  };
}

export async function json<T = any>(response: Response): Promise<T> {
  return await response.json() as T;
}

export async function createProject(ctx: TestContext, body: Record<string, unknown> = {}): Promise<{ id: string } & Record<string, any>> {
  const response = await ctx.call('POST', '/projects', { body: { name: 'Emberfall One-Shot', brief_md: 'A short adventure.', ...body } });
  if (response.status !== 201) throw new Error(`create project failed: ${response.status} ${await response.text()}`);
  const project = await json<{ id: string } & Record<string, any>>(response);
  // Workspace creation runs in the background; wait for its outcome so event counts are stable.
  for (let attempt = 0; attempt < 100 && ctx.store.projects.get(project.id)?.hivemem.state === 'pending'; attempt++) await new Promise(resolve => setTimeout(resolve, 5));
  return project;
}

/** Poll until the check passes (or throws its last failure). */
export async function waitFor<T>(check: () => T | undefined | null | false | Promise<T | undefined | null | false>, timeoutMs = 3000): Promise<T> {
  const until = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) { last = error; }
    if (Date.now() > until) throw last instanceof Error ? last : new Error('waitFor timed out');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

export function teamRole(key: string, name: string, agentRef: string | null, extra: Record<string, unknown> = {}) {
  return { key, name, coordinator: false, responsibilities_md: `${name} responsibilities.`, instructions_md: `${name} project instructions.`, contributions: [], deliverables: [],
    agent_template_ref: null, skills: [], stage: null, agent_ref: agentRef, knowledge: [], ...extra };
}

/** A published three-role team: lead (coordinator, node1~lead) delegates to writer (node1~scout) and mapper (node2~mapper); writer hands off to mapper. */
export async function publishTeam(ctx: TestContext, projectId: string, body?: { roles: unknown[]; relationships: unknown[] }): Promise<void> {
  const team = body ?? {
    roles: [teamRole('lead', 'Story Lead', 'node1~lead', { coordinator: true }), teamRole('writer', 'Worldbuilder', 'node1~scout'), teamRole('mapper', 'Cartographer', 'node2~mapper')],
    relationships: [
      { from: 'writer', to: 'lead', type: 'reports_to' }, { from: 'mapper', to: 'lead', type: 'reports_to' },
      { from: 'lead', to: 'writer', type: 'delegates_to' }, { from: 'lead', to: 'mapper', type: 'delegates_to' },
      { from: 'writer', to: 'mapper', type: 'hands_off_to', stage: 'create' },
    ],
  };
  const current = ctx.store.team.pointers(projectId).current;
  const saved = await ctx.call('PUT', `/projects/${projectId}/team/draft`, { body: { base_revision: current, body: { ...team, stages: [] } } });
  if (saved.status !== 200) throw new Error(`team draft failed: ${saved.status} ${await saved.text()}`);
  const draft = (await json(saved)).draft.revision as number;
  const published = await ctx.call('POST', `/projects/${projectId}/team/publish`, { body: { draft_revision: draft } });
  if (published.status !== 200) throw new Error(`team publish failed: ${published.status} ${await published.text()}`);
}
