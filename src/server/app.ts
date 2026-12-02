import { requestContext, securityHeaders } from '@hivemagnus/hive-common/hono';
import { Hono } from 'hono';
import { ARDENT_STUDIO_API_PREFIX } from '../shared/browser.js';
import { ProjectAccess } from '../auth/project-access.js';
import type { AppDeps, RouteDeps } from './deps.js';
import type { AppEnv } from './env.js';
import { errorResponse } from './errors.js';
import { createRouter } from './routing.js';
import { auditRoutes } from './routes/audit.js';
import { agentStudioRoutes } from './routes/agent-studio.js';
import { agentRoutes } from './routes/agents.js';
import { definitionRoutes } from './routes/definitions.js';
import { fileRoutes } from './routes/files.js';
import { healthRoutes } from './routes/health.js';
import { linkRoutes } from './routes/links.js';
import { projectRoutes } from './routes/projects.js';
import { reviewRoutes } from './routes/review.js';
import { roomRoutes } from './routes/room.js';
import { streamRoutes } from './routes/stream.js';
import { teamRoutes } from './routes/team.js';
import { templateRoutes } from './routes/templates.js';
import { evaluationRoutes } from './routes/evaluations.js';
import { experimentRoutes } from './routes/experiments.js';
import { workRoutes } from './routes/work.js';
import { workflowRoutes } from './routes/workflows.js';

/** The ArdentStudio HTTP API under /api/ardentstudio/v1. */
export function createApp(input: AppDeps): Hono<AppEnv> {
  const deps: RouteDeps = { ...input, access: input.access ?? new ProjectAccess(input.store) };
  const app = new Hono<AppEnv>();
  // x-request-id (or x-hive-request-id / x-correlation-id) and W3C traceparent: read, generated
  // when absent, echoed as x-request-id, and attached to log lines written during the request.
  app.use('*', requestContext());
  // The suite baseline (nosniff, no-referrer, frame DENY), set once the handler is done, and
  // no-store unless the route chose its own cache policy.
  app.use('*', securityHeaders({ apply: 'after', headers: c => ({ 'cache-control': c.res.headers.has('cache-control') ? undefined : 'no-store' }) }));
  app.onError((error, c) => errorResponse(c, error, deps.logger));
  app.notFound(c => c.json({ error: { code: 'NOT_FOUND', message: c.req.path.startsWith(ARDENT_STUDIO_API_PREFIX) ? 'No such route' : 'Not found' } }, 404));

  const register = createRouter(app, { store: deps.store, authenticate: deps.authenticate, access: deps.access });
  healthRoutes(register, deps);
  projectRoutes(register, deps);
  fileRoutes(register, deps);
  linkRoutes(register, deps);
  templateRoutes(register, deps);
  definitionRoutes(register, deps);
  teamRoutes(register, deps);
  agentRoutes(register, deps);
  agentStudioRoutes(register, deps);
  roomRoutes(register, deps);
  workRoutes(register, deps);
  evaluationRoutes(register, deps);
  experimentRoutes(register, deps);
  workflowRoutes(register, deps);
  reviewRoutes(register, deps);
  auditRoutes(register, deps);
  streamRoutes(register, deps);
  return app;
}
