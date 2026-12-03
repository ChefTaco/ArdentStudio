// Every route is registered from its entry in the browser contract, so the permissions,
// idempotency rule, query and body schemas the contract publishes are the ones enforced.
import { createHash } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { AccessDenied, type Authenticator, type Principal } from '../auth/authenticator.js';
import { PersonToken } from '../auth/person-token.js';
import type { ProjectAccess } from '../auth/project-access.js';
import type { Store } from '../db/store.js';
import {
  agentRefSchema, agentRoleOf, ARDENT_STUDIO_API_PREFIX, ardentStudioBrowserRoutes, IDEMPOTENCY_HEADER, idempotencyKeySchema, projectRoleOf, WRITE_ONLY_REQUEST_FIELDS,
  type ArdentStudioBrowserRoute, type ProjectScopedParam,
} from '../shared/browser.js';
import { requireAgentRole, requireProjectRole } from './deps.js';
import type { AppEnv } from './env.js';
import { ApiError } from './errors.js';

export const JSON_BODY_LIMIT = 1024 * 1024;

export interface Reply {
  status?: 200 | 201;
  body: unknown;
}

export interface RouteInput {
  params: Record<string, string>;
  query: unknown;
  body: unknown;
  principal: Principal | undefined;
  idempotencyKey: string | undefined;
  /** For raw-body routes: make the rest of the handler idempotent once the body is known. */
  idempotent: (fingerprint: string, run: () => Promise<Reply> | Reply) => Promise<Reply>;
}

export type RouteHandler = (c: Context<AppEnv>, input: RouteInput) => Promise<Reply | Response> | Reply | Response;

export function routeDefinition(method: ArdentStudioBrowserRoute['method'], path: string): ArdentStudioBrowserRoute {
  const route = ardentStudioBrowserRoutes.find(item => item.method === method && item.path === path);
  if (!route) throw new Error(`Route ${method} ${path} is not in the browser contract`);
  return route;
}

/** `/projects/{projectId}` → `/projects/:projectId` */
export function honoPath(path: string): string {
  return `${ARDENT_STUDIO_API_PREFIX}${path.replace(/\{([A-Za-z0-9_]+)\}/g, ':$1')}`;
}

export function bearerToken(c: Context): string | undefined {
  const header = c.req.header('authorization');
  const match = header ? /^Bearer ([A-Za-z0-9._~+/-]+=*)$/.exec(header) : null;
  return match?.[1];
}

export async function authenticateRequest(c: Context, authenticate: Authenticator, permissions: readonly string[],
  options: { accept?: 'user' | 'any'; orPermission?: string | undefined } = {}): Promise<Principal> {
  const token = bearerToken(c);
  if (!token) throw new ApiError(401, 'UNAUTHENTICATED', 'A bearer token is required');
  let principal: Principal;
  try {
    principal = await authenticate(token, options.accept === 'any' ? { accept: 'any' } : {});
  } catch (error) {
    if (error instanceof AccessDenied) throw new ApiError(403, 'NO_ACCOUNT_LINK', 'This identity has no Ardent Project Studio account link');
    throw new ApiError(401, 'UNAUTHENTICATED', 'The bearer token is not valid');
  }
  const holds = (permission: string) => principal.permissions.includes(permission as Principal['permissions'][number]);
  const missing = permissions.filter(permission => !holds(permission));
  // The alternative is for linked people (admins); a service only ever holds SERVICE_PERMISSIONS.
  const admitted = principal.kind !== 'service' && options.orPermission !== undefined && holds(options.orPermission);
  if (missing.length && !admitted) throw new ApiError(403, 'FORBIDDEN', 'Missing permission', { missing });
  // The person's own token stays with this request's principal, for the Magnus token exchange. A copy, so
  // an authenticator that answers a shared object never carries one request's token into another.
  if (principal.kind !== 'service') return { ...principal, person: new PersonToken(principal.subject, token) };
  return principal;
}

/** The body as UTF-8 text. A body without a declared length is refused at the limit instead of being buffered whole. */
async function readLimitedText(body: ReadableStream<Uint8Array> | null): Promise<string> {
  if (!body) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > JSON_BODY_LIMIT) {
      await reader.cancel().catch(() => undefined);
      throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'The JSON body is too large');
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

async function readJsonBody(c: Context): Promise<{ value: unknown; text: string }> {
  const length = Number(c.req.header('content-length') ?? '0');
  if (length > JSON_BODY_LIMIT) throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'The JSON body is too large');
  const type = c.req.header('content-type') ?? '';
  const text = await readLimitedText(c.req.raw.body);
  if (!text.trim()) return { value: {}, text: '' };
  if (!/^application\/json\b/i.test(type)) throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send the body as application/json');
  try { return { value: JSON.parse(text) as unknown, text }; } catch { throw new ApiError(400, 'VALIDATION_ERROR', 'The body is not valid JSON'); }
}

/** What a 404 names when the caller has no access to the record's project. */
const RECORD_NAMES: Record<ProjectScopedParam, string> = {
  projectId: 'Project', linkId: 'Link', fileId: 'File', conversationId: 'Conversation', messageId: 'Message', decisionId: 'Decision',
  taskId: 'Task', deliverableId: 'Deliverable', revisionId: 'Revision', commentId: 'Comment',
};

