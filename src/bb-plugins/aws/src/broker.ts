import { stripVTControlCharacters } from 'node:util';
export { SSO_EXPIRING_SOON_MS } from './profiles.ts';

/** Output of `granted credential-process`, the AWS `credential_process` format. */
interface ProcessCredentials {
  Version: 1;
  AccessKeyId: string;
  SecretAccessKey: string;
  SessionToken?: string;
  Expiration?: string;
}

/** The body an AWS SDK expects from a container credentials endpoint. */
export interface ContainerCredentials {
  AccessKeyId: string;
  SecretAccessKey: string;
  Token: string;
  Expiration: string;
}

export interface Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiresAt: number;
}

export type MintResult =
  | { ok: true; credentials: Credentials }
  | { ok: false; reason: 'sign-in' | 'failed'; message: string };

export interface SignInPrompt {
  /** AWS SSO device verification code printed by Granted, e.g. `ABCD-EFGH`. */
  code: string | null;
  /** Browser verification URL printed by Granted, when available. */
  url: string | null;
}

export interface SsoTokenStatus {
  startUrl: string;
  /** Epoch ms when the SSO access token expires, or null when expired. */
  expiresAt: number | null;
  expired: boolean;
}

export type SsoExpiryResult =
  | { ok: true; tokens: SsoTokenStatus[] }
  | { ok: false; message: string };

export interface SsoLoginTarget {
  startUrl: string;
  region: string;
  scopes?: readonly string[];
}

export interface RunGrantedOptions {
  /** Called with stderr chunks while Granted is running (for example to surface a sign-in code). */
  onStderr?: (chunk: string) => void;
}

export type RunResult = { code: number | null; stdout: string; stderr: string };
/** Runs Granted with these arguments. Injected so tests use a fake. */
export type RunGranted = (args: string[], timeoutMs: number, options?: RunGrantedOptions) => Promise<RunResult>;

/**
 * Reuse cached credentials until this long before they expire. The AWS CLI
 * rejects credentials within 10 minutes of expiry, so the margin must exceed that.
 */
const REFRESH_MARGIN_MS = 20 * 60_000;
/** Ask Granted for credentials valid at least this long, so a fresh mint clears the margin. */
const GRANTED_WINDOW = '30m';
/**
 * Report at most this lifetime to the agent. An SDK caches container
 * credentials until their expiry, so a shorter one bounds how long a
 * long-running process keeps an account after the person switches.
 */
export const MAX_REPORTED_LIFETIME_MS = 30 * 60_000;
const MINT_TIMEOUT_MS = 20_000;
const SSO_EXPIRY_TIMEOUT_MS = 15_000;
/**
 * Repeat a failure without running Granted again for this long. A failed mint
 * takes seconds, and every agent call would otherwise wait for another.
 */
const FAILURE_TTL_MS = 30_000;
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;

/**
 * Mints credentials for a profile through Granted. A mint never opens a
 * browser: only `signIn` and `ssoLogin`, which the person starts from BB,
 * run interactive browser authentication.
 */
export class Broker {
  readonly #run: RunGranted;
  readonly #now: () => number;
  readonly #cache = new Map<string, Credentials>();
  readonly #pending = new Map<string, Promise<MintResult>>();
  readonly #failures = new Map<string, { result: MintResult; at: number }>();
  #lastConfigPath = '';

  constructor(run: RunGranted, now: () => number = Date.now) {
    this.#run = run;
    this.#now = now;
  }

