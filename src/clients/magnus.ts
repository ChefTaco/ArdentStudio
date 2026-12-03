// Magnus is the only way ArdentStudio reaches an agent. It calls the Magnus control API
// with its own Oathweave service identity (audience `magnus`). For work a person asked for it
// presents that person's own token instead: the token they signed in to Studio with, exchanged
// at Oathweave (RFC 8693) for one addressed to Magnus that names the person as subject and
// Studio's client as the actor (src/clients/token-exchange.ts). Magnus then decides by the
// person's own Magnus link and role and audits both. Studio never names the person itself: it
// sends no acting-subject header. ArdentStudio never talks to nodes or Ardent directly and holds
// no Ardent token.
//
// Which token a call carries: with a person in its CallContext, every action (POST) and the
// configuration read carry the person's delegated token; every other read, and every call without
// a person (the conductor, the importer, the operation relay), carries the service token, which
// has the service identity's own reach and nothing more.
//
// The routes, action bodies and answers come from @hivemagnus/magnus-contracts/ardent-service
// (`ardentServiceRoutes`, the routes a linked service identity may call), pinned to the Magnus
// release Studio is built against. Only shapes that contract leaves open are typed here: the
// installation (which it answers as a record) and the Ardent management resources it relays as-is.
// The agent changes (identity-save, skill-set, config-save, skill-install and reading config) need the
// delegated token of a person who is a Magnus ADMIN (ARDENT_SERVICE_ADMIN_ACTIONS).
// A node agent reports `capabilities.studio` (ARDENT_STUDIO_CAPABILITY): 1 for sessions, streams and
// artifacts, 2 for missions, pause and resume, previews and development, 3 for skill-install; below
// that Magnus answers 409 AGENT_UPGRADE_REQUIRED. A node agent that reports `capabilities.lineage` >= 1
// (Magnus 3.3.0) accepts an optional top-level `execution` (HiveCommon execution context v1) next to
// `action` and `body` on task-submit and mission-submit; older Magnus refuses unknown fields there.
//
// Magnus 3.3.0 node agents (studio 4) also report per-profile runtime levels in the installation report:
// `recovery` >= 1 (tasks/{id}/recovery and the task-recovery action), `lineage` >= 1 (tasks/{id}/lineage)
// and `artifact_transfer` >= 2 (artifacts/{sha256}/content with Range, renditions, manifest/v2). A profile
// below a level answers 409 unsupported_capability with { capability, required_version, installed_version }.
// Those answers are validated with the magnus-contracts schemas, narrowed where Studio stores them.
//
// Every call carries x-request-id and traceparent (the current request's, or new ones for background
// work) and, when the call belongs to a task, x-hive-execution. Magnus ignores headers it does not know.
import { formatTraceparent, generateRequestId, generateTraceparent, HIVE_HEADERS, outboundHeaders } from '@hivemagnus/hive-common/context';
import { EXECUTION_HEADER, executionHeaders, type ExecutionContext } from '@hivemagnus/hive-common/execution';
import { retryAfterFromHeaders } from '@hivemagnus/hive-common/retry';
import { parseSseStream, type ParseSseStreamOptions, type SseEvent } from '@hivemagnus/hive-common/sse';
import {
  agentDefinitionInstallRequestSchema, agentDefinitionPreflightSchema, agentDefinitionProblemSchema, agentDefinitionValidateRequestSchema,
} from '@hivemagnus/magnus-contracts/agent-definition';
import {
  ARDENT_SERVICE_CONFIG_PATHS,
  ardentAgentDeployRequestSchema,
  ardentAgentOperationSchema,
  ardentArtifactRenditionsSchema as contractRenditionsSchema,
  ardentConfigEditSchema,
  ardentConfigFileSchema,
  ardentConfigSavedSchema,
  ardentContextItemSchema,
  ardentDevelopmentNoteSchema,
  ardentDevelopmentPageSchema,
  ardentDevelopmentRecordSchema,
  ardentIdentityEditSchema,
  ardentIdentityFileSchema,
  ardentMissionSubmitSchema,
  ardentPreviewSubmitSchema,
  ardentServiceProfileSchema,
  ardentServiceSessionSchema,
  ardentServiceSkillSetRequestSchema,
  ardentServiceTaskSubmitRequestSchema,
  ardentSessionContextSchema,
  ardentSessionOpenSchema,
  ardentSkillEditSchema,
  ardentSkillInstallResultSchema,
  ardentSkillInstallSchema,
  ardentTaskAdmissionSchema,
  ardentTaskArtifactsSchema,
  ardentArtifactRecordSchema,
  ardentTaskJournalEventSchema,
  ardentTaskPauseStateSchema,
  ardentTaskRecoveryDecisionSchema,
  ardentTaskRecoverySchema as contractTaskRecoverySchema,
  ardentTeamMissionSchema,
  type ArdentTaskRecoveryDecision,
} from '@hivemagnus/magnus-contracts/ardent-service';
import { z } from 'zod';
import type { PersonToken } from '../auth/person-token.js';
import type { ServiceTokenProvider } from './service-token.js';
import { DelegationError, type PersonTokenExchange } from './token-exchange.js';
import { trimTrailingSlashes } from '../url.js';

export {
  ARDENT_RECOVERY_ACTIONS, ARDENT_SERVICE_ADMIN_ACTIONS, ARDENT_SERVICE_CONFIG_PATHS, ARDENT_STUDIO_CAPABILITY, ARDENT_STUDIO_EVENT_KINDS,
  ARDENT_UNSUPPORTED_CAPABILITY, ardentAgentOperationSchema, ardentTaskDoneEventSchema, ardentTaskJournalEventSchema, ardentTaskRecoveryDecisionSchema,
  ardentTaskTextEventSchema, ardentTeamMissionSchema, ardentUnsupportedCapabilityDetailsSchema,
  type ArdentTaskRecoveryDecision,
} from '@hivemagnus/magnus-contracts/ardent-service';
export { ARDENT_CONTEXT_ITEMS_MAX_BYTES } from '@hivemagnus/magnus-contracts/browser';

/** The largest server-sent event Studio reads from a Magnus stream. */
export const MAX_SSE_EVENT_BYTES = 4 * 1024 * 1024;

/**
 * How Studio reads a Magnus event stream: events with data only (as EventSource), bounded, and
 * stopped (body cancelled) when the caller's signal aborts.
 */