function fingerprintOf(...parts: string[]): string {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex');
}

/**
 * The body the idempotency fingerprint hashes. A write-only credential (an Emberpath client key) is replaced by a
 * marker, so no digest of it is stored: the same request with another key replays, one without a key does not.
 */
function fingerprintBody(text: string, value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return text;
  const record = value as Record<string, unknown>;
  const present = WRITE_ONLY_REQUEST_FIELDS.filter(field => Object.hasOwn(record, field));
  if (!present.length) return text;
  return JSON.stringify({ ...record, ...Object.fromEntries(present.map(field => [field, '[write-only]'])) });
}

export function createRouter(app: Hono<AppEnv>, deps: { store: Store; authenticate: Authenticator; access: ProjectAccess }) {
  return function register(method: ArdentStudioBrowserRoute['method'], path: string, handler: RouteHandler): void {
    const route = routeDefinition(method, path);
    const scope = projectRoleOf(route);
    const agentScope = agentRoleOf(route);
    app.on(method, honoPath(path), async c => {
      const principal = route.permissions.length ? await authenticateRequest(c, deps.authenticate, route.permissions, { accept: route.accept ?? 'user', orPermission: route.orPermission }) : undefined;
      c.set('principal', principal);
      // Project membership, before anything is claimed or read. A record or project that does not exist is the
      // handler's 404 (after an idempotent replay, so repeating a purge answers as the first request did).
      if (scope && principal) {
        const value = c.req.param(scope.param);
        const projectId = value ? deps.store.members.projectOf(scope.param, value) : undefined;
        if (projectId && deps.store.members.get(projectId)) requireProjectRole(deps.access, principal, projectId, scope.role, RECORD_NAMES[scope.param]);
      }
      // An agent is reached through the projects it holds a role in. A malformed reference is the handler's 404.
      if (agentScope && principal) {
        const ref = agentRefSchema.safeParse(c.req.param('agentRef'));
        if (ref.success) requireAgentRole(deps.access, principal, ref.data, agentScope.role);
      }

      let idempotencyKey: string | undefined;
      if (route.idempotent) {
        const parsed = idempotencyKeySchema.safeParse(c.req.header(IDEMPOTENCY_HEADER));
        if (!parsed.success) throw new ApiError(400, 'IDEMPOTENCY_KEY_REQUIRED', `Send a ${IDEMPOTENCY_HEADER} header (8-128 of A-Z a-z 0-9 . _ : -)`);
        idempotencyKey = parsed.data;
      }

      const query = route.query ? route.query.parse(c.req.query()) : undefined;
      let body: unknown;
      let bodyText = '';
      if (route.requestBody === 'json') {
        const read = await readJsonBody(c);
        bodyText = fingerprintBody(read.text, read.value);
        body = route.request ? route.request.parse(read.value) : read.value;
      } else if (route.requestBody === undefined && route.idempotent && (c.req.header('content-length') ?? '0') !== '0') {
        // Body-less mutations ignore any body, but a large one is refused rather than buffered.
        if (Number(c.req.header('content-length')) > JSON_BODY_LIMIT) throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'This request takes no body');
      }

      const idempotent = async (fingerprint: string, run: () => Promise<Reply> | Reply): Promise<Reply> => {
        if (!idempotencyKey || !principal) return run();
        const claim = deps.store.idempotency.claim(principal.userId, idempotencyKey, method, c.req.path, fingerprint);
        if (claim.kind === 'replay') {
          c.header('idempotent-replayed', 'true');
          return { status: claim.status === 201 ? 201 : 200, body: claim.body };
        }
        if (claim.kind === 'in_progress') throw new ApiError(409, 'IDEMPOTENCY_IN_PROGRESS', 'A request with this idempotency key is still running');
        if (claim.kind === 'mismatch') throw new ApiError(409, 'IDEMPOTENCY_KEY_REUSED', 'This idempotency key was used for a different request');
        try {
          const reply = await run();
          const status = reply.status ?? route.successStatus ?? 200;
          deps.store.idempotency.complete(principal.userId, idempotencyKey, status, reply.body);
          return { status, body: reply.body };
        } catch (error) {
          deps.store.idempotency.release(principal.userId, idempotencyKey);
          throw error;
        }
      };

      const input: RouteInput = { params: c.req.param() as Record<string, string>, query, body, principal, idempotencyKey, idempotent };
      const result = route.idempotent && route.requestBody !== 'raw'
        ? await idempotent(fingerprintOf(bodyText, new URL(c.req.url).search), async () => {
          const reply = await handler(c, input);
          if (reply instanceof Response) throw new Error('Idempotent JSON routes must return a Reply');
          return reply;
        })
        : await handler(c, input);
      if (result instanceof Response) return result;
      c.header('cache-control', 'no-store');
      return c.json(result.body, result.status ?? route.successStatus ?? 200);
    });
  };
}

/** The contract routes that have no handler yet. Empty once the app is fully registered. */
export function unregisteredRoutes(app: Hono<AppEnv>): string[] {
  const have = new Set(app.routes.map(route => `${route.method} ${route.path}`));
  return ardentStudioBrowserRoutes.filter(route => !have.has(`${route.method} ${honoPath(route.path)}`)).map(route => `${route.method} ${route.path}`);
}
