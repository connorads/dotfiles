import { readFile as fsReadFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ARTIFACT_CONNECTOR, type Artifacts } from './artifacts.ts';
import { CHROME_CONNECTOR, chromeWriteFlagReason, type ChromeBridge } from './chrome.ts';
import { ConnectorSession, HttpError, listConnectors, type Connector, type FetchLike, type Tool } from './mcp.ts';
import {
  decide, isToolOverridden, refusal,
  type Access, type ConnectorMode, type Decision, type Overrides,
} from './policy.ts';
import { applyProfileEnv, DEFAULT_PROFILE, resolveProfileLocation, type ProfileLocation } from './profile.ts';
import { CONNECTOR_SCOPE, credentialsFilePath, keychainService, needsRefresh, parseToken, type Token } from './token.ts';

export type Run = (file: string, args: string[], options: { env?: NodeJS.ProcessEnv; timeoutMs: number }) => Promise<string>;
export type ListDir = (path: string) => Promise<string[]>;
export type DirExists = (path: string) => Promise<boolean>;
export type ReadFile = (path: string) => Promise<string>;

export type Deps = {
  artifacts?: Artifacts;
  chrome?: ChromeBridge;
  run: Run;
  readFile?: ReadFile;
  platform?: NodeJS.Platform;
  listDir: ListDir;
  hasDefaultDir?: DirExists;
  fetch: FetchLike;
  now: () => number;
  /** Absolute directory holding one CLAUDE_CONFIG_DIR per named profile. */
  profilesRoot: string;
  /** Home directory holding `~/.claude` and `~/.claude.json` for the default profile. */
  homeDir: string;
  claudePath: () => string;
  user: string;
};

export class UserFacingError extends Error {}

const TTL_MS = 10 * 60_000;
// Variables that make Claude Code skip the profile's claude.ai login or its connectors.
const SCRUB = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDECODE', 'CLAUDE_CONFIG_DIR', 'ENABLE_CLAUDEAI_MCP_SERVERS'];

type Cached<T> = { value: T; at: number };

export type ToolView = {
  name: string;
  description: string;
  readOnly: boolean;
  access: Access;
  reason?: 'read-only-thread' | 'connector-off' | 'policy';
  overridden?: boolean;
  inputSchema?: Record<string, unknown>;
};

export class ConnectorService {
  readonly #tokens = new Map<string, Token>();
  readonly #refreshing = new Map<string, Promise<Token>>();
  readonly #connectors = new Map<string, Cached<Connector[]>>();
  readonly #tools = new Map<string, Cached<Tool[]>>();
  readonly #sessions = new Map<string, ConnectorSession>();

  private readonly deps: Deps;
  constructor(deps: Deps) { this.deps = deps; }

  profileLocation(profile: string): ProfileLocation {
    return resolveProfileLocation(profile, { profilesRoot: this.deps.profilesRoot, homeDir: this.deps.homeDir });
  }

  async profiles(): Promise<string[]> {
    const names = (await this.deps.listDir(this.deps.profilesRoot).catch(() => []))
      .filter(n => !n.startsWith('.') && n !== DEFAULT_PROFILE)
      .sort();
    const hasDefault = this.deps.hasDefaultDir
      ? await this.deps.hasDefaultDir(join(this.deps.homeDir, '.claude')).catch(() => false)
      : false;
    return hasDefault ? [DEFAULT_PROFILE, ...names] : names;
  }

