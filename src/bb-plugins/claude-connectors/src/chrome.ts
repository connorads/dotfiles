import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { tmpdir } from 'node:os';
import { createInterface, type Interface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { z } from 'zod';
import { toolSchema, type Tool } from './mcp.ts';
import { applyProfileEnv, type ProfileLocation } from './profile.ts';

export const CHROME_CONNECTOR = { id: 'native-chrome', name: 'Claude in Chrome' };

/** Inspection tools that do not click, type, navigate, execute page JS, or prompt Chrome. */
export const READ_ONLY_CHROME_TOOLS = new Set([
  'list_connected_browsers',
  'tabs_context_mcp',
  'read_page',
  'find',
  'get_page_text',
  'read_console_messages',
  'read_network_requests',
]);

/** Mutating flags on otherwise read-only Chrome tools, blocked on inherited read-only threads. */
export function chromeWriteFlagReason(tool: string, args: Record<string, unknown>): string | null {
  if (tool === 'tabs_context_mcp' && args.createIfEmpty === true)
    return 'Claude in Chrome/tabs_context_mcp with createIfEmpty: true creates a tab group. This thread has read-only access from the thread that started it.';
  if ((tool === 'read_console_messages' || tool === 'read_network_requests') && args.clear === true)
    return `Claude in Chrome/${tool} with clear: true clears browser buffers. This thread has read-only access from the thread that started it.`;
  return null;
}

const DEFAULT_TIMEOUT_MS = 150_000;
const DEFAULT_IDLE_MS = 10 * 60_000;
const MAX_LINE_BYTES = 16 * 1024 * 1024;
const SCRUB = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDECODE',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'];

const replySchema = z.object({
  id: z.number(),
  result: z.unknown().optional(),
  error: z.object({ message: z.string() }).passthrough().optional(),
});

export type ChromeCall = { profile: string; tool: string; args: Record<string, unknown>; signal?: AbortSignal };
export type ChromeBridge = {
  tools: (profile: string, signal?: AbortSignal) => Promise<Tool[]>;
  call: (request: ChromeCall) => Promise<unknown>;
  close?: () => Promise<void>;
};

type Launch = {
  executable: () => string;
  profileLocation: (profile: string) => ProfileLocation;
  timeoutMs?: number;
  idleMs?: number;
};

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
};

class ChromeSession {
  readonly executable: string;
  readonly #child: ChildProcessByStdio<Writable, Readable, null>;
  readonly #lines: Interface;
  readonly #pending = new Map<number, Pending>();
  readonly #closed: Promise<void>;
  readonly #onExit: () => void;
  readonly #timeoutMs: number;
  readonly #idleMs: number;
  #nextId = 1;
  #ready: Promise<void> | null = null;
  #idleTimer: ReturnType<typeof setTimeout> | null = null;
  #ended = false;

  constructor(opts: { executable: string; location: ProfileLocation; timeoutMs: number; idleMs: number; onExit: () => void }) {
    this.executable = opts.executable;
    this.#timeoutMs = opts.timeoutMs;
    this.#idleMs = opts.idleMs;
    this.#onExit = opts.onExit;

    const env: NodeJS.ProcessEnv = { ...process.env, ENABLE_CLAUDEAI_MCP_SERVERS: 'false' };
    for (const key of SCRUB) delete env[key];
    applyProfileEnv(env, opts.location);

    this.#child = spawn(opts.executable, ['--claude-in-chrome-mcp'], {
      cwd: tmpdir(),
      env,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    this.#lines = createInterface({ input: this.#child.stdout });
    this.#closed = new Promise<void>(resolve => { this.#child.once('close', () => resolve()); });

    this.#child.on('error', () => this.#terminateAll(new Error('Claude in Chrome process failed to start.')));
    this.#child.stdin.on('error', () => this.#terminateAll(new Error('Claude in Chrome input closed.')));
    this.#child.on('exit', () => this.#terminateAll(new Error('Claude in Chrome exited before replying.')));
    this.#lines.on('line', line => this.#handleLine(line));
  }

