import { createInstallationDirectory, formatLinkAudience, type InstallationDirectory } from '@hivemagnus/hive-common/link';
import { parseJsonBytes, readBodyBounded } from '@hivemagnus/hive-common/fetch';
import { createCaFetch } from '@hivemagnus/hive-common/registry';
import { z } from 'zod';
import type { PersonToken } from '../auth/person-token.js';
import { ApiError } from '../server/errors.js';
import { HiveMemClient } from './hivemem.js';
import { ServiceTokenProvider, type ServiceTokenOptions } from './service-token.js';

const directorySnapshotMs = 10_000;
const permissionNames = new Set(['*', 'hivemem:admin:all', 'hivemem:workspaces:write']);
const accessView = z.object({ id: z.string(), permissions: z.array(z.string()).max(500) });
type DirectoryEntry = Awaited<ReturnType<InstallationDirectory['list']>>[number];

/** Endpoints and trust come only from the live Ops installation directory. Project rows store IDs. */
export class LinkedHiveMem {
  private readonly directory: InstallationDirectory;
  private readonly request: typeof fetch;
  private readonly clients = new Map<string, { origin: string; ca: string; client: HiveMemClient }>();
  private snapshot: { entries: DirectoryEntry[]; expires: number } | undefined;
  private refresh: Promise<DirectoryEntry[]> | undefined;

  constructor(private readonly directoryUrl: string, private readonly tokenOptions: ServiceTokenOptions) {
    this.request = tokenOptions.fetch ?? ((input, init) => fetch(input, init));
    const directoryToken = new ServiceTokenProvider({ ...tokenOptions, audience: 'oathweave', scope: 'iam:installations:read' });
    this.directory = createInstallationDirectory({ baseUrl: directoryUrl, token: () => directoryToken.token(), fetch: this.request });
  }

  /** Ops can start before its first Agent server is approved. Knowledge status is per project. */
  async health(): Promise<{ status: string }> {
    await this.entries();
    return { status: 'ready' };
  }

  async clientFor(id: string | undefined): Promise<HiveMemClient> {
    if (!id) throw new Error('This project has no assigned HiveMem Agent server');
    const route = (await this.entries()).find(entry => entry.id === id && entry.products.includes('hivemem') && entry.ca);
    if (!route?.ca) throw new Error('The project’s HiveMem Agent server is unavailable');
    const cached = this.clients.get(id);
    if (cached?.origin === route.origin && cached.ca === route.ca) return cached.client;
    const pinned = createCaFetch({ ca: route.ca, timeoutMs: 0 });
    const client = new HiveMemClient({
      baseUrl: new URL('/memory/', route.origin).href,
      tokens: new ServiceTokenProvider({ ...this.tokenOptions, audience: formatLinkAudience('hivemem', id) }),
      fetch: (input, init) => pinned(input, { ...init, redirect: 'error' }),
    });
    this.clients.set(id, { origin: route.origin, ca: route.ca, client });
    return client;
  }

  async authorize(id: string, person: PersonToken | undefined): Promise<void> {
    if (!await this.hasWorkspaceAccess(id, person))
      throw new ApiError(403, 'AGENT_SERVER_ACCESS_REQUIRED', 'You do not have workspace access on this Agent server');
    const server = (await this.availableServers()).find(entry => entry.id === id);
    if (!server) throw new ApiError(409, 'HIVEMEM_SERVER_UNAVAILABLE', 'Choose an active Agent server that runs HiveMem');
  }

  async available(person: PersonToken | undefined): Promise<Array<{ id: string }>> {
    const servers = await this.availableServers();
    const allowed: Array<{ id: string }> = [];
    for (let offset = 0; offset < servers.length; offset += 8) {
      const batch = servers.slice(offset, offset + 8);
      const visible = await Promise.all(batch.map(async ({ id }) => await this.hasWorkspaceAccess(id, person) ? [{ id }] : []));
      allowed.push(...visible.flat());
    }
    return allowed;
  }

  private async hasWorkspaceAccess(id: string, person: PersonToken | undefined): Promise<boolean> {
    if (!person) throw new ApiError(403, 'AGENT_SERVER_ACCESS_REQUIRED', 'Project placement requires your own Ops session');
    const endpoint = this.directoryUrl + '/installations/' + id + '/access';
    try {
      const response = await this.request(endpoint, {
        headers: { authorization: 'Bearer ' + person.reveal() }, redirect: 'error', signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if ([401, 403, 404].includes(response.status)) return false;
        throw new Error('Agent server authorization is unavailable');
      }
      const access = accessView.parse(parseJsonBytes(await readBodyBounded(response, 32 * 1024)));
      return access.id === id && access.permissions.some(permission => permissionNames.has(permission));
    } catch {
      throw new ApiError(503, 'HIVEMEM_DIRECTORY_UNAVAILABLE', 'Could not verify project placement with Ops');
    }
  }

  private async availableServers(): Promise<DirectoryEntry[]> {
    try {
      return (await this.entries()).filter(entry => entry.products.includes('hivemem') && entry.ca);
    } catch {
      throw new ApiError(503, 'HIVEMEM_DIRECTORY_UNAVAILABLE', 'Could not read the Ops Agent server directory');
    }
  }

  private entries(): Promise<DirectoryEntry[]> {
    if (this.snapshot && this.snapshot.expires > Date.now()) return Promise.resolve(this.snapshot.entries);
    this.refresh ??= this.directory.list({ status: 'active' }).then(entries => {
      const active = entries.filter(entry => entry.status === 'active');
      this.snapshot = { entries: active, expires: Date.now() + directorySnapshotMs };
      const available = new Set(active.map(entry => entry.id));
      for (const id of this.clients.keys()) if (!available.has(id)) this.clients.delete(id);
      return active;
    }).finally(() => { this.refresh = undefined; });
    return this.refresh;
  }
}