  async #readCredentials(profile: string): Promise<Token> {
    const location = this.profileLocation(profile);
    const platform = this.deps.platform ?? process.platform;
    let raw: string;
    try {
      if (platform === 'darwin') {
        raw = await this.deps.run('/usr/bin/security',
          ['find-generic-password', '-s', keychainService(location), '-a', this.deps.user, '-w'], { timeoutMs: 10_000 });
      } else {
        const read = this.deps.readFile ?? (path => fsReadFile(path, 'utf8'));
        raw = await read(credentialsFilePath(location));
      }
    } catch {
      throw new UserFacingError(`No Claude Code login found for profile "${profile}". Sign in with Claude Code in that profile first.`);
    }
    const token = parseToken(raw);
    if (!token.scopes.includes(CONNECTOR_SCOPE))
      throw new UserFacingError(`Profile "${profile}" is signed in without claude.ai connector access (${CONNECTOR_SCOPE}). Use a full claude.ai login, not setup-token or an API key.`);
    return token;
  }

  /** Lets the unmodified Claude Code binary refresh its own login; no model request is made. */
  async #refresh(profile: string): Promise<Token> {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of SCRUB) delete env[key];
    applyProfileEnv(env, this.profileLocation(profile));
    await this.deps.run(this.deps.claudePath(), ['mcp', 'list'], { env, timeoutMs: 120_000 }).catch(() => '');
    return this.#readCredentials(profile);
  }

  async tokenInfo(profile: string, force = false): Promise<Token> {
    const now = this.deps.now();
    const cached = this.#tokens.get(profile);
    if (!force && cached && !needsRefresh(cached, now)) return cached;
    let pending = this.#refreshing.get(profile);
    if (!pending) {
      pending = (async () => {
        let token = await this.#readCredentials(profile);
        if (force || needsRefresh(token, this.deps.now())) token = await this.#refresh(profile);
        if (token.expiresAt <= this.deps.now())
          throw new UserFacingError(`The "${profile}" login has expired and Claude Code did not renew it. Open Claude Code in that profile once.`);
        this.#tokens.set(profile, token);
        return token;
      })().finally(() => this.#refreshing.delete(profile));
      this.#refreshing.set(profile, pending);
    }
    return pending;
  }

  async token(profile: string, force = false): Promise<string> {
    return (await this.tokenInfo(profile, force)).accessToken;
  }

  /** Retries once with a renewed token on 401. Safe: a 401 means nothing ran. */
  async authed<T>(profile: string, run: () => Promise<T>): Promise<T> {
    try { return await run(); } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 401) throw error;
      await this.tokenInfo(profile, true);
      return run();
    }
  }

  async #authed<T>(profile: string, run: () => Promise<T>): Promise<T> {
    return this.authed(profile, run);
  }

  async connectors(profile: string, signal?: AbortSignal): Promise<Connector[]> {
    const hit = this.#connectors.get(profile);
    if (hit && this.deps.now() - hit.at < TTL_MS) return hit.value;
    const value = await this.#authed(profile, async () => listConnectors(this.deps.fetch, await this.token(profile), signal));
    if (this.deps.artifacts) value.push(ARTIFACT_CONNECTOR);
    if (this.deps.chrome) value.push(CHROME_CONNECTOR);
    this.#connectors.set(profile, { value, at: this.deps.now() });
    return value;
  }

  async connector(profile: string, nameOrId: string, signal?: AbortSignal): Promise<Connector> {
    const wanted = nameOrId.trim().toLowerCase();
    if (this.deps.artifacts && (wanted === ARTIFACT_CONNECTOR.id || wanted === ARTIFACT_CONNECTOR.name.toLowerCase()))
      return ARTIFACT_CONNECTOR;
    if (this.deps.chrome && (wanted === CHROME_CONNECTOR.id || wanted === CHROME_CONNECTOR.name.toLowerCase()))
      return CHROME_CONNECTOR;
    const all = await this.connectors(profile, signal);
    const found = all.find(c => c.id === nameOrId || c.name.toLowerCase() === wanted);
    if (!found) throw new UserFacingError(`No connector "${nameOrId}" in profile "${profile}". Available: ${all.map(c => c.name).join(', ')}.`);
    return found;
  }

  #session(profile: string, connector: Connector): ConnectorSession {
    const key = `${profile}\u0000${connector.id}`;
    let session = this.#sessions.get(key);
    if (!session) {
      session = new ConnectorSession(this.deps.fetch, connector.id, () => this.token(profile));
      this.#sessions.set(key, session);
    }
    return session;
  }

  async tools(profile: string, connector: Connector, signal?: AbortSignal): Promise<Tool[]> {
    const key = `${profile}\u0000${connector.id}`;
    const hit = this.#tools.get(key);
    if (hit && this.deps.now() - hit.at < TTL_MS) return hit.value;
    const value = connector.id === ARTIFACT_CONNECTOR.id && this.deps.artifacts
      ? await this.deps.artifacts.tools(profile, signal)
      : connector.id === CHROME_CONNECTOR.id && this.deps.chrome
        ? await this.deps.chrome.tools(profile, signal)
        : await this.#authed(profile, () => this.#session(profile, connector).listTools(signal));
    this.#tools.set(key, { value, at: this.deps.now() });
    return value;
  }

  async toolViews({ profile, connector, overrides, mode, threadGrants, readOnly, withSchema, signal }: {
    profile: string;
    connector: Connector;
    overrides: Overrides;
    mode?: ConnectorMode;
    threadGrants?: ReadonlySet<string>;
    readOnly: boolean;
    withSchema: boolean;
    signal?: AbortSignal;
  }): Promise<ToolView[]> {
    return (await this.tools(profile, connector, signal)).map(t => {
      const decision = decide(connector.name, t, overrides, { readOnly, mode, threadGrants });
      return {
        name: t.name,
        description: (t.description ?? '').slice(0, 300),
        readOnly: t.annotations?.readOnlyHint === true,
        access: decision.access,
        ...(decision.access !== 'allow' ? { reason: decision.reason } : {}),
        overridden: isToolOverridden(connector.name, t.name, overrides),
        ...(withSchema && t.inputSchema ? { inputSchema: t.inputSchema } : {}),
      };
    });
  }

  async resolveTool(profile: string, connectorName: string, toolName: string, signal?: AbortSignal): Promise<{ connector: Connector; tool: Tool }> {
    const connector = await this.connector(profile, connectorName, signal);
    const tool = (await this.tools(profile, connector, signal)).find(t => t.name === toolName);
    if (!tool) throw new UserFacingError(`${connector.name} has no tool "${toolName}". Call claude_connectors_list with this connector to see its tools.`);
    return { connector, tool };
  }

  async executeTool({ profile, connector, tool, args, readOnly, cwd, signal }: {
    profile: string;
    connector: Connector;
    tool: Tool;
    args: Record<string, unknown>;
    readOnly: boolean;
    cwd?: string;
    signal?: AbortSignal;
  }): Promise<unknown> {
    if (connector.id === ARTIFACT_CONNECTOR.id && this.deps.artifacts)
      return this.deps.artifacts.call({ profile, tool: tool.name, args, cwd, signal });
    if (connector.id === CHROME_CONNECTOR.id && this.deps.chrome) {
      if (readOnly) {
        const blocked = chromeWriteFlagReason(tool.name, args);
        if (blocked) throw new UserFacingError(blocked);
      }
      return this.deps.chrome.call({ profile, tool: tool.name, args, signal });
    }
    return this.#authed(profile, () => this.#session(profile, connector).callTool(tool.name, args, signal));
  }

  async call({ profile, connector: connectorName, tool: toolName, args, overrides, mode, threadGrants, readOnly, cwd, signal, onAsk }: {
    profile: string;
    connector: string;
    tool: string;
    args: Record<string, unknown>;
    overrides: Overrides;
    mode?: ConnectorMode;
    threadGrants?: ReadonlySet<string>;
    readOnly: boolean;
    cwd?: string;
    signal?: AbortSignal;
    onAsk?: (info: { connector: Connector; tool: Tool; decision: Extract<Decision, { access: 'ask' }> }) => Promise<boolean>;
  }): Promise<unknown> {
    const { connector, tool } = await this.resolveTool(profile, connectorName, toolName, signal);
    const decision = decide(connector.name, tool, overrides, { readOnly, mode, threadGrants });
    if (decision.access === 'off') throw new UserFacingError(refusal(connector.name, toolName, decision.reason));
    if (decision.access === 'ask') {
      const approved = onAsk ? await onAsk({ connector, tool, decision }) : false;
      if (!approved) throw new UserFacingError(`${connector.name}/${toolName} requires user approval.`);
    }
    return this.executeTool({ profile, connector, tool, args, readOnly, cwd, signal });
  }
}