function sseOptions(signal: AbortSignal | undefined): ParseSseStreamOptions {
  return { maxEventBytes: MAX_SSE_EVENT_BYTES, requireData: true, ...(signal ? { signal } : {}) };
}

export class MagnusError extends Error {
  override name = 'MagnusError';
  /** The wait Magnus asked for with Retry-After, in milliseconds, when it sent one. */
  readonly retryAfterMs: number | undefined;
  /** error.details of the answer (for unsupported_capability: capability, required_version, installed_version). */
  readonly details: unknown;
  constructor(message: string, readonly status: number, readonly code: string, options: { retryAfterMs?: number | undefined; details?: unknown } = {}) {
    super(message);
    this.retryAfterMs = options.retryAfterMs;
    this.details = options.details;
  }
}

/** The per-profile runtime levels Studio needs: recovery and lineage reads, and artifact transfer v2. */
export const ARDENT_RUNTIME_LEVELS = { recovery: 1, lineage: 1, artifact_transfer: 2 } as const;
export type ArdentRuntimeCapability = keyof typeof ARDENT_RUNTIME_LEVELS;
/** What one profile offers through Magnus. Levels a node agent does not report are 0. */
export interface ArdentProfileRuntime { studio: number; version: string | null; recovery: number; lineage: number; artifact_transfer: number }

/** The lineage level from which a node agent accepts `execution` on task-submit and mission-submit. */
export const ARDENT_LINEAGE_CAPABILITY = { execution: 1 } as const;

export interface AgentRefParts { nodeId: string; profile: string }
const REF_PART = /^[A-Za-z0-9._-]{1,128}$/;
/** A node ID or profile name that is safe as one URL path segment: `.` and `..` would address another Magnus route. */
const isRefPart = (value: string | undefined): value is string => value !== undefined && REF_PART.test(value) && !/^\.+$/.test(value);

export function parseAgentRef(ref: string): AgentRefParts {
  const [nodeId, profile, extra] = ref.split('~');
  if (extra !== undefined || !isRefPart(nodeId) || !isRefPart(profile)) throw new MagnusError('Invalid agent reference', 400, 'INVALID_AGENT_REF');
  return { nodeId, profile };
}
/** The Magnus path of a node's Ardent installation, or of one of its profiles. Parts are checked and encoded here. */
function installationPath(nodeId: string, profile?: string): string {
  if (!isRefPart(nodeId) || (profile !== undefined && !isRefPart(profile))) throw new MagnusError('Invalid agent reference', 400, 'INVALID_AGENT_REF');
  const base = `/api/v1/ardent/installations/${encodeURIComponent(nodeId)}`;
  return profile === undefined ? base : `${base}/profiles/${encodeURIComponent(profile)}`;
}
export function agentRef(nodeId: string, profile: string): string {
  return `${nodeId}~${profile}`;
}

export interface CallContext {
  /**
   * The signed-in person this call acts for: their own token, from the request Studio is serving. Actions and
   * the configuration read then carry that person's delegated token. Omit for Studio's own background work.
   */
  person?: PersonToken | undefined;
  signal?: AbortSignal | undefined;
  /** The execution context the call belongs to (a task's), sent as x-hive-execution. Attribution only. */
  execution?: ExecutionContext | undefined;
}

/** A task-submit or mission-submit action request, validated and serialized once so a retry can resend it unchanged. */
export interface PreparedSubmission {
  action: 'task-submit' | 'mission-submit';
  /** The exact JSON body for POST …/action. */
  request: string;
}

export type MagnusArdentProfile = z.infer<typeof ardentServiceProfileSchema>;

/**
 * GET /ardent/installations and /ardent/installations/{nodeId}. The service contract answers these
 * as records, so Studio reads only the fields it uses (Magnus ArdentFleetInstallationSchema).
 */
export const magnusArdentInstallationSchema = z.object({
  installed: z.boolean(),
  version: z.string().nullable(),
  owner: z.string(),
  profiles: z.array(ardentServiceProfileSchema.pick({ id: true, name: true, backend: true, apiPort: true, running: true, a2aEnabled: true, channels: true, error: true }).extend({
    /** The Ardent version the profile runs (studio >= 4). */
    version: z.string().nullable().optional(),
    /** The profile's runtime levels, capped by the node agent (studio >= 4). Absent on older agents, which means 0. */
    capabilities: z.object({
      recovery: z.number().int().min(0).optional(), lineage: z.number().int().min(0).optional(), artifact_transfer: z.number().int().min(0).optional(),
    }).loose().optional(),
  })),
  checkedAt: z.string(),
  nodeId: z.string(),
  nodeName: z.string(),
  hostname: z.string(),
  reachable: z.boolean(),
  error: z.string().nullable(),
  /** The node agent's Studio level (ARDENT_STUDIO_CAPABILITY). Absent on agents that predate it. */
  capabilities: z.object({
    studio: z.number().int().min(0).optional(),
    /** Execution lineage level (ARDENT_LINEAGE_CAPABILITY). Absent on agents that predate it, which means 0. */
    lineage: z.number().int().min(0).optional(),
  }).loose().optional(),
});
export type MagnusArdentInstallation = z.infer<typeof magnusArdentInstallationSchema>;

// Ardent management shapes, as Ardent's OpenAPI document defines them. Magnus relays these resources unchanged.
export const ardentTaskStateSchema = z.enum(['queued', 'running', 'input_required', 'completed', 'partial', 'failed', 'cancelled', 'unknown']);
export const ardentTaskSchema = z.object({
  id: z.string(), caller: z.string(), context: z.string(), session_id: z.string().nullable(), prompt: z.string(), content_hash: z.string(),
  idempotency_key: z.string().nullable(), backend: z.string(), state: ardentTaskStateSchema, result: z.string().nullable(), error: z.string().nullable(),
  deadline_ms: z.number(), created_ms: z.number(), updated_ms: z.number(),
  /** Ardent 3.2.0: the task's execution recovery when it was ever interrupted (validated by ardentTaskRecoverySchema where it is used). */
  recovery: z.unknown().optional(),
});

// Ardent 3.2.0 runtime contracts (C3, lineage and artifact transfer v2), as Magnus 3.3.0 relays them.
/**
 * A task's execution recovery (C3), as magnus-contracts reads it (fields Ardent may add are kept), within
 * the sizes Studio stores and shows: a recovery outside them is treated as unreadable.
 */