  get alive(): boolean { return !this.#ended && this.#child.exitCode === null; }

  #handleLine(line: string) {
    if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
      this.#terminateAll(new Error('Claude in Chrome reply exceeded 16 MiB.'));
      void this.close();
      return;
    }
    let raw: unknown;
    try { raw = JSON.parse(line); } catch { return; }
    const parsed = replySchema.safeParse(raw);
    if (!parsed.success) return;
    const pending = this.#pending.get(parsed.data.id);
    if (!pending) return;
    this.#pending.delete(parsed.data.id);
    pending.cleanup();
    this.#armIdle();
    if (parsed.data.error) pending.reject(new Error(`Claude in Chrome request failed: ${parsed.data.error.message}`));
    else pending.resolve(parsed.data.result);
  }

  #send(message: Record<string, unknown>) {
    if (this.#ended || this.#child.stdin.destroyed) throw new Error('Claude in Chrome session is closed.');
    this.#child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  #clearIdle() {
    if (this.#idleTimer) { clearTimeout(this.#idleTimer); this.#idleTimer = null; }
  }

  #armIdle() {
    this.#clearIdle();
    if (this.#ended || this.#pending.size > 0 || this.#idleMs <= 0) return;
    this.#idleTimer = setTimeout(() => { void this.close(); }, this.#idleMs);
    this.#idleTimer.unref?.();
  }

  #terminateAll(error: Error) {
    if (this.#ended) return;
    this.#ended = true;
    this.#clearIdle();
    this.#lines.close();
    this.#onExit();
    for (const pending of this.#pending.values()) {
      pending.cleanup();
      pending.reject(error);
    }
    this.#pending.clear();
  }

  #rawRequest(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    if (this.#ended) return Promise.reject(new Error('Claude in Chrome session is closed.'));
    if (signal?.aborted) return Promise.reject(new Error('Claude in Chrome request was cancelled.'));

    this.#clearIdle();
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const cancel = (reason: string) => {
        const entry = this.#pending.get(id);
        if (!entry) return;
        this.#pending.delete(id);
        entry.cleanup();
        try { this.#send({ method: 'notifications/cancelled', params: { requestId: id, reason } }); } catch {}
        this.#armIdle();
        reject(new Error(reason));
      };
      const timer = setTimeout(() => cancel('Claude in Chrome request timed out.'), this.#timeoutMs);
      timer.unref?.();
      const onAbort = () => cancel('Claude in Chrome request was cancelled.');
      signal?.addEventListener('abort', onAbort, { once: true });
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      this.#pending.set(id, { resolve, reject, cleanup });
      try {
        this.#send({ id, method, params });
      } catch (error) {
        this.#pending.delete(id);
        cleanup();
        this.#armIdle();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  #initialise(signal?: AbortSignal): Promise<void> {
    this.#ready ??= (async () => {
      await this.#rawRequest('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'bb-claude-connectors', version: '0.1.0' },
      }, signal);
      this.#send({ method: 'notifications/initialized' });
    })().catch((error: unknown) => {
      this.#ready = null;
      void this.close();
      throw error;
    });
    return this.#ready;
  }

  async request(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    await this.#initialise(signal);
    return this.#rawRequest(method, params, signal);
  }

  async close(): Promise<void> {
    this.#terminateAll(new Error('Claude in Chrome session was closed.'));
    this.#child.stdin.destroy();
    if (this.#child.exitCode === null) this.#child.kill();
    const forceKill = setTimeout(() => { if (this.#child.exitCode === null) this.#child.kill('SIGKILL'); }, 1000);
    forceKill.unref?.();
    try { await this.#closed; } finally { clearTimeout(forceKill); }
  }
}

/**
 * Persistent stdio MCP bridge to Claude Code's built-in `--claude-in-chrome-mcp` server.
 * One process per profile keeps Chrome tab-group context and browser selection across calls.
 */
export class NativeChrome implements ChromeBridge {
  readonly #sessions = new Map<string, ChromeSession>();
  private readonly launch: Launch;

  constructor(launch: Launch) { this.launch = launch; }

  #session(profile: string): ChromeSession {
    const executable = this.launch.executable();
    const existing = this.#sessions.get(profile);
    if (existing && existing.alive && existing.executable === executable) return existing;
    if (existing) {
      this.#sessions.delete(profile);
      void existing.close();
    }
    const session = new ChromeSession({
      executable,
      location: this.launch.profileLocation(profile),
      timeoutMs: this.launch.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      idleMs: this.launch.idleMs ?? DEFAULT_IDLE_MS,
      onExit: () => { if (this.#sessions.get(profile) === session) this.#sessions.delete(profile); },
    });
    this.#sessions.set(profile, session);
    return session;
  }

  async tools(profile: string, signal?: AbortSignal): Promise<Tool[]> {
    const reply = await this.#session(profile).request('tools/list', {}, signal);
    return z.object({ tools: z.array(toolSchema) }).parse(reply).tools.map(tool => ({
      ...tool,
      annotations: { ...tool.annotations, readOnlyHint: READ_ONLY_CHROME_TOOLS.has(tool.name) },
    }));
  }

  async call({ profile, tool, args, signal }: ChromeCall): Promise<unknown> {
    return this.#session(profile).request('tools/call', { name: tool, arguments: args }, signal);
  }

  async close(): Promise<void> {
    const sessions = [...this.#sessions.values()];
    this.#sessions.clear();
    await Promise.allSettled(sessions.map(session => session.close()));
  }
}
