import { spawn } from 'node:child_process';
import { mkdtemp, realpath, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { toolSchema, type Tool } from './mcp.ts';
import { applyProfileEnv, type ProfileLocation } from './profile.ts';

export const ARTIFACT_CONNECTOR = { id: 'native-artifacts', name: 'Claude Code Artifacts' };
const NAMES = new Set(['Artifact', 'ArtifactComments', 'ArtifactData']);
const replySchema = z.object({
  id: z.number(), result: z.unknown().optional(), error: z.object({ message: z.string() }).optional(),
});
export type ArtifactCall = { profile: string; tool: string; args: Record<string, unknown>; cwd?: string; signal?: AbortSignal };
export type Artifacts = {
  tools: (profile: string, signal?: AbortSignal) => Promise<Tool[]>;
  call: (request: ArtifactCall) => Promise<unknown>;
};
type Launch = { executable: () => string; profileLocation: (profile: string) => ProfileLocation };

function isWithinDir(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * `claude mcp serve` runs without interactive permission hooks, so `Artifact`'s `root` parameter
 * always fails its approval-snapshot check. Fold an in-workspace `root` into the child's `cwd`
 * and omit `root` from the forwarded arguments so multi-file publishes work.
 */
async function prepareArtifactCall(
  tool: string,
  args: Record<string, unknown>,
  workspaceCwd: string | undefined,
): Promise<{ cwd?: string; args: Record<string, unknown> }> {
  if (tool !== 'Artifact' || typeof args.root !== 'string' || args.root.trim().length === 0 || !workspaceCwd) {
    return { cwd: workspaceCwd, args };
  }
  const realWorkspace = await realpath(workspaceCwd);
  const candidate = resolve(realWorkspace, args.root);
  let realRoot: string;
  try {
    realRoot = await realpath(candidate);
    const info = await stat(realRoot);
    if (!info.isDirectory()) throw new Error('not a directory');
  } catch {
    throw new Error(`Artifact root "${args.root}" must be an existing directory inside the thread's workspace ("${workspaceCwd}").`);
  }
  if (!isWithinDir(realWorkspace, realRoot)) {
    throw new Error(`Artifact root "${args.root}" must be an existing directory inside the thread's workspace ("${workspaceCwd}").`);
  }

  const forwarded: Record<string, unknown> = { ...args };
  delete forwarded.root;
  if (typeof forwarded.file_path === 'string' && !isAbsolute(forwarded.file_path) && forwarded.files !== undefined && !forwarded.type_url) {
    const fromWorkspace = resolve(realWorkspace, forwarded.file_path);
    const existsInWorkspace = await stat(fromWorkspace).then(s => s.isFile(), () => false);
    if (existsInWorkspace) forwarded.file_path = fromWorkspace;
  }
  return { cwd: realRoot, args: forwarded };
}

/** Native Claude Code owns authentication. This transport never reads its credentials. */
export class NativeArtifacts implements Artifacts {
  private readonly launch: Launch;
  constructor(launch: Launch) { this.launch = launch; }

  async #request(request: { profile: string; method: string; params: Record<string, unknown>; cwd?: string; signal?: AbortSignal }): Promise<unknown> {
    request.signal?.throwIfAborted();
    const cwd = request.cwd ?? await mkdtemp(join(tmpdir(), 'bb-artifacts-'));
    const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CODE_ARTIFACT: '1', ENABLE_CLAUDEAI_MCP_SERVERS: 'false' };
    for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDECODE',
      'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) delete env[key];
    applyProfileEnv(env, this.launch.profileLocation(request.profile));
    const signal = AbortSignal.any([request.signal ?? new AbortController().signal, AbortSignal.timeout(120_000)]);
    const child = spawn(this.launch.executable(), ['mcp', 'serve'], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'], signal });
    const closed = new Promise<void>(resolve => { child.once('close', () => resolve()); });
    const lines = createInterface({ input: child.stdout });
    try {
      return await new Promise((resolve, reject) => {
        let bytes = 0;
        const send = (message: Record<string, unknown>) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
        child.on('error', () => reject(new Error('Claude Code artefact process failed or was cancelled.')));
        child.stdin.on('error', () => reject(new Error('Claude Code artefact input closed.')));
        child.on('exit', () => reject(new Error('Claude Code exited before replying to the artefact request.')));
        lines.on('line', line => {
          bytes += Buffer.byteLength(line);
          if (bytes > 4 * 1024 * 1024) { reject(new Error('Claude Code artefact reply exceeded 4 MiB.')); return; }
          try {
            const parsed = replySchema.safeParse(JSON.parse(line));
            if (!parsed.success) return;
            const reply = parsed.data;
            if (reply.error) { reject(new Error(`Claude Code artefact request failed: ${reply.error.message}`)); return; }
            if (reply.id === 1) {
              send({ method: 'notifications/initialized' });
              send({ id: 2, method: request.method, params: request.params });
            } else if (reply.id === 2) resolve(reply.result);
          } catch { reject(new Error('Claude Code returned an invalid artefact reply.')); }
        });
        send({ id: 1, method: 'initialize', params: {
          protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'bb-claude-connectors', version: '0.1.0' },
        } });
      });
    } finally {
      lines.close();
      child.stdin.destroy();
      if (child.exitCode === null) child.kill();
      const forceKill = setTimeout(() => child.kill('SIGKILL'), 1000);
      try { await closed; } finally { clearTimeout(forceKill); }
    }
  }

  async tools(profile: string, signal?: AbortSignal): Promise<Tool[]> {
    const reply = await this.#request({ profile, method: 'tools/list', params: {}, signal });
    return z.object({ tools: z.array(toolSchema) }).parse(reply).tools
      .filter(tool => NAMES.has(tool.name))
      // Each native tool combines read and write actions. None is read-only.
      .map(tool => ({ ...tool, annotations: { ...tool.annotations, readOnlyHint: false } }));
  }

  async call({ profile, tool, args, cwd, signal }: ArtifactCall): Promise<unknown> {
    if (!NAMES.has(tool)) throw new Error('Only Claude Code artefact tools are available through this connector.');
    const prepared = await prepareArtifactCall(tool, args, cwd);
    return this.#request({ profile, method: 'tools/call', params: { name: tool, arguments: prepared.args }, cwd: prepared.cwd, signal });
  }
}
