// Portable agent definitions (hive-agent-definition/1) from agent templates: build one from a version,
// import one as a new version, and check or create an agent from one through Magnus 3.3.0. Studio never
// installs anything itself: Magnus validates and installs the definition as the acting Magnus ADMIN.
import { z } from 'zod';
import { Definition, Turn, digest, report } from '../../evaluations/experiment.js';
import { operationView } from '../../agents/operations.js';
import { MagnusError } from '../../clients/magnus.js';
import { DelegationError } from '../../clients/token-exchange.js';
import type { AgentTemplateBody, SourceDefinition } from '../../db/repos/templates.js';
import { TemplateConflictError } from '../../db/repos/templates.js';
import type {
  definitionDeployCheckRequestSchema, definitionDeployRequestSchema, importDefinitionRequestSchema,
} from '../../shared/browser.js';
import {
  effectiveTemplateDefinition, credentialLikePaths, DefinitionError, templateBodyFromDefinition, verifyAgentDefinition, type AgentDefinition,
} from '../../templates/definition.js';
import { actorOf, personOf, requireProject, requireProjectRole, type RouteDeps } from '../deps.js';
import { emberpathRefusal, forgetEmberpathKey } from '../emberpath-key.js';
import { ApiError, notFound } from '../errors.js';
import type { createRouter } from '../routing.js';
import { checkTemplateBody, requireTemplate } from './templates.js';

const MAGNUS_TOO_OLD = 'This Magnus release has no agent definitions (Magnus 3.3.0 adds them); upgrade Magnus first';

function definitionError(error: DefinitionError): ApiError {
  return new ApiError(422, error.code, error.message, error.paths ? { paths: error.paths } : undefined);
}

type DeployTarget = z.infer<typeof definitionDeployCheckRequestSchema>;

// Bind only portable content and non-secret target selections. Magnus checks the actual key on every install.
function reviewDigest(definition: AgentDefinition, target: DeployTarget, subject: string): string {
  return digest({ definition: definition.sha256, node: target.node_id, profile: target.profile,
    port: target.api_port ?? null, bindings: target.bindings ?? {}, actor: subject });
}

/**
 * Magnus's answers to the definition routes. A Magnus before 3.3.0 has no such route: it refuses the
 * service identity's request as outside its endpoint scope (403 FORBIDDEN) or does not know the route (404).
 */
function magnusDefinitionError(error: unknown): never {
  if (error instanceof DelegationError) throw new ApiError(error.status, error.code, error.message);
  if (error instanceof MagnusError) {
    const refused = emberpathRefusal(error);
    if (refused) throw refused;
    if (error.status === 404 && error.message === 'Managed node not found') throw new ApiError(404, 'NOT_FOUND', 'Node not found in Magnus');
    if (error.status === 404 || (error.status === 403 && error.code === 'FORBIDDEN')) throw new ApiError(409, 'MAGNUS_UPGRADE_REQUIRED', MAGNUS_TOO_OLD);
    if (error.status === 403) throw new ApiError(403, error.code, `Magnus refused: ${error.message}`);
    if (error.status === 409 && error.code === 'PREFLIGHT_FAILED') {
      const problems = (error.details as { problems?: unknown } | undefined)?.problems;
      throw new ApiError(409, 'PREFLIGHT_FAILED', error.message, { problems: Array.isArray(problems) ? problems.slice(0, 200) : [] });
    }
    if (error.status === 409) throw new ApiError(409, error.code === 'CONFLICT' ? 'MAGNUS_CONFLICT' : error.code, error.message);
    if (error.status === 400 || error.status === 422) throw new ApiError(422, error.code.startsWith('DEFINITION_') ? error.code : 'MAGNUS_REJECTED', error.message);
  }
  throw new ApiError(503, 'MAGNUS_UNAVAILABLE', `Magnus could not be reached: ${error instanceof Error ? error.message.slice(0, 200) : 'unknown error'}`);
}

