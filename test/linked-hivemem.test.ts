import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { silentLogger } from '../src/logger.js';
import { createService } from '../src/service.js';
import { ARDENT_STUDIO_API_PREFIX } from '../src/shared/browser.js';
import { ALL } from './helpers.js';

it('uses the appointed HiveMem for each linked project and validates the person’s placement access', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ardentstudio-linked-memory-'));
  const memoryRequests: Array<{ id: string; authorization?: string | undefined; workspace: string }> = [];
  const fixtures: Array<ReturnType<typeof createServer>> = [];
  let studio: ReturnType<typeof createService> | undefined;
  async function launch(id: string) {
    const key = join(dataDir, id + '.key');
    const pem = join(dataDir, id + '.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ed25519', '-nodes', '-days', '1', '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=DNS:localhost', '-keyout', key, '-out', pem], { stdio: 'ignore' });
    const ca = readFileSync(pem, 'utf8');
    const memory = createServer({ key: readFileSync(key), cert: ca }, (req, res) => {
      if (req.url !== '/memory/v1/workspaces' || req.method !== 'POST') {
        res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString()) as { workspace_id: string };
        memoryRequests.push({ id, authorization: req.headers.authorization, workspace: body.workspace_id });
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ workspace_id: body.workspace_id, owner_agent_id: 'ardentstudio' }));
      });
    });
    fixtures.push(memory);
    await new Promise<void>(resolve => { memory.listen(0, '127.0.0.1', resolve); });
    const address = memory.address() as { port: number };
    return { id, origin: 'https://localhost:' + address.port, ca, kind: 'agents', products: ['hivemem'], status: 'active' };
  }
  try {
    const first = await launch('agents-one');
    const second = await launch('agents-two');
    const ops = 'https://identity.example.com/api/v1';
    const sentAudiences = new Set<string>();
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.href === ops + '/oauth/token') {
        const scope = new URLSearchParams(String(init?.body));
        const audience = scope.get('audience') ?? '';
        sentAudiences.add(audience);
        return Response.json({ access_token: 'fixture-' + audience, expires_in: 300 });
      }
      if (url.pathname === '/api/v1/installations') {
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-oathweave');
        return Response.json({ data: [first, second], nextCursor: null });
      }
      if (url.pathname.endsWith('/access')) {
        const requested = url.pathname.split('/').at(-2);
        const allowed = new Headers(init?.headers).get('authorization') ===
          (requested === first.id ? 'Bearer fixture-person-one' : 'Bearer fixture-person-two');
        return allowed ? Response.json({ id: requested, permissions: ['hivemem:workspaces:write'] }) : new Response(null, { status: 404 });
      }
      throw new Error('Unexpected request');
    };
    const config = loadConfig({
      ARDENT_STUDIO_DATA: dataDir,
      OATHWEAVE_ISSUER: 'https://identity.example.com', OATHWEAVE_JWKS_URL: ops + '/oauth/jwks', OATHWEAVE_USERINFO_URL: ops + '/oauth/userinfo',
      ARDENT_STUDIO_OATHWEAVE_IDENTITIES_JSON: '[]', ARDENT_STUDIO_OATHWEAVE_TOKEN_URL: ops + '/oauth/token',
      ARDENT_STUDIO_AGENT_DIRECTORY_URL: ops, ARDENT_STUDIO_MAGNUS_URL: 'https://magnus.example.com',
      ARDENT_STUDIO_MAGNUS_CLIENT_ID: 'fixture-magnus', ARDENT_STUDIO_MAGNUS_CLIENT_SECRET: 'fixture-magnus-secret',
      ARDENT_STUDIO_HIVEMEM_CLIENT_ID: 'fixture-memory', ARDENT_STUDIO_HIVEMEM_CLIENT_SECRET: 'fixture-memory-secret',
    });
    studio = createService(config, { logger: silentLogger, fetch: fetcher, authenticate: async token => ({
      subject: token, userId: token, issuer: config.oathweave.issuer, displayName: 'Fixture operator',
      permissions: [...ALL], expiresAt: Math.floor(Date.now() / 1000) + 600,
    }) });
    const service = studio;
    const call = (path: string, person: string, target?: string) => (path !== '/projects'
      ? service.app.request(ARDENT_STUDIO_API_PREFIX + path, { headers: { authorization: 'Bearer ' + person } })
      : service.app.request(ARDENT_STUDIO_API_PREFIX + path, { method: 'POST',
        headers: { authorization: 'Bearer ' + person, 'x-idempotency-key': `fixture-${person}-${target}`, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Linked project', agent_server_id: target }) }));
    const options = await call('/projects/hivemem-servers', 'fixture-person-one');
    expect(await options.json()).toEqual({ mode: 'linked', servers: [{ id: first.id }] });
    expect((await call('/projects', 'fixture-person-one')).status).toBe(422);
    expect((await call('/projects', 'fixture-person-one', second.id)).status).toBe(403);
    expect(service.store.projects.list({ status: 'all' })).toEqual([]);
    const a = await call('/projects', 'fixture-person-one', first.id);
    const b = await call('/projects', 'fixture-person-two', second.id);
    expect([a.status, b.status]).toEqual([201, 201]);
    const aProject = await a.json() as { id: string };
    const bProject = await b.json() as { id: string };
    await vi.waitFor(() => {
      const aStored = service.store.projects.get(aProject.id)?.hivemem;
      const bStored = service.store.projects.get(bProject.id)?.hivemem;
      expect(aStored).toMatchObject({ agent_server_id: first.id, state: 'ready' });
      expect(bStored).toMatchObject({ agent_server_id: second.id, state: 'ready' });
      expect(memoryRequests).toContainEqual({ id: first.id, authorization: 'Bearer fixture-hivemem@agents-one', workspace: aStored?.workspace_id });
      expect(memoryRequests).toContainEqual({ id: second.id, authorization: 'Bearer fixture-hivemem@agents-two', workspace: bStored?.workspace_id });
      expect(memoryRequests.some(call => call.id === first.id && call.workspace === bStored?.workspace_id)).toBe(false);
    });
    expect([...sentAudiences].sort()).toEqual(['hivemem@agents-one', 'hivemem@agents-two', 'oathweave']);
  } finally {
    await studio?.stop();
    for (const fixture of fixtures) {
      fixture.closeAllConnections();
      await new Promise<void>(resolve => { fixture.close(() => resolve()); });
    }
    rmSync(dataDir, { recursive: true, force: true });
  }
});