export const ardentTaskRecoverySchema = contractTaskRecoverySchema.refine(value => value.reason.code.length <= 128 && value.reason.message.length <= 2000
  && (value.checkpoint?.pending_calls.length ?? 0) <= 256, 'Recovery exceeds the sizes Studio records');
export type ArdentTaskRecovery = z.infer<typeof ardentTaskRecoverySchema>;
/**
 * GET tasks/{id}/lineage: what the profile knows about a task's causal tree. magnus-contracts relays it as
 * Ardent's response without a schema, so only its frame is checked here and the rest is passed on as-is.
 */
export const ardentTaskLineageSchema = z.object({
  task_id: z.string(),
  continuations: z.array(z.object({ ref: z.string(), local_task_id: z.string() }).loose()).optional(),
}).loose();
export type ArdentTaskLineage = z.infer<typeof ardentTaskLineageSchema>;
/** GET artifacts/{sha256}/renditions (magnus-contracts), the original first, with digests Studio can fetch and at most 64 entries. */
const contractRendition = contractRenditionsSchema.shape.renditions.element;
export const ardentArtifactRenditionsSchema = contractRenditionsSchema.extend({
  renditions: z.array(contractRendition.extend({ sha256: z.string().regex(/^[a-f0-9]{64}$/) })).max(64),
});
export type ArdentArtifactRendition = z.infer<typeof ardentArtifactRenditionsSchema>['renditions'][number];

/** One read of artifact transfer v2 content: the status, the bytes and what the headers say about them. */
export interface ArtifactContent {
  status: 200 | 206;
  body: ReadableStream<Uint8Array>;
  /** First byte of the body in the artifact (0 for a 200). */
  start: number;
  /** The artifact's whole size when Magnus said it (Content-Range total, or Content-Length of a 200). */
  total: number | undefined;
  /** X-Content-SHA256 (or the ETag digest) when sent. */
  sha256: string | undefined;
  mime: string | undefined;
}
export const ardentStatusSchema = z.object({ version: z.string(), profile: z.string(), backend: z.string(), tasks: z.number().int(),
  capabilities: z.object({ task_variation: z.number().int().optional(), evaluation: z.number().int().optional(), extensions: z.record(z.string(), z.number().int().positive()).optional() }).optional() });
export const ardentMemoryStatusSchema = z.object({
  status: z.enum(['ready', 'degraded']), agent_id: z.string(), workspace_id: z.string(),
  retrieval: z.string().nullable(), storage: z.string().nullable(), reason: z.string().nullable(),
});
export const ardentSkillSchema = z.object({ name: z.string(), enabled: z.boolean() }).loose();

/** Profile resources Magnus lets a service identity read (the resource note of ardentServiceRoutes). */
export type ArdentResource =
  | 'status' | 'profile' | 'skills' | 'memory/status' | 'sessions' | `sessions/${string}/messages`
  | 'tasks' | `tasks/${string}` | `tasks/${string}/events` | 'identity/soul' | 'identity/identity' | 'config'
  // studio >= 2
  | `tasks/${string}/artifacts` | `artifacts/${string}/manifest` | 'development'
  // studio >= 4 with the profile's runtime level (ARDENT_RUNTIME_LEVELS)
  | `tasks/${string}/recovery` | `tasks/${string}/lineage` | `artifacts/${string}/renditions`
  // studio >= 7: Lucent's operator reads (LUCENT_READ_PATTERN)
  | `plugins/lucent/${string}`;

/** Actions released Magnus accepts on POST …/action (an ADMIN person; a service identity gets the Studio subset below). */
export const RELEASED_ACTIONS = ['profile-create', 'config-validate', 'config-save', 'peer-validate', 'peer-save', 'identity-save', 'identity-restore',
  'provider-test', 'channel-test', 'peer-test', 'memory-search', 'task-submit', 'task-cancel', 'skill-set', 'service-start', 'service-stop',
  'service-restart', 'package-install', 'context-stage', 'context-adopt', 'context-rollback'] as const;
/**
 * Actions added for Ardent Project Studio. session-open needs studio >= 1, skill-install studio >= 3 and a
 * Magnus with a HiveSkills registry, the others studio >= 2 and Ardent 2.2.0.
 */
export const STUDIO_ACTIONS = ['session-open', 'mission-submit', 'task-pause', 'task-resume', 'preview-submit', 'development-note', 'skill-install'] as const;
/** Actions of the Ardent 3.2.0 runtime contracts (Magnus 3.3.0, studio >= 4): task-recovery needs the profile's recovery >= 1. */
export const RUNTIME_ACTIONS = ['task-recovery'] as const;
/**
 * Lucent operator actions (Magnus with node agent studio >= 7). A service identity runs them only with the delegated
 * token of a Magnus ADMIN. A Magnus without them answers 400 "Invalid Ardent action"; its reads answer 403 to a service.
 */
export const LUCENT_ACTIONS = ['lucent-mode', 'lucent-rollback', 'lucent-review', 'lucent-challenge', 'lucent-strategy', 'lucent-feedback'] as const;
export type LucentAction = typeof LUCENT_ACTIONS[number];
export type MagnusArdentAction = typeof RELEASED_ACTIONS[number] | typeof STUDIO_ACTIONS[number] | typeof RUNTIME_ACTIONS[number] | LucentAction;
/**
 * The Lucent reads Magnus relays (its ARDENT_LUCENT_READ_PATTERN), and their action bodies (ardentLucentActionBodies).
 * Kept here until a published @hivemagnus/magnus-contracts carries them; they must match Magnus's exactly.
 */