  #syncConfigPath(awsConfigPath?: string) {
    const normalized = awsConfigPath?.trim() ?? '';
    if (normalized !== this.#lastConfigPath) {
      this.#lastConfigPath = normalized;
      this.#cache.clear();
      this.#failures.clear();
    }
    return normalized || undefined;
  }

  /** Clears any cached failure for a profile so an explicit retry runs Granted immediately. */
  clearFailure(profile: string) {
    this.#failures.delete(profile);
  }

  /** True when cached credentials exist and remain outside the refresh margin. */
  hasValidCredentials(profile: string): boolean {
    return this.credentialsExpiresAt(profile) !== null;
  }

  /** Epoch ms when cached STS credentials expire, or null if absent or inside the refresh margin. */
  credentialsExpiresAt(profile: string): number | null {
    const cached = this.#cache.get(profile);
    return cached && cached.expiresAt - REFRESH_MARGIN_MS > this.#now() ? cached.expiresAt : null;
  }

  /** Clears cached sign-in failures after an SSO renewal (in BB or in the user's terminal). */
  clearSignInFailures(profiles?: Iterable<string>) {
    if (!profiles) {
      for (const [name, failed] of this.#failures) {
        if (!failed.result.ok && failed.result.reason === 'sign-in') this.#failures.delete(name);
      }
      return;
    }
    for (const name of profiles) {
      const failed = this.#failures.get(name);
      if (failed && !failed.result.ok && failed.result.reason === 'sign-in') this.#failures.delete(name);
    }
  }

  async get(profile: string, awsConfigPath?: string): Promise<MintResult> {
    const configPath = this.#syncConfigPath(awsConfigPath);
    const cached = this.#cache.get(profile);
    if (cached && cached.expiresAt - REFRESH_MARGIN_MS > this.#now()) return { ok: true, credentials: cached };
    const failed = this.#failures.get(profile);
    if (failed && this.#now() - failed.at < FAILURE_TTL_MS) return failed.result;
    const pendingKey = `${configPath ?? ''}\0${profile}`;
    const pending = this.#pending.get(pendingKey);
    if (pending) return pending;
    const mint = this.#mint(profile, { autoLogin: false, noCache: false }, undefined, configPath)
      .finally(() => this.#pending.delete(pendingKey));
    this.#pending.set(pendingKey, mint);
    return mint;
  }

  /** Mints fresh STS credentials bypassing both in-memory and Granted's session cache, without opening a browser. */
  mintFresh(profile: string, awsConfigPath?: string): Promise<MintResult> {
    const configPath = this.#syncConfigPath(awsConfigPath);
    this.#cache.delete(profile);
    this.#failures.delete(profile);
    return this.#mint(profile, { autoLogin: false, noCache: true }, undefined, configPath);
  }

  signIn(profile: string, onPrompt?: (prompt: SignInPrompt) => void, awsConfigPath?: string): Promise<MintResult> {
    const configPath = this.#syncConfigPath(awsConfigPath);
    this.#cache.delete(profile);
    this.#failures.delete(profile);
    return this.#mint(profile, { autoLogin: true, noCache: true }, onPrompt, configPath);
  }

  /** Runs `granted sso login` directly so proactive renewal works even while STS cache is warm. */
  async ssoLogin(
    target: SsoLoginTarget,
    onPrompt?: (prompt: SignInPrompt) => void,
    awsConfigPath?: string,
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    const configPath = this.#syncConfigPath(awsConfigPath);
    const args = [
      ...(configPath ? ['--aws-config-file', configPath] : []),
      'sso', 'login', '--sso-start-url', target.startUrl, '--sso-region', target.region,
    ];
    for (const scope of target.scopes ?? []) {
      args.push('--sso-scope', scope);
    }
    const options: RunGrantedOptions | undefined = onPrompt ? promptWatcher(onPrompt) : undefined;
    let result: RunResult;
    try {
      result = await this.#run(args, SIGN_IN_TIMEOUT_MS, options);
    } catch (error) {
      return { ok: false, message: `Could not run Granted: ${describe(error)}` };
    }
    if (result.code !== 0) {
      return { ok: false, message: failure(result.stderr || result.stdout, result.code).message };
    }
    this.clearSignInFailures();
    return { ok: true };
  }

  /** Reads SSO token expiry timestamps from Granted's keyring without exposing secrets. */
  async ssoTokenExpiries(awsConfigPath?: string): Promise<SsoExpiryResult> {
    const args = [
      ...(awsConfigPath ? ['--aws-config-file', awsConfigPath] : []),
      'sso-tokens', 'expiry', '--json',
    ];
    let result: RunResult;
    try {
      result = await this.#run(args, SSO_EXPIRY_TIMEOUT_MS);
    } catch (error) {
      return { ok: false, message: `Could not check AWS SSO expiry: ${describe(error)}` };
    }
    if (result.code !== 0) {
      return { ok: false, message: failure(result.stderr || result.stdout, result.code).message };
    }
    const parsed = parseSsoExpiries(result.stdout, this.#now());
    return parsed
      ? { ok: true, tokens: parsed }
      : { ok: false, message: 'Granted returned SSO expiry data in an unknown format.' };
  }

  async #mint(
    profile: string,
    opts: { autoLogin: boolean; noCache: boolean },
    onPrompt?: (prompt: SignInPrompt) => void,
    awsConfigPath?: string,
  ): Promise<MintResult> {
    const args = [
      ...(awsConfigPath ? ['--aws-config-file', awsConfigPath] : []),
      'credential-process', '--profile', profile, '--window', GRANTED_WINDOW,
      ...(opts.noCache ? ['--no-cache'] : []),
      ...(opts.autoLogin ? ['--auto-login'] : []),
    ];
    const result = await this.#attempt(args, opts.autoLogin, onPrompt);
    if (!result.ok) {
      this.#failures.set(profile, { result, at: this.#now() });
      return result;
    }
    const parsed = result.credentials;
    // An agent could keep a long-lived IAM user key forever; only STS session credentials expire.
    if (!parsed.SessionToken) {
      const refused = { ok: false as const, reason: 'failed' as const,
        message: `${profile} returns long-lived IAM user keys. BB serves only temporary credentials: use an SSO or role profile.` };
      this.#failures.set(profile, { result: refused, at: this.#now() });
      return refused;
    }
    const credentials: Credentials = {
      accessKeyId: parsed.AccessKeyId,
      secretAccessKey: parsed.SecretAccessKey,
      sessionToken: parsed.SessionToken ?? '',
      expiresAt: parsed.Expiration ? Date.parse(parsed.Expiration) : this.#now() + MAX_REPORTED_LIFETIME_MS,
    };
    this.#failures.delete(profile);
    if (opts.autoLogin) {
      // A fresh SSO sign-in can unblock sibling profiles that share the same session.
      this.clearSignInFailures();
    }
    this.#cache.set(profile, credentials);
    return { ok: true, credentials };
  }

  async #attempt(
    args: string[],
    autoLogin: boolean,
    onPrompt?: (prompt: SignInPrompt) => void,
  ): Promise<{ ok: true; credentials: ProcessCredentials } | Extract<MintResult, { ok: false }>> {
    let result: RunResult;
    const options: RunGrantedOptions | undefined = onPrompt ? promptWatcher(onPrompt) : undefined;
    try {
      result = await this.#run(args, autoLogin ? SIGN_IN_TIMEOUT_MS : MINT_TIMEOUT_MS, options);
    } catch (error) {
      return { ok: false, reason: 'failed', message: `Could not run Granted: ${describe(error)}` };
    }
    if (result.code !== 0) return failure(result.stderr || result.stdout, result.code);
    const parsed = parseProcessCredentials(result.stdout);
    return parsed ? { ok: true, credentials: parsed } : { ok: false, reason: 'failed', message: 'Granted returned credentials in an unknown format.' };
  }
}

export function containerBody(credentials: Credentials, now: number): ContainerCredentials {
  const expiresAt = Math.min(credentials.expiresAt, now + MAX_REPORTED_LIFETIME_MS);
  return {
    AccessKeyId: credentials.accessKeyId,
    SecretAccessKey: credentials.secretAccessKey,
    Token: credentials.sessionToken,
    Expiration: new Date(expiresAt).toISOString(),
  };
}

function parseProcessCredentials(stdout: string): ProcessCredentials | null {
  try {
    const value = JSON.parse(stdout) as Partial<ProcessCredentials>;
    if (value.Version !== 1 || typeof value.AccessKeyId !== 'string' || typeof value.SecretAccessKey !== 'string') return null;
    if (value.Expiration !== undefined && Number.isNaN(Date.parse(value.Expiration))) return null;
    return value as ProcessCredentials;
  } catch {
    return null;
  }
}

interface RawSsoExpiry {
  start_urls?: unknown;
  expires_at?: unknown;
  is_expired?: unknown;
}

/** Parses `granted sso-tokens expiry --json` output (including Go's `null` for an empty keyring). */
export function parseSsoExpiries(stdout: string, now: number = Date.now()): SsoTokenStatus[] | null {
  const trimmed = stdout.trim();
  if (!trimmed || trimmed === 'null') return [];
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!Array.isArray(raw)) return null;
  const tokens: SsoTokenStatus[] = [];
  for (const item of raw as RawSsoExpiry[]) {
    if (!item || typeof item !== 'object' || typeof item.start_urls !== 'string' || !item.start_urls.trim()) return null;
    const expiredFlag = item.is_expired === true || item.expires_at === 'EXPIRED';
    if (expiredFlag) {
      tokens.push({ startUrl: item.start_urls, expiresAt: null, expired: true });
      continue;
    }
    if (typeof item.expires_at !== 'string') return null;
    const expiresAt = Date.parse(item.expires_at);
    if (Number.isNaN(expiresAt)) {
      tokens.push({ startUrl: item.start_urls, expiresAt: null, expired: true });
      continue;
    }
    tokens.push({
      startUrl: item.start_urls,
      expiresAt,
      expired: expiresAt <= now,
    });
  }
  return tokens;
}

