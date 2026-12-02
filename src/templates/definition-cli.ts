import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { agentDefinitionBodySchema, credentialLikePaths, sealAgentDefinition, verifyAgentDefinition } from '@hivemagnus/magnus-contracts/agent-definition';
import { z } from 'zod';
import { verifyExecutionReceipt } from './execution-receipt.js';

export async function definitionCommand(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<unknown> {
  const [command, path, promptPath] = args;
  if (!path || !['verify','seal','smoke'].includes(command ?? '')) throw new Error('Use definition verify FILE, seal FILE, or smoke FILE PROMPT_FILE');
  const input: unknown = JSON.parse(await readFile(path, 'utf8'));
  if (credentialLikePaths(input).length) throw new Error('The definition contains credential-like text');
  const record = z.record(z.string(), z.unknown()).parse(input);
  let candidate: unknown = record;
  if (command === 'seal') {
    const { sha256: _digest, ...body } = record;
    candidate = await sealAgentDefinition(agentDefinitionBodySchema.parse(body));
  }
  const verified = await verifyAgentDefinition(candidate);
  if (!verified.ok) throw new Error(verified.code + ' ' + verified.detail);
  const d = verified.definition;
  if (command === 'seal') return d;
  if (command === 'verify') return { name: d.name, sha256: d.sha256, persona_sha256: d.persona.sha256, skills: d.skills, extensions: d.extensions };
  if (!promptPath) throw new Error('Supply a smoke prompt file');
  // A persona-only smoke cannot establish that pinned extensions or skills executed.
  if (d.runtime.package !== '@hivemagnus/ardent' || d.config.execution.backend !== 'llamacpp' || d.skills.length || d.extensions.length || d.runtime.required_capabilities.length)
    throw new Error('This local text smoke supports core llama.cpp definitions. Exercise pinned skills, extensions and additional capabilities on a managed development node.');
  const url = new URL(env.ARDENT_URL ?? '');
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) || url.username || url.password)
    throw new Error('ARDENT_URL must point at your loopback Ardent profile');
  if (!env.ARDENT_API_TOKEN) throw new Error('Set ARDENT_API_TOKEN for the local profile');
  const prompt = z.string().trim().min(1).max(16000).parse(await readFile(promptPath,'utf8'));
  const request = async (resource: string, body?: unknown): Promise<unknown> => {
    const response = await fetch(new URL('/api/v1/' + resource,url), { method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { Authorization: 'Bearer ' + env.ARDENT_API_TOKEN, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!response.ok) throw new Error('Local Ardent ' + resource + ' returned ' + response.status);
    return response.json();
  };
  const status = z.object({ version: z.string(), profile: z.string(), backend: z.literal('llamacpp'), capabilities: z.object({ evaluation: z.number().min(1) }) }).parse(await request('status'));
  const parseVersion = (value: string) => z.tuple([z.number(),z.number(),z.number()]).parse(value.split('.').map(Number));
  const [major,minor,patch] = parseVersion(status.version);
  const [neededMajor,neededMinor,neededPatch] = parseVersion(d.runtime.version);
  if (major !== neededMajor || minor < neededMinor || (minor === neededMinor && patch < neededPatch)) throw new Error('Local Ardent version is incompatible with the definition');
  const model = d.config.model.emberpath_alias ?? env.ARDENT_MODEL_BINDING;
  if (!model) throw new Error('Bind the local model using ARDENT_MODEL_BINDING');
  const seconds = Math.min(90,d.config.execution.deadline_seconds ?? 90);
  const accepted = z.object({ task_id:z.uuid() }).parse(await request('preview/tasks',{prompt,overrides:{soul:d.persona.soul_md,identity:d.persona.identity_md,
    skills_enabled:[],model,evaluation:{ input_tokens: 8000,output_tokens: 1024,seconds }}}));
  const deadline = Date.now() + (seconds + 15)*1000;
  while (Date.now() < deadline) {
    const task = z.object({state:z.string(), result:z.string().nullable()}).parse(await request('tasks/' + accepted.task_id));
    if (task.state === 'completed') {
      const raw = await request('tasks/' + accepted.task_id + '/lineage');
      const receipt = verifyExecutionReceipt(raw, { taskId: accepted.task_id, personaSha256: d.persona.sha256, model });
      if (receipt.verification !== 'verified') throw new Error(
        'Local smoke ' + accepted.task_id + ' completed with ' + receipt.verification + ' execution evidence. Inspect its model attempts.');
      return { definition_sha256: d.sha256, persona_sha256: d.persona.sha256, profile: status.profile,
        runtime: status.version, model_binding: model, task_id: accepted.task_id, answer: task.result, scope: 'isolated text smoke', execution_receipt: receipt };
    }
    if (!['running','queued'].includes(task.state)) throw new Error('Local smoke ' + accepted.task_id + ' ended ' + task.state);
    await delay(300);
  }
  throw new Error('Local smoke timed out. Inspect task ' + accepted.task_id);
}