export const LUCENT_READ_PATTERN = /^plugins\/lucent\/(?:status|runs\/[0-9a-f-]{36}|beliefs(?:\/[0-9a-f-]{36})?|strategies|reviews|projections\/[0-9a-f-]{36}|discrepancies|fidelity|study-requests)$/u;
const lucentUuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu);
export const lucentActionBodies: Readonly<Record<LucentAction, z.ZodType>> = {
  'lucent-mode': z.object({ mode: z.enum(['off', 'observe', 'advise', 'automatic-within-policy']) }).strict(),
  'lucent-rollback': z.object({ revision: lucentUuid }).strict(),
  'lucent-review': z.object({ decision: z.enum(['approve', 'reject']), note: z.string().trim().max(1000).optional() }).strict(),
  'lucent-challenge': z.object({ task: lucentUuid, revision: lucentUuid }).strict(),
  'lucent-strategy': z.object({
    text: z.string().trim().min(1).max(4000), scope: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u),
    applicability: z.string().trim().max(600).optional(), hypothesis: z.string().min(1).max(128).nullable().optional(),
    parent: lucentUuid.nullable().optional(), owner: z.string().min(1).max(128).optional(),
  }).strict(),
  'lucent-feedback': z.object({ task: lucentUuid, correct: z.boolean(), note: z.string().trim().max(500).optional() }).strict(),
};
/** A configuration value a service's config-save may change (ARDENT_SERVICE_CONFIG_PATHS); anything else answers 403 CONFIG_PATH_FORBIDDEN. */
export type ArdentServiceConfigPath = typeof ARDENT_SERVICE_CONFIG_PATHS[number];
/**
 * Whether Magnus lets the Studio service identity run service-restart. It does not: a service may run
 * only the session, task, mission, preview, development and ARDENT_SERVICE_ADMIN_ACTIONS actions, so a
 * profile restart stays a person's act in the Magnus console.
 */
export const ARDENT_SERVICE_CAN_RESTART = false;

export type ArdentSessionContext = z.infer<typeof ardentSessionContextSchema>;
export type ArdentIdentityFile = z.infer<typeof ardentIdentityFileSchema>;
export type ArdentConfigFile = z.infer<typeof ardentConfigFileSchema>;
export type ArdentConfigSaved = z.infer<typeof ardentConfigSavedSchema>;
export type ArdentSkillInstallResult = z.infer<typeof ardentSkillInstallResultSchema>;
export type ArdentTeamMission = z.infer<typeof ardentTeamMissionSchema>;
export type ArdentContextItem = z.infer<typeof ardentContextItemSchema>;
export type ArdentDevelopmentRecord = z.infer<typeof ardentDevelopmentRecordSchema>;
export type ArdentTaskEvent = z.infer<typeof ardentTaskJournalEventSchema>;
/**
 * New Agent's request. With an emberpath_alias model it carries the write-only emberpath_client_key (Magnus 3.5.0),
 * which Magnus delivers to the new profile; Studio relays it and never stores or logs it.
 */
export type NewAgentRequest = z.input<typeof ardentAgentDeployRequestSchema>;
/** A New Agent, Enable HiveMem or agent definition (Magnus 3.3.0, request.definition names it) operation. */
export type MagnusAgentOperation = z.infer<typeof ardentAgentOperationSchema>;

/**
 * Magnus 3.3.0 agent definitions (POST /ardent/agent-definitions/validate and …/install). Both need a person who is a
 * Magnus ADMIN and take the write-only emberpath_client_key for an Emberpath-alias definition (Magnus 3.5.0).
 */
export type DefinitionValidateRequest = z.input<typeof agentDefinitionValidateRequestSchema>;
export type DefinitionInstallRequest = z.input<typeof agentDefinitionInstallRequestSchema>;
/** The magnus-contracts preflight report, with problem codes a later Magnus may add kept as text. */
export const definitionPreflightSchema = agentDefinitionPreflightSchema.extend({
  problems: z.array(agentDefinitionProblemSchema.extend({ code: z.string().max(64) })).max(200),
});
export type DefinitionPreflight = z.infer<typeof definitionPreflightSchema>;

/** action task-submit: the prompt is at most 16000 characters and the idempotency key a UUID. */
const ardentTaskSubmitSchema = ardentServiceTaskSubmitRequestSchema.shape.body;
/** action skill-set: the skill name is the target. */
const ardentSkillTargetSchema = ardentServiceSkillSetRequestSchema.shape.target;
/** The New Agent and resume answers. */
const operationAcceptedSchema = z.object({ operationId: z.string() });

export interface MagnusClientOptions {
  baseUrl: string;
  tokens: Pick<ServiceTokenProvider, 'token' | 'invalidate'>;
  /** Exchanges a person's token for one addressed to Magnus. Without it, a call that needs the person fails closed. */
  delegation?: Pick<PersonTokenExchange, 'token' | 'forget'>;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

const envelope = z.object({ success: z.literal(true), data: z.unknown() });
const failure = z.object({ success: z.literal(false), error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional() }) });

export class MagnusClient {
  private readonly request: typeof fetch;
  private readonly baseUrl: string;

  constructor(private readonly options: MagnusClientOptions) {
    this.request = options.fetch ?? ((input, init) => fetch(input, init));
    this.baseUrl = trimTrailingSlashes(options.baseUrl);
  }

  // ── Released routes ──

  /** Every Magnus-managed Ardent profile across the fleet. */
  async listProfiles(context: CallContext = {}): Promise<MagnusArdentProfile[]> {
    return z.array(ardentServiceProfileSchema).parse(await this.json('GET', '/api/v1/ardent/profiles', context));
  }

  async listInstallations(context: CallContext = {}): Promise<MagnusArdentInstallation[]> {
    return z.array(magnusArdentInstallationSchema).parse(await this.json('GET', '/api/v1/ardent/installations', context));
  }

  async getInstallation(nodeId: string, context: CallContext = {}): Promise<MagnusArdentInstallation> {
    if (!isRefPart(nodeId)) throw new MagnusError('Invalid node ID', 400, 'INVALID_AGENT_REF');
    return magnusArdentInstallationSchema.parse(await this.json('GET', installationPath(nodeId), context));
  }