const DEVICE_CODE = /^[A-Z0-9]{3,}-[A-Z0-9]{3,}(?:-[A-Z0-9]{3,})*$/;
const CODE_LINE = /(?:^|[\s\]])Code:\s*([A-Z0-9]{3,}-[A-Z0-9]{3,}(?:-[A-Z0-9]{3,})*)\b/;
const LINK_LINE = /(?:please open this link|open the URL):\s*(https:\/\/\S+)/i;

/** Extracts AWS SSO device code and verification URL from a single Granted output line. */
export function parseSignInPrompt(rawLine: string): { code?: string; url?: string } {
  const line = stripVTControlCharacters(rawLine).trim();
  if (!line) return {};
  const found: { code?: string; url?: string } = {};
  const linkMatch = LINK_LINE.exec(line);
  if (linkMatch) {
    try {
      const parsed = new URL(linkMatch[1]!);
      if (parsed.protocol === 'https:') {
        found.url = parsed.toString();
        const userCode = parsed.searchParams.get('user_code');
        if (userCode && DEVICE_CODE.test(userCode)) found.code = userCode;
      }
    } catch {
      // Ignore malformed URLs in log lines.
    }
  }
  const codeMatch = CODE_LINE.exec(line);
  if (codeMatch) found.code = codeMatch[1]!;
  return found;
}