export function definitionRoutes(register: ReturnType<typeof createRouter>, deps: RouteDeps): void {
  const { store, magnus } = deps;

  /** An agent template version and the definition built from it. */
  const versionDefinition = async (params: Record<string, string>, lucent?: z.infer<typeof definitionDeployRequestSchema>['lucent']) => {
    const { id, kind } = requireTemplate(store, params.templateId);
    const number = /^\d{1,9}$/.test(params.version ?? '') ? Number(params.version) : NaN;
    const version = Number.isSafeInteger(number) ? store.templates.version(id, number) : undefined;
    if (!version) throw notFound('Template version');
    if (kind !== 'agent' || version.kind !== 'agent') throw new ApiError(422, 'NOT_AGENT_TEMPLATE', 'Only agent templates become agent definitions');
    try {
      return { version, ...await effectiveTemplateDefinition(store,version,lucent) };
    } catch (error) {
      if (error instanceof DefinitionError) throw definitionError(error);
      throw error;
    }
  };

  register('POST', '/templates/{templateId}/versions/{version}/definition', async (_c, { params }) => {
    const { definition, omitted } = await versionDefinition(params);
    return { body: { definition, omitted } };
  });

  register('POST', '/templates/{templateId}/versions/{version}/deploy-check', async (_c, { params, body, principal }) => {
    const input = body as z.infer<typeof definitionDeployCheckRequestSchema>;
    const actor = actorOf(principal);
    const { definition, omitted } = await versionDefinition(params,input.lucent);
    let preflight;
    try {
      preflight = await magnus.validateDefinition({ definition, nodeId: input.node_id, bindings: input.bindings, emberpath_client_key: input.emberpath_client_key },
        { person: personOf(principal) });
    } catch (error) { magnusDefinitionError(error); } finally { forgetEmberpathKey(input); }
    return { body: { definition: { name: definition.name, sha256: definition.sha256 }, omitted, preflight, ...(preflight.ok && input.profile ? { review_sha256: reviewDigest(definition,input,actor.subject ?? actor.userId) } : {}) } };
  });

  register('POST', '/templates/{templateId}/versions/{version}/deploy', async (_c, { params, body, principal, idempotencyKey }) => {
    const input = body as z.infer<typeof definitionDeployRequestSchema>;
    const actor = actorOf(principal);
    if (input.role_key && !input.project_id) throw new ApiError(422, 'PROJECT_REQUIRED', 'role_key needs project_id');
    const project = input.project_id ? requireProject(store, input.project_id) : undefined;
    if (project) requireProjectRole(deps.access, principal, project.id, 'editor');
    const { version, definition } = await versionDefinition(params,input.lucent);
    const reviewed = reviewDigest(definition, input, actor.subject ?? actor.userId);
    if (input.review_sha256 && reviewed !== input.review_sha256) {
      throw new ApiError(409, 'DEPLOY_REVIEW_STALE', 'The definition or deployment target changed. Review the target again.');
    }
    let evidence: { experiment_id: string; report_sha256: string } | undefined;
    if (input.experiment_id) {
      if (!project || !input.review_sha256 || input.role_key) throw new ApiError(422, 'CANARY_TARGET_REQUIRED', 'Choose a project, a reviewed target and an unassigned canary profile.');
      const row = store.db.prepare('SELECT definition FROM project_experiments WHERE project_id=? AND id=?').get(project.id,input.experiment_id);
      if (!row) throw notFound('Project experiment');
      const frozen = Definition.parse(JSON.parse(z.object({ definition: z.string() }).parse(row).definition));
      const turns = z.array(Turn).parse(store.db.prepare('SELECT * FROM experiment_turns WHERE experiment_id=? ORDER BY seq').all(input.experiment_id));
      const human = z.array(z.object({seq:z.number(),check_index:z.number(),passed:z.number()})).parse(store.db.prepare(
        'SELECT seq,check_index,passed FROM experiment_grades WHERE experiment_id=? AND passed IS NOT NULL').all(input.experiment_id));
      const scored = report(frozen, turns, human);
      if (frozen.request.purpose !== 'compare_revisions' || frozen.candidate.definition_sha256 !== definition.sha256 ||
        !turns.length || turns.some(t => !t.result) || scored.coverage.fully_scored !== scored.coverage.planned) {
        throw new ApiError(409, 'CANDIDATE_EVIDENCE_MISMATCH', 'Choose a fully scored revision comparison for this exact definition.');
      }
      evidence = { experiment_id: input.experiment_id, report_sha256: digest(scored) };
    }
    let accepted: { operationId: string };
    try {
      accepted = await magnus.installDefinition({ definition, nodeId: input.node_id, name: input.profile, bindings: input.bindings, apiPort: input.api_port,
        emberpath_client_key: input.emberpath_client_key }, { person: personOf(principal) });
    } catch (error) { magnusDefinitionError(error); } finally { forgetEmberpathKey(input); }
    const ref = `${input.node_id}~${input.profile}`;
    const template = version.body as AgentTemplateBody;
    const record = store.tx(() => {
      const created = store.agents.recordOperation({ id: accepted.operationId, agentRef: ref, projectId: project?.id ?? null, roleKey: input.role_key ?? null, createdBy: actor.userId });
      if (!store.agents.presentation(ref)) {
        store.agents.savePresentation({ agentRef: ref, portrait: template.avatar_preset, avatarFileId: null, displayName: template.name, updatedBy: actor.userId });
      }
      if (project) store.emit(project.id, 'agent.operation.updated', { operation: operationView(created, undefined) });
      store.record(actor, 'agent.create', { type: 'agent', id: ref }, {
        operation_id: created.id, template: { template_id: version.template_id, version: version.version },
        definition: { name: definition.name, sha256: definition.sha256 }, skills: definition.skills.length, ...(input.review_sha256 ? { review_sha256: reviewed } : {}), ...evidence,
      }, idempotencyKey);
      return created;
    });
    deps.operations.follow(record.id);
    return { status: 201, body: { ...operationView(record, undefined), kind: 'definition' as const } };
  });

  register('POST', '/templates/import-definition', async (_c, { body, principal, idempotencyKey }) => {
    const input = body as z.infer<typeof importDefinitionRequestSchema>;
    const actor = actorOf(principal);
    // The whole request, as Magnus checks it: a credential anywhere is refused before anything is parsed.
    const leaked = credentialLikePaths(input);
    if (leaked.length) throw new ApiError(422, 'DEFINITION_CONTAINS_CREDENTIAL', `Credential-like values at ${leaked.slice(0, 10).join(', ')}`, { paths: leaked.slice(0, 50) });
    const checked = await verifyAgentDefinition(input.definition);
    if (!checked.ok) throw new ApiError(422, checked.code, checked.detail, checked.paths ? { paths: checked.paths.slice(0, 50) } : undefined);
    const definition: AgentDefinition = checked.definition;

    // The template it becomes a version of: the one named, else the one it was built from when it is here.
    let target: { id: string; baseVersion: number } | undefined;
    if (input.template_id) {
      const { id, kind } = requireTemplate(store, input.template_id);
      if (kind !== 'agent') throw new ApiError(422, 'NOT_AGENT_TEMPLATE', 'A definition becomes a version of an agent template');
      if (input.base_version === undefined) throw new ApiError(400, 'VALIDATION_ERROR', 'base_version is required with template_id');
      target = { id, baseVersion: input.base_version };
    } else if (definition.source_template && store.templates.kindOf(definition.source_template.template_id) === 'agent') {
      target = { id: definition.source_template.template_id, baseVersion: input.base_version ?? definition.source_template.version };
    }

    const summary = target ? store.templates.summary(target.id)! : undefined;
    if (summary?.archived) throw new ApiError(409, 'TEMPLATE_ARCHIVED', 'Unarchive the template before adding a version');
    const latest = target ? store.templates.version(target.id, summary!.latest_version) : undefined;
    let mapped: ReturnType<typeof templateBodyFromDefinition>;
    try {
      mapped = templateBodyFromDefinition(definition, latest?.kind === 'agent' ? latest.body : undefined);
    } catch (error) {
      if (error instanceof DefinitionError) throw definitionError(error);
      throw error;
    }
    checkTemplateBody(store, 'agent', mapped.body);
    const source: SourceDefinition = { name: definition.name, sha256: definition.sha256 };
    const changelog = input.changelog ?? `Imported from the agent definition ${definition.name} (${definition.sha256.slice(0, 12)})`;
    let id: string;
    let version: number;
    try {
      ({ id, version } = store.tx(() => {
        const result = target
          ? { id: target.id, version: store.templates.addVersion('agent', target.id, { baseVersion: target.baseVersion, body: mapped.body, changelog, createdBy: actor.userId, sourceDefinition: source }) }
          : { id: store.templates.create('agent', { slug: store.templates.freeSlug('agent', mapped.body.name), source: 'user', body: mapped.body, changelog, createdBy: actor.userId, sourceDefinition: source }), version: 1 };
        if (input.retain_portable_definition) {
          store.db.prepare('INSERT INTO reviewed_portable_definitions VALUES (?,?,?)').run(result.id,result.version,JSON.stringify(definition));
        }
        store.record(actor, 'template.import-definition', { type: 'template', id: result.id },
          { version: result.version, created: !target, definition: source, ignored: mapped.ignored.length }, idempotencyKey);
        return result;
      }));
    } catch (error) {
      if (error instanceof TemplateConflictError && target) {
        throw new ApiError(409, 'VERSION_CONFLICT', error.message, { latest_version: store.templates.summary(target.id)!.latest_version });
      }
      throw error;
    }
    return { status: 201, body: { template: store.templates.detail(id), version, created: !target, source_definition: source, ignored: mapped.ignored } };
  });
}