  /** Read an allow-listed Ardent management resource through Magnus. */
  async resource(ref: string, resource: ArdentResource, context: CallContext & { query?: { after?: number | string; limit?: number; kind?: string; context?: ArdentSessionContext } } = {}): Promise<unknown> {
    const { nodeId, profile } = parseAgentRef(ref);
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(context.query ?? {})) if (value !== undefined) query.set(key, String(value));
    const suffix = query.size ? `?${query}` : '';
    return this.json('GET', `${installationPath(nodeId, profile)}/${resource}${suffix}`, context);
  }

  /** A Lucent operator read (studio >= 7). Lucent answers it with its own JSON, which the caller validates. */
  async lucentRead(ref: string, path: string, context: CallContext & { query?: Record<string, string | number | undefined> } = {}): Promise<unknown> {
    const resource = `plugins/lucent/${path}`;
    if (!LUCENT_READ_PATTERN.test(resource)) throw new MagnusError('Invalid Lucent read', 400, 'VALIDATION_ERROR');
    const { nodeId, profile } = parseAgentRef(ref);
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(context.query ?? {})) if (value !== undefined) query.set(key, String(value));
    const suffix = query.size ? `?${query}` : '';
    return this.json('GET', `${installationPath(nodeId, profile)}/${resource}${suffix}`, context);
  }

  /** A Lucent operator action (studio >= 7), checked against the body Magnus accepts. */
  async lucentAction(ref: string, action: LucentAction, input: { target?: string; body: unknown }, context: CallContext = {}): Promise<unknown> {
    const body = validated(lucentActionBodies[action], input.body, action);
    if (input.target !== undefined) uuid(input.target);
    return this.action(ref, action, { ...(input.target !== undefined ? { target: input.target } : {}), body }, context);
  }

  async status(ref: string, context: CallContext = {}) { return ardentStatusSchema.parse(await this.resource(ref, 'status', context)); }
  async memoryStatus(ref: string, context: CallContext = {}) { return ardentMemoryStatusSchema.parse(await this.resource(ref, 'memory/status', context)); }
  async task(ref: string, taskId: string, context: CallContext = {}) { return ardentTaskSchema.parse(await this.resource(ref, `tasks/${uuid(taskId)}`, context)); }

  async skills(ref: string, context: CallContext = {}): Promise<Array<z.infer<typeof ardentSkillSchema>>> {
    const data = await this.resource(ref, 'skills', context);
    const list = z.union([z.array(ardentSkillSchema), z.object({ skills: z.array(ardentSkillSchema) }).loose()]).parse(data);
    return Array.isArray(list) ? list : list.skills;
  }

  async taskEvents(ref: string, taskId: string, after = 0, context: CallContext = {}) {
    return z.object({ events: z.array(ardentTaskJournalEventSchema) }).parse(await this.resource(ref, `tasks/${uuid(taskId)}/events`, { ...context, query: { after } })).events;
  }

  async identity(ref: string, kind: 'soul' | 'identity', context: CallContext = {}): Promise<ArdentIdentityFile> {
    return ardentIdentityFileSchema.parse(await this.resource(ref, `identity/${kind}`, context));
  }

  /** The profile's config.yaml and its revision. Needs a person who is a Magnus ADMIN. */
  async config(ref: string, context: CallContext = {}): Promise<ArdentConfigFile> {
    return ardentConfigFileSchema.parse(await this.resource(ref, 'config', context));
  }

  /** Artifact bytes, buffered (Magnus caps them; see MAGNUS_AGENT_ARDENT_ARTIFACT_MAX_BYTES). Prefer artifactStream for large files. */
  async artifact(ref: string, sha256: string, context: CallContext = {}): Promise<Uint8Array> {
    const response = await this.artifactStream(ref, sha256, context);
    return new Uint8Array(await new Response(response.body).arrayBuffer());
  }

  /** Artifact bytes as Magnus streams them, never buffered here. The caller verifies the digest. */
  async artifactStream(ref: string, sha256: string, context: CallContext = {}): Promise<{ body: ReadableStream<Uint8Array>; size: number | undefined }> {
    const { nodeId, profile } = parseAgentRef(ref);
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw new MagnusError('Invalid artifact ID', 400, 'VALIDATION_ERROR');
    const response = await this.send('GET', `${installationPath(nodeId, profile)}/artifacts/${sha256}`, context,
      undefined, { accept: 'application/octet-stream' }, 0);
    if (!response.ok || !response.body) await this.fail(response);
    const length = Number(response.headers.get('content-length') ?? '');
    return { body: response.body!, size: Number.isSafeInteger(length) && length >= 0 && response.headers.has('content-length') ? length : undefined };
  }

  /** Run a management action through Magnus's audited action route. */
  async action(ref: string, action: MagnusArdentAction, input: { target?: string; body?: unknown } = {}, context: CallContext = {}): Promise<unknown> {
    const { nodeId, profile } = parseAgentRef(ref);
    const payload: Record<string, unknown> = { action };
    if (input.target !== undefined) payload.target = input.target;
    if (input.body !== undefined) payload.body = input.body;
    return this.json('POST', `${installationPath(nodeId, profile)}/action`, context, payload);
  }

  /** A direct task. The prompt is at most 16000 characters; the idempotency key is a UUID; a session (studio >= 1) carries the conversation. */
  async submitTask(ref: string, body: z.input<typeof ardentTaskSubmitSchema>, context: CallContext = {}) {
    const parsed = ardentTaskSubmitSchema.safeParse(body);
    if (!parsed.success) throw new MagnusError(`Task submission is invalid: ${parsed.error.issues[0]?.message ?? 'invalid'}`, 400, 'VALIDATION_ERROR');
    return ardentTaskAdmissionSchema.parse(await this.action(ref, 'task-submit', { body: parsed.data }, context));
  }

  /**
   * Validate and serialize a task-submit (`dispatch` turn) or mission-submit request. `execution` is included
   * only when given: send it only to a node agent with lineage >= 1, as older Magnus refuses the field.
   */
  prepareSubmission(input: { action: 'task-submit'; body: z.input<typeof ardentTaskSubmitSchema> } | { action: 'mission-submit'; body: z.input<typeof ardentMissionSubmitSchema> },
    execution?: ExecutionContext): PreparedSubmission {
    const schema = input.action === 'task-submit' ? ardentTaskSubmitSchema : ardentMissionSubmitSchema;
    const parsed = schema.safeParse(input.body);
    if (!parsed.success) {
      throw new MagnusError(`${input.action === 'task-submit' ? 'Task submission' : 'Mission'} is invalid: ${parsed.error.issues[0]?.message ?? 'invalid'}`, 400, 'VALIDATION_ERROR');
    }
    return { action: input.action, request: JSON.stringify({ action: input.action, body: parsed.data, ...(execution ? { execution } : {}) }) };
  }

  /** Send a prepared submission exactly as it was serialized. */
  async submitPrepared(ref: string, submission: Pick<PreparedSubmission, 'request'>, context: CallContext = {}) {
    const { nodeId, profile } = parseAgentRef(ref);
    return ardentTaskAdmissionSchema.parse(await this.json('POST', `${installationPath(nodeId, profile)}/action`, context, new SerializedBody(submission.request)));
  }

  async cancelTask(ref: string, taskId: string, context: CallContext = {}): Promise<unknown> {
    return this.action(ref, 'task-cancel', { target: uuid(taskId) }, context);
  }

  /** Ardent rejects a stale revision with 409, so concurrent edits never overwrite each other. */
  async saveIdentity(ref: string, kind: 'soul' | 'identity', body: { text: string; revision: string }, context: CallContext = {}): Promise<ArdentIdentityFile> {
    return ardentIdentityFileSchema.parse(await this.action(ref, 'identity-save', { target: kind, body: validated(ardentIdentityEditSchema, body, 'identity-save') }, context));
  }

  /** Each change answers the next configuration revision: chain it into the next skill-set or config-save. */
  async setSkill(ref: string, name: string, body: { enabled: boolean; revision: string }, context: CallContext = {}): Promise<ArdentConfigSaved> {
    const target = validated(ardentSkillTargetSchema, name, 'skill-set');
    return ardentConfigSavedSchema.parse(await this.action(ref, 'skill-set', { target, body: validated(ardentSkillEditSchema, body, 'skill-set') }, context));
  }

  /**
   * Install a HiveSkills catalog release (studio >= 3). Magnus answers 503 HIVESKILLS_UNCONFIGURED without a registry,
   * 409 SKILL_VERSION_UNAVAILABLE or SKILL_CONFLICT, and 422 SKILL_ARCHIVE_INVALID; a Magnus that predates the action
   * answers 400 "Invalid Ardent action".
   */
  async installSkill(ref: string, body: z.input<typeof ardentSkillInstallSchema>, context: CallContext = {}): Promise<ArdentSkillInstallResult> {
    return ardentSkillInstallResultSchema.parse(await this.action(ref, 'skill-install', { body: validated(ardentSkillInstallSchema, body, 'skill-install') }, context));
  }

  /** Magnus refuses (403 CONFIG_PATH_FORBIDDEN) a text that changes anything outside ARDENT_SERVICE_CONFIG_PATHS. */
  async saveConfig(ref: string, body: { text: string; revision: string }, context: CallContext = {}): Promise<ArdentConfigSaved> {
    return ardentConfigSavedSchema.parse(await this.action(ref, 'config-save', { body: validated(ardentConfigEditSchema, body, 'config-save') }, context));
  }

  // ── Ardent 3.2.0 runtime contracts (Magnus 3.3.0) ──

  /** A profile's runtime levels from its node's installation report. Levels the node agent does not report are 0. */
  async runtime(ref: string, context: CallContext = {}): Promise<ArdentProfileRuntime> {
    const { nodeId, profile } = parseAgentRef(ref);
    const installation = await this.getInstallation(nodeId, context);
    const entry = installation.profiles.find(item => item.id === profile);
    const level = (name: ArdentRuntimeCapability) => entry?.capabilities?.[name] ?? 0;
    return { studio: installation.capabilities?.studio ?? 0, version: entry?.version ?? installation.version, recovery: level('recovery'),
      lineage: level('lineage'), artifact_transfer: level('artifact_transfer') };
  }

  /** A task's execution recovery. recovery >= 1; Magnus answers 404 when the task was never interrupted. */
  async taskRecovery(ref: string, taskId: string, context: CallContext = {}): Promise<ArdentTaskRecovery> {
    return ardentTaskRecoverySchema.parse(await this.resource(ref, `tasks/${uuid(taskId)}/recovery`, context));
  }

  /** Decide a task Ardent holds awaiting_decision (action task-recovery). Answers the recovery; continuation_task_id names the continuation. */
  async decideRecovery(ref: string, taskId: string, body: ArdentTaskRecoveryDecision, context: CallContext = {}): Promise<ArdentTaskRecovery> {
    return ardentTaskRecoverySchema.parse(await this.action(ref, 'task-recovery', { target: uuid(taskId), body: validated(ardentTaskRecoveryDecisionSchema, body, 'task-recovery') }, context));
  }

  /** A task's lineage as the profile records it. lineage >= 1. */
  async taskLineage(ref: string, taskId: string, context: CallContext = {}): Promise<ArdentTaskLineage> {
    return ardentTaskLineageSchema.parse(await this.resource(ref, `tasks/${uuid(taskId)}/lineage`, context));
  }

  /** The renditions of an artifact, the original first. artifact_transfer >= 2. */
  async artifactRenditions(ref: string, sha256: string, context: CallContext = {}): Promise<ArdentArtifactRendition[]> {
    return ardentArtifactRenditionsSchema.parse(await this.resource(ref, `artifacts/${sha(sha256)}/renditions`, context)).renditions;
  }

  /**
   * Artifact transfer v2 content, streamed. `range` asks for the bytes from an offset (`bytes=<from>-`) and
   * `ifRange` (the ETag `"<sha256>"`) makes Ardent send the whole artifact instead when it is not that one.
   * Answers 200 or 206; anything else throws a MagnusError (416 for a range past the end). artifact_transfer >= 2.
   */
  async artifactContent(ref: string, sha256: string, options: CallContext & { from?: number; ifRange?: string } = {}): Promise<ArtifactContent> {
    const { nodeId, profile } = parseAgentRef(ref);
    const headers: Record<string, string> = { accept: '*/*' };
    if (options.from !== undefined && options.from > 0) {
      if (!Number.isSafeInteger(options.from)) throw new MagnusError('Invalid range', 400, 'VALIDATION_ERROR');
      headers.range = `bytes=${options.from}-`;
      if (options.ifRange) headers['if-range'] = options.ifRange;
    }
    const response = await this.send('GET', `${installationPath(nodeId, profile)}/artifacts/${sha(sha256)}/content`, options, undefined, headers, 0);
    if ((response.status !== 200 && response.status !== 206) || !response.body) await this.fail(response);
    const digest = response.headers.get('x-content-sha256') ?? /^"([a-f0-9]{64})"$/.exec(response.headers.get('etag') ?? '')?.[1] ?? undefined;
    const length = response.headers.has('content-length') ? Number(response.headers.get('content-length')) : NaN;
    let start = 0;
    let total: number | undefined = response.status === 200 && Number.isSafeInteger(length) && length >= 0 ? length : undefined;
    if (response.status === 206) {
      const range = /^bytes (\d{1,15})-(\d{1,15})\/(\d{1,15})$/.exec(response.headers.get('content-range') ?? '');
      if (!range) { await response.body!.cancel().catch(() => undefined); throw new MagnusError('Magnus answered 206 without a usable Content-Range', 502, 'BAD_GATEWAY'); }
      start = Number(range[1]);
      total = Number(range[3]);
    }
    const mime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() || undefined;
    return { status: response.status as 200 | 206, body: response.body!, start, total, sha256: digest && /^[a-f0-9]{64}$/.test(digest) ? digest : undefined, mime };
  }

  // ── Studio routes ──

  /** The node agent's Studio level for a node: 0 when it reports none. */
  async studioLevel(nodeId: string, context: CallContext = {}): Promise<number> {
    return (await this.getInstallation(nodeId, context)).capabilities?.studio ?? 0;
  }

  /** Open (or reopen: the same key answers the same session) an Ardent session. studio >= 1; a context needs studio >= 2. */
  async openSession(ref: string, body: z.input<typeof ardentSessionOpenSchema>, context: CallContext = {}) {
    return ardentServiceSessionSchema.parse(await this.action(ref, 'session-open', { body: ardentSessionOpenSchema.parse(body) }, context));
  }

  /** Submit a team mission in a session opened with context mission. studio >= 2. */
  async submitMission(ref: string, body: z.input<typeof ardentMissionSubmitSchema>, context: CallContext = {}) {
    const parsed = ardentMissionSubmitSchema.safeParse(body);
    if (!parsed.success) throw new MagnusError(`Mission is invalid: ${parsed.error.issues[0]?.message ?? 'invalid'}`, 400, 'VALIDATION_ERROR');
    return ardentTaskAdmissionSchema.parse(await this.action(ref, 'mission-submit', { body: parsed.data }, context));
  }

  /** Pause at the next step boundary. studio >= 2; a finished task answers 409. */
  async pauseTask(ref: string, taskId: string, context: CallContext = {}) {
    return ardentTaskPauseStateSchema.parse(await this.action(ref, 'task-pause', { target: uuid(taskId) }, context));
  }

  async resumeTask(ref: string, taskId: string, context: CallContext = {}) {
    return ardentTaskPauseStateSchema.parse(await this.action(ref, 'task-resume', { target: uuid(taskId) }, context));
  }

  /** A side-effect-free preview task with draft overrides. studio >= 2; needs the person it is for. */
  async submitPreview(ref: string, body: z.input<typeof ardentPreviewSubmitSchema>, context: CallContext) {
    requirePerson(context, 'A preview');
    return ardentTaskAdmissionSchema.parse(await this.action(ref, 'preview-submit', { body: ardentPreviewSubmitSchema.parse(body) }, context));
  }

  /** Record a development note. studio >= 2; needs the person it is for. */
  async addDevelopmentNote(ref: string, body: z.input<typeof ardentDevelopmentNoteSchema>, context: CallContext) {
    requirePerson(context, 'A development note');
    return ardentDevelopmentRecordSchema.parse(await this.action(ref, 'development-note', { body: ardentDevelopmentNoteSchema.parse(body) }, context));
  }

  /** Artifact manifests a task registered, oldest first. studio >= 2. */
  async taskArtifacts(ref: string, taskId: string, context: CallContext = {}) {
    return ardentTaskArtifactsSchema.parse(await this.resource(ref, `tasks/${uuid(taskId)}/artifacts`, context)).artifacts;
  }

  /** One artifact manifest. studio >= 2. */
  async artifactManifest(ref: string, sha256: string, context: CallContext = {}) {
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw new MagnusError('Invalid artifact ID', 400, 'VALIDATION_ERROR');
    return ardentArtifactRecordSchema.parse(await this.resource(ref, `artifacts/${sha256}/manifest`, context));
  }

  /** Portable development records, cursor-paginated. studio >= 2. */
  async development(ref: string, query: { after?: string; limit?: number; kind?: string } = {}, context: CallContext = {}) {
    if (query.after !== undefined && !/^[A-Za-z0-9_-]{1,400}$/.test(query.after)) throw new MagnusError('Invalid development cursor', 400, 'VALIDATION_ERROR');
    return ardentDevelopmentPageSchema.parse(await this.resource(ref, 'development', { ...context, query }));
  }

  /**
   * Follow a task's journal and live reply text (GET …/tasks/:id/stream, piped unbuffered by
   * Magnus). Yields task.event (resumable, id = journal sequence), task.text, task.delta and
   * task.done. Ardent ends a stream after 60 seconds; reconnect with `after`.
   */
  async *streamTask(ref: string, taskId: string, options: CallContext & { after?: number } = {}): AsyncGenerator<SseEvent> {
    const { nodeId, profile } = parseAgentRef(ref);
    const query = options.after !== undefined ? `?after=${options.after}` : '';
    const response = await this.send('GET', `${installationPath(nodeId, profile)}/tasks/${uuid(taskId)}/stream${query}`,
      options, undefined, { accept: 'text/event-stream' }, 0);
    if (!response.ok || !response.body) await this.fail(response);
    yield* parseSseStream(response.body!, sseOptions(options.signal));
  }

  /** Magnus New Agent deploy operation. Magnus runs it only for a person who is a Magnus ADMIN. */
  async createAgent(body: NewAgentRequest, context: CallContext): Promise<{ operationId: string }> {
    requirePerson(context, 'New Agent');
    return operationAcceptedSchema.parse(await this.json('POST', '/api/v1/ardent/agents', context, ardentAgentDeployRequestSchema.parse(body)));
  }

  /** Magnus's preflight of an agent definition for a node and bindings (Magnus 3.3.0). Needs a person who is a Magnus ADMIN. */
  async validateDefinition(body: DefinitionValidateRequest, context: CallContext): Promise<DefinitionPreflight> {
    requirePerson(context, 'Validating a definition');
    return definitionPreflightSchema.parse(await this.json('POST', '/api/v1/ardent/agent-definitions/validate', context,
      agentDefinitionValidateRequestSchema.parse(body)));
  }

  /**
   * Install an agent definition as a new profile (Magnus 3.3.0): a New Agent operation of kind definition, started
   * only when the preflight passes (else 409 PREFLIGHT_FAILED with details.problems). Needs a person who is a Magnus ADMIN.
   */
  async installDefinition(body: DefinitionInstallRequest, context: CallContext): Promise<{ operationId: string }> {
    requirePerson(context, 'Installing a definition');
    return operationAcceptedSchema.parse(await this.json('POST', '/api/v1/ardent/agent-definitions/install', context,
      agentDefinitionInstallRequestSchema.parse(body)));
  }

  /** Step receipts of a New Agent or Enable HiveMem operation. */
  async agentOperation(operationId: string, context: CallContext = {}) {
    return ardentAgentOperationSchema.parse(await this.json('GET', `/api/v1/ardent/agents/operations/${operationIdOf(operationId)}`, context));
  }

  /** Live operation updates: `operation` events, then one `done`. */
  async *streamAgentOperation(operationId: string, options: CallContext = {}): AsyncGenerator<SseEvent> {
    const response = await this.send('GET', `/api/v1/ardent/agents/operations/${operationIdOf(operationId)}/stream`, options, undefined, { accept: 'text/event-stream' }, 0);
    if (!response.ok || !response.body) await this.fail(response);
    yield* parseSseStream(response.body!, sseOptions(options.signal));
  }

  /** Resume a failed operation from its first unfinished step. Needs a person who is a Magnus ADMIN. */
  async resumeAgentOperation(operationId: string, context: CallContext): Promise<{ operationId: string }> {
    requirePerson(context, 'Resuming an operation');
    return operationAcceptedSchema.parse(await this.json('POST', `/api/v1/ardent/agents/operations/${operationIdOf(operationId)}/resume`, context));
  }

  // ── Transport ──

  private async json(method: string, path: string, context: CallContext, body?: unknown): Promise<unknown> {
    const response = await this.send(method, path, context, body);
    if (!response.ok) await this.fail(response);
    const parsed = envelope.safeParse(await response.json().catch(() => null));
    if (!parsed.success) throw new MagnusError('Magnus answered with an unexpected body', 502, 'BAD_GATEWAY');
    return parsed.data.data;
  }

  private async send(method: string, path: string, context: CallContext, body?: unknown, extraHeaders: Record<string, string> = {}, timeoutMs = this.options.timeoutMs ?? 20_000): Promise<Response> {
    const correlation = correlationHeaders(context.execution);
    // The person's own delegated token where the call is theirs; Studio's service token otherwise. Never both,
    // and never a header that names the person.
    const person = context.person !== undefined && actsForPerson(method, path) ? context.person : undefined;
    const bearer = (): Promise<string> => {
      if (!person) return this.options.tokens.token();
      if (!this.options.delegation) throw new DelegationError('TOKEN_EXCHANGE_UNAVAILABLE', 'This Studio is not set up to act for a person in Magnus.');
      return this.options.delegation.token(person);
    };
    const attempt = async () => {
      const headers: Record<string, string> = { ...correlation, authorization: `Bearer ${await bearer()}`, accept: 'application/json', ...extraHeaders };
      if (body !== undefined) headers['content-type'] = 'application/json';
      const signals = [context.signal, timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined].filter((signal): signal is AbortSignal => Boolean(signal));
      return this.request(`${this.baseUrl}${path}`, {
        method, headers, redirect: 'error', ...(body !== undefined ? { body: body instanceof SerializedBody ? body.text : JSON.stringify(body) } : {}),
        ...(signals.length ? { signal: AbortSignal.any(signals) } : {}),
      });
    };
    let response = await attempt();
    if (response.status === 401) {
      // A revoked or rotated service token, or a delegated token that ran out: get a new one once. A person
      // whose session ended gets no new one, and the exchange says so.
      await response.body?.cancel();
      if (person) this.options.delegation?.forget(person);
      else this.options.tokens.invalidate();
      response = await attempt();
    }
    return response;
  }

  private async fail(response: Response): Promise<never> {
    const parsed = failure.safeParse(await response.json().catch(() => null));
    const message = parsed.success ? parsed.data.error.message.slice(0, 300) : `Magnus answered HTTP ${response.status}`;
    const retryAfterMs = retryAfterFromHeaders(response.headers);
    throw new MagnusError(message, response.status, parsed.success ? parsed.data.error.code : `HTTP_${response.status}`,
      { retryAfterMs, ...(parsed.success && parsed.data.error.details !== undefined ? { details: parsed.data.error.details } : {}) });
  }
}