function promptWatcher(onPrompt: (prompt: SignInPrompt) => void): RunGrantedOptions {
  let buffer = '';
  let current: SignInPrompt = { code: null, url: null };
  return {
    onStderr(chunk) {
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      // Keep any trailing partial line buffered so a split chunk never emits a truncated code.
      buffer = lines.pop() ?? '';
      let changed = false;
      for (const line of lines) {
        const parsed = parseSignInPrompt(line);
        if (parsed.code && parsed.code !== current.code) {
          current = { ...current, code: parsed.code };
          changed = true;
        }
        if (parsed.url && parsed.url !== current.url) {
          current = { ...current, url: parsed.url };
          changed = true;
        }
      }
      if (changed) onPrompt(current);
    },
  };
}

/**
 * Granted has no machine-readable error codes. These phrases mark an SSO or
 * session that only an interactive sign-in can renew.
 */
const SIGN_IN_PHRASES = /auto-login|sso.*(expired|login)|token.*expired|expired.*token|no valid|not logged in|re-?authenticate/i;

function failure(raw: string, code: number | null): Extract<MintResult, { ok: false }> {
  // Granted colours its output even when it is not a terminal.
  const output = stripVTControlCharacters(raw);
  const message = lastLines(output) || `Granted exited ${code === null ? 'on a signal' : `with code ${code}`} and no output.`;
  return { ok: false, reason: SIGN_IN_PHRASES.test(output) ? 'sign-in' : 'failed', message };
}

/** Granted logs progress before the error; the last lines carry the reason. */
function lastLines(text: string): string {
  return text.trim().split(/\r?\n/).slice(-3).join(' ').slice(0, 500);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