/** A request body already serialized (a frozen submission): sent byte for byte. */
class SerializedBody {
  constructor(readonly text: string) {}
}

/**
 * x-request-id, traceparent (and tracestate) of the current request, or new ones for background work, and
 * x-hive-execution: the call's own execution context when it has one, otherwise the request's.
 */
export function correlationHeaders(execution?: ExecutionContext): Record<string, string> {
  const headers = outboundHeaders();
  if (!headers[HIVE_HEADERS.requestId]) {
    headers[HIVE_HEADERS.requestId] = generateRequestId();
    headers[HIVE_HEADERS.traceparent] = formatTraceparent(generateTraceparent());
  }
  if (execution) {
    delete headers[EXECUTION_HEADER];
    Object.assign(headers, executionHeaders(execution));
  }
  return headers;
}

/**
 * Whether a call made with a person in hand is that person's act, and so carries their delegated token: every
 * action (POST), and the configuration read, which Magnus answers only for an ADMIN. Other reads are Studio's
 * own: Magnus needs no person for them, and a person without Magnus access can still see the agents.
 */
export function actsForPerson(method: string, path: string): boolean {
  return method === 'POST' || (method === 'GET' && /\/profiles\/[^/]+\/config$/.test(path));
}

/** A call Magnus runs only for a person: fail before anything is sent when there is no token of theirs. */
function requirePerson(context: CallContext, what: string): void {
  if (!context.person) throw new DelegationError('PERSON_TOKEN_REQUIRED', `${what} needs the signed-in person it is for; Studio's own background work cannot do it.`);
}

function validated<T>(schema: z.ZodType<T>, value: unknown, action: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new MagnusError(`The ${action} request is invalid: ${parsed.error.issues[0]?.message ?? 'invalid'}`, 400, 'VALIDATION_ERROR');
  return parsed.data;
}

function operationIdOf(value: string): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw new MagnusError('Invalid operation ID', 400, 'VALIDATION_ERROR');
  return value;
}

function sha(value: string): string {
  if (!/^[a-f0-9]{64}$/.test(value)) throw new MagnusError('Invalid artifact ID', 400, 'VALIDATION_ERROR');
  return value;
}

function uuid(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)) throw new MagnusError('Invalid Ardent task ID', 400, 'VALIDATION_ERROR');
  return value;
}
