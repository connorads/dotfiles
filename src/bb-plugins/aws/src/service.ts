import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  containerBody,
  type Broker, type ContainerCredentials, type MintResult, type SignInPrompt,
} from './broker.ts';
import { normalizeStartUrl, REGION_PATTERN, SSO_EXPIRING_SOON_MS, type AwsProfile } from './profiles.ts';

/** A thread's AWS selection. `region` overrides the profile's own region. */
export interface Choice {
  profile: string | null;
  region: string | null;
}

/** Immediate check status returned when selecting a profile for a thread. */
export type ChoiceOutcome =
  | { status: 'ok' }
  | { status: 'sign-in'; message: string }
  | { status: 'signing-in' }
  | { status: 'failed'; message: string };

export interface ProfileSnapshot {
  name: string;
  region: string | null;
  status: 'ok' | 'sign-in' | 'signing-in' | 'error';
  verified: boolean;
  error: string | null;
  signIn: SignInPrompt | null;
  ssoExpiresAt: number | null;
  credsExpiresAt: number | null;
  canSignIn: boolean;
}

/** Keep minting a profile ahead of requests for this long after its last use. */
const WARM_FOR_MS = 2 * 60 * 60_000;
/** Avoid running `granted sso-tokens expiry` more often than this unless forced after sign-in. */
const SSO_POLL_MIN_INTERVAL_MS = 15_000;

export const OFF: Choice = { profile: null, region: null };

export interface Kv {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
}

export interface ServiceDeps {
  kv: Kv;
  broker: Broker;
  profiles: () => Promise<AwsProfile[]>;
  /** Custom AWS config path when overridden in settings; empty means Granted's default. */
  awsConfigPath?: () => Promise<string>;
  /** Writes the AWS config file the thread's agent reads for its region. */
  writeRegion: (threadId: string, region: string | null) => Promise<void>;
  now?: () => number;
  log?: (message: string) => void;
  /** Called whenever visible profile or sign-in state changes. */
  onChange?: () => void;
}

export type Served =
  | { status: 200; body: ContainerCredentials }
  | { status: 401 | 403 | 404 | 503 | 502; body: { message: string } };

export interface Fetch {
  threadId: string;
  profile: string;
  at: number;
}

interface SsoTokenEntry {
  expiresAt: number | null;
  expired: boolean;
}

/**
 * Owns thread choices and per-thread tokens, and answers credential requests.
 * The token in a thread's environment is the only thing that lets a request
 * read that thread's credentials.
 */
export class AwsService {
  readonly #deps: ServiceDeps;
  readonly #now: () => number;
  /** Profiles that need an interactive sign-in, with Granted's message. */
  readonly signInNeeded = new Map<string, string>();
  /** Profiles whose last credential check failed for a non-sign-in reason (e.g. static IAM keys). */
  readonly lastError = new Map<string, string>();
  /** Profiles currently waiting on an interactive browser sign-in, with any parsed code/URL. */
  readonly signingIn = new Map<string, SignInPrompt>();
  readonly lastFetch = new Map<string, Fetch>();
  /** Active sign-ins keyed by normalised SSO start URL so sibling profiles share live code & status. */
  readonly #signingInByUrl = new Map<string, SignInPrompt>();
  /** Profiles chosen or served recently, with when. `keepWarm` mints these ahead of requests. */
  readonly #inUse = new Map<string, number>();
  readonly #verifiedNotified = new Set<string>();
  readonly #pendingSignIns = new Map<string, Promise<{ ok: true } | { ok: false; message: string }>>();
  /** Per-thread sequence number so an earlier slow save cannot overwrite a newer Off/profile choice. */
  readonly #choiceSeq = new Map<string, number>();
  /** Last loaded profile metadata so synchronous callers like `signIn` avoid an unnecessary tick. */
  #lastProfiles: AwsProfile[] | null = null;
  /** True after at least one successful `granted sso-tokens expiry --json` poll. */
  #ssoKnown = false;
  /** Keyring SSO expiry status keyed by normalised SSO start URL. */
  readonly #ssoTokens = new Map<string, SsoTokenEntry>();
  #ssoCheckedAt = 0;
  #ssoFingerprint = '';
  #ssoPollLoggedError: string | null = null;
  #pendingSsoRefresh: Promise<boolean> | null = null;

  constructor(deps: ServiceDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
  }

  #customConfig(): Promise<string | undefined> | undefined {
    if (!this.#deps.awsConfigPath) return undefined;
    return this.#deps.awsConfigPath().then(raw => raw?.trim() || undefined, () => undefined);
  }

  async #loadProfiles(): Promise<AwsProfile[]> {
    const list = await this.#deps.profiles();
    this.#lastProfiles = list;
    return list;
  }

  async choice(threadId: string): Promise<Choice> {
    return (await this.#deps.kv.get<Choice>(`choice:${threadId}`)) ?? OFF;
  }

  async setChoice(threadId: string, choice: Choice): Promise<ChoiceOutcome> {
    if (choice.region !== null && !REGION_PATTERN.test(choice.region)) throw new Error(`${choice.region} is not an AWS region name.`);
    const seq = (this.#choiceSeq.get(threadId) ?? 0) + 1;
    this.#choiceSeq.set(threadId, seq);
    const allProfiles = await this.#loadProfiles();
    const matched = choice.profile !== null ? allProfiles.find(p => p.name === choice.profile) : undefined;
    if (choice.profile !== null && !matched) {
      throw new Error(`No AWS profile named ${choice.profile}.`);
    }
    if (this.#choiceSeq.get(threadId) !== seq) return { status: 'ok' };
    const resolvedRegion = choice.region ?? matched?.region ?? null;
    // Write the region file before committing KV so a write error never reports failure after a choice took effect.
    await this.#deps.writeRegion(threadId, resolvedRegion);
    if (this.#choiceSeq.get(threadId) !== seq) return { status: 'ok' };
    await this.#deps.kv.set(`choice:${threadId}`, choice);
    this.#deps.onChange?.();
    if (!choice.profile || !matched) return { status: 'ok' };
    if (this.#activeSignInFor(matched)) return { status: 'signing-in' };
    if (matched.ssoStartUrl) {
      await this.refreshSsoExpiry();
      if (this.#choiceSeq.get(threadId) !== seq) return { status: 'ok' };
      if (this.#ssoStatusFor(matched).expired) {
        const message = `AWS SSO session for ${choice.profile} has expired. Sign in with Granted to renew.`;
        this.signInNeeded.set(choice.profile, message);
        this.#deps.onChange?.();
        return { status: 'sign-in', message };
      }
    }
    // An explicit pick or retry on an errored profile bypasses the 30s failure cache.
    if (this.lastError.has(choice.profile)) this.#deps.broker.clearFailure(choice.profile);
    const result = await this.check(choice.profile);
    if (result.ok) return { status: 'ok' };
    return result.reason === 'sign-in'
      ? { status: 'sign-in', message: result.message }
      : { status: 'failed', message: result.message };
  }

  /**
   * Refreshes SSO token expiry from Granted's keyring for all SSO profiles.
   * Skips calling Granted when no configured profile uses SSO.
   */
  async refreshSsoExpiry(force = false): Promise<boolean> {
    const profiles = await this.#loadProfiles().catch(() => [] as AwsProfile[]);
    if (!profiles.some(p => p.ssoStartUrl)) return false;

    if (!force && this.#ssoKnown && this.#now() - this.#ssoCheckedAt < SSO_POLL_MIN_INTERVAL_MS) {
      const next = this.#computeSsoFingerprint();
      if (next !== this.#ssoFingerprint) {
        this.#ssoFingerprint = next;
        this.#deps.onChange?.();
      }
      return true;
    }

    if (this.#pendingSsoRefresh) return this.#pendingSsoRefresh;

    const run = (async (): Promise<boolean> => {
      const customConfig = await this.#customConfig();
      const result = await this.#deps.broker.ssoTokenExpiries(customConfig);
      if (!result.ok) {
        if (this.#ssoPollLoggedError !== result.message) {
          this.#ssoPollLoggedError = result.message;
          this.#deps.log?.(`SSO expiry check failed: ${result.message}`);
        }
        return false;
      }
      this.#ssoPollLoggedError = null;
      this.#ssoTokens.clear();
      for (const token of result.tokens) {
        const key = normalizeStartUrl(token.startUrl);
        this.#ssoTokens.set(key, { expiresAt: token.expiresAt, expired: token.expired });
      }
      this.#ssoKnown = true;
      this.#ssoCheckedAt = this.#now();

      // Reconcile reactive sign-in flags when an SSO session is renewed externally (e.g. from a terminal).
      let clearedReactive = false;
      const unblocked: string[] = [];
      for (const profile of profiles) {
        if (!profile.ssoStartUrl) continue;
        const status = this.#ssoStatusFor(profile);
        if (!status.expired) {
          unblocked.push(profile.name);
          if (this.signInNeeded.delete(profile.name)) clearedReactive = true;
        }
      }
      if (unblocked.length > 0) this.#deps.broker.clearSignInFailures(unblocked);

      const nextFingerprint = this.#computeSsoFingerprint();
      const changed = clearedReactive || nextFingerprint !== this.#ssoFingerprint;
      this.#ssoFingerprint = nextFingerprint;
      if (changed) this.#deps.onChange?.();
      return true;
    })().finally(() => {
      this.#pendingSsoRefresh = null;
    });

    this.#pendingSsoRefresh = run;
    return run;
  }

  /** Builds the UI view of a single profile, combining SSO expiry, active sign-ins and STS state. */
  profileSnapshot(profile: AwsProfile): ProfileSnapshot {
    const signIn = this.#activeSignInFor(profile);
    const sso = this.#ssoStatusFor(profile);
    const error = this.lastError.get(profile.name) ?? null;
    const status = signIn
      ? 'signing-in' as const
      : sso.expired || this.signInNeeded.has(profile.name)
        ? 'sign-in' as const
        : error
          ? 'error' as const
          : 'ok' as const;
    return {
      name: profile.name,
      region: profile.region,
      status,
      verified: status === 'ok' && this.isVerified(profile.name),
      error,
      signIn,
      ssoExpiresAt: sso.isSso && !sso.expired ? sso.expiresAt : null,
      credsExpiresAt: this.#deps.broker.credentialsExpiresAt(profile.name),
      canSignIn: status !== 'error' && (sso.isSso || status === 'sign-in' || status === 'signing-in'),
    };
  }

  /**
   * Mints recently used profiles before the cache margin runs out and polls
   * SSO token expiry so expired sessions surface before an agent hits 503.
   */
  keepWarm() {
    void this.refreshSsoExpiry();
    const cutoff = this.#now() - WARM_FOR_MS;
    const warming = new Set<string>();
    for (const [profile, at] of this.#inUse) {
      if (at < cutoff) {
        this.#inUse.delete(profile);
        continue;
      }
      const matched = this.#lastProfiles?.find(p => p.name === profile);
      if (matched && (this.#activeSignInFor(matched) || this.#ssoStatusFor(matched).expired)) continue;
      if (!this.signingIn.has(profile)) {
        warming.add(profile);
        void this.check(profile, { markUsed: false });
      }
    }
    // Profiles no longer being warmed still drop their green dot once their cached STS token expires.
    let evicted = false;
    for (const profile of Array.from(this.#verifiedNotified)) {
      if (!warming.has(profile) && !this.#deps.broker.hasValidCredentials(profile)) {
        this.#verifiedNotified.delete(profile);
        evicted = true;
      }
    }
    if (evicted) this.#deps.onChange?.();
  }

  /** True when the broker currently holds valid cached credentials for this profile. */
  isVerified(profile: string): boolean {
    return this.#deps.broker.hasValidCredentials(profile);
  }

  /** Mints or checks a profile without opening a browser, updating `signInNeeded` and `lastError`. */
  async check(profile: string, options: { markUsed?: boolean } = {}): Promise<MintResult> {
    if (options.markUsed !== false) this.#inUse.set(profile, this.#now());
    const customConfig = await this.#customConfig();
    const result = await this.#deps.broker.get(profile, customConfig);
    this.#record(profile, result);
    return result;
  }

  #activeSignInFor(profile: AwsProfile): SignInPrompt | null {
    const direct = this.signingIn.get(profile.name);
    if (direct) return direct;
    if (profile.ssoStartUrl) {
      return this.#signingInByUrl.get(normalizeStartUrl(profile.ssoStartUrl)) ?? null;
    }
    return null;
  }

  #ssoStatusFor(profile: AwsProfile): { isSso: boolean; expired: boolean; expiresAt: number | null } {
    if (!profile.ssoStartUrl) return { isSso: false, expired: false, expiresAt: null };
    if (!this.#ssoKnown) return { isSso: true, expired: false, expiresAt: null };
    const entry = this.#ssoTokens.get(normalizeStartUrl(profile.ssoStartUrl));
    if (!entry || entry.expired || entry.expiresAt === null || entry.expiresAt <= this.#now()) {
      return { isSso: true, expired: true, expiresAt: null };
    }
    return { isSso: true, expired: false, expiresAt: entry.expiresAt };
  }

  #computeSsoFingerprint(): string {
    const now = this.#now();
    const entries = Array.from(this.#ssoTokens.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([url, entry]) => {
        if (entry.expired || entry.expiresAt === null || entry.expiresAt <= now) return `${url}:expired`;
        const soon = entry.expiresAt - now <= SSO_EXPIRING_SOON_MS ? 'soon' : 'ok';
        return `${url}:${soon}:${entry.expiresAt}`;
      });
    return `${this.#ssoKnown ? '1' : '0'}|${entries.join(',')}`;
  }

  #record(profile: string, result: MintResult) {
    const prevSignIn = this.signInNeeded.get(profile);
    const prevError = this.lastError.get(profile);
    if (result.ok) {
      const changed = prevSignIn !== undefined || prevError !== undefined || !this.#verifiedNotified.has(profile);
      this.signInNeeded.delete(profile);
      this.lastError.delete(profile);
      this.#verifiedNotified.add(profile);
      if (changed) this.#deps.onChange?.();
      return;
    }
    const wasVerified = this.#verifiedNotified.delete(profile);
    if (result.reason === 'sign-in') {
      const changed = wasVerified || prevError !== undefined || prevSignIn !== result.message;
      this.lastError.delete(profile);
      this.signInNeeded.set(profile, result.message);
      if (changed) this.#deps.onChange?.();
      return;
    }
    const changed = wasVerified || prevSignIn !== undefined || prevError !== result.message;
    this.signInNeeded.delete(profile);
    this.lastError.set(profile, result.message);
    if (changed) this.#deps.onChange?.();
  }

  /** The thread's region override, else its profile's region. */
  async region(choice: Choice): Promise<string | null> {
    if (choice.region) return choice.region;
    if (!choice.profile) return null;
    return (await this.#deps.profiles()).find(p => p.name === choice.profile)?.region ?? null;
  }

  /** The thread's token, created on first use and kept across restarts. */
  async token(threadId: string): Promise<string> {
    const key = `token:${threadId}`;
    const existing = await this.#deps.kv.get<string>(key);
    if (existing) return existing;
    const token = randomBytes(32).toString('hex');
    await this.#deps.kv.set(key, token);
    return token;
  }

  async serve(threadId: string | null, authorization: string | null): Promise<Served> {
    if (!threadId || !authorization) return { status: 401, body: { message: 'Missing thread or authorization.' } };
    const expected = await this.#deps.kv.get<string>(`token:${threadId}`);
    if (!expected || !sameSecret(expected, authorization)) return { status: 403, body: { message: 'Wrong token for this thread.' } };
    for (let attempt = 0; attempt < 2; attempt++) {
      const { profile } = await this.choice(threadId);
      if (!profile) {
        return { status: 404, body: { message: 'No AWS profile is selected for this thread. Ask the person to choose one in BB (Alt+W). Do not sign in to AWS yourself.' } };
      }
      this.#inUse.set(profile, this.#now());
      const customConfig = await this.#customConfig();
      const result = await this.#deps.broker.get(profile, customConfig);
      this.#record(profile, result);
      // Re-check the thread's choice after minting so switching to Off or another profile stops stale credentials being served.
      const latest = await this.choice(threadId);
      if (!latest.profile) {
        return { status: 404, body: { message: 'No AWS profile is selected for this thread. Ask the person to choose one in BB (Alt+W). Do not sign in to AWS yourself.' } };
      }
      if (latest.profile !== profile) continue;
      if (!result.ok) {
        this.#deps.log?.(`credentials for ${profile} failed: ${result.message}`);
        return result.reason === 'sign-in'
          ? { status: 503, body: { message: `AWS sign-in needed for ${profile}. Ask the person to sign in from BB (Alt+W). Do not sign in to AWS yourself.` } }
          : { status: 502, body: { message: `Could not get credentials for ${profile}: ${result.message}` } };
      }
      const at = this.#now();
      this.lastFetch.set(threadId, { threadId, profile, at });
      this.#deps.log?.(`served ${profile} credentials to ${threadId}`);
      return { status: 200, body: containerBody(result.credentials, at) };
    }
    return { status: 503, body: { message: 'AWS profile changed while fetching credentials. Retry the request.' } };
  }

  /** Runs Granted's interactive sign-in. Only the person starts this, from BB. */
  signIn(profile: string): Promise<{ ok: true } | { ok: false; message: string }> {
    const existingProfile = this.#pendingSignIns.get(`profile:${profile}`);
    if (existingProfile) return existingProfile;

    const cached = this.#lastProfiles?.find(p => p.name === profile);
    const runFor = (matched: AwsProfile | undefined): Promise<{ ok: true } | { ok: false; message: string }> => {
      const ssoUrlKey = matched?.ssoStartUrl ? normalizeStartUrl(matched.ssoStartUrl) : null;
      const coalesceKey = ssoUrlKey ? `sso:${ssoUrlKey}` : `profile:${profile}`;
      const existingUrl = this.#pendingSignIns.get(coalesceKey);
      if (existingUrl) return existingUrl;

      const initial: SignInPrompt = { code: null, url: null };
      this.signingIn.set(profile, initial);
      if (ssoUrlKey) this.#signingInByUrl.set(ssoUrlKey, initial);
      this.#deps.onChange?.();
      const onPrompt = (prompt: SignInPrompt) => {
        this.signingIn.set(profile, prompt);
        if (ssoUrlKey) this.#signingInByUrl.set(ssoUrlKey, prompt);
        this.#deps.onChange?.();
      };

      const execute = (async (): Promise<{ ok: true } | { ok: false; message: string }> => {
        try {
          const customConfigPending = this.#customConfig();
          const customConfig = customConfigPending ? await customConfigPending : undefined;
          if (matched?.ssoStartUrl && matched.ssoRegion) {
            const login = await this.#deps.broker.ssoLogin({
              startUrl: matched.ssoStartUrl,
              region: matched.ssoRegion,
              scopes: matched.ssoScopes,
            }, onPrompt, customConfig);
            if (!login.ok) return { ok: false, message: login.message };
            await this.refreshSsoExpiry(true);
            const minted = await this.#deps.broker.mintFresh(profile, customConfig);
            this.#record(profile, minted);
            if (!minted.ok) return { ok: false, message: minted.message };
            return { ok: true };
          }
          const result = await this.#deps.broker.signIn(profile, onPrompt, customConfig);
          if (!result.ok) return { ok: false, message: result.message };
          this.signInNeeded.delete(profile);
          this.lastError.delete(profile);
          this.#verifiedNotified.add(profile);
          if (ssoUrlKey) await this.refreshSsoExpiry(true);
          return { ok: true };
        } finally {
          this.signingIn.delete(profile);
          if (ssoUrlKey) this.#signingInByUrl.delete(ssoUrlKey);
          this.#pendingSignIns.delete(coalesceKey);
          this.#pendingSignIns.delete(`profile:${profile}`);
          this.#deps.onChange?.();
        }
      })();

      this.#pendingSignIns.set(coalesceKey, execute);
      this.#pendingSignIns.set(`profile:${profile}`, execute);
      return execute;
    };

    if (cached) return runFor(cached);

    const pending = (async () => {
      const profiles = await this.#loadProfiles().catch(() => [] as AwsProfile[]);
      return runFor(profiles.find(p => p.name === profile));
    })().finally(() => {
      // Only clear our placeholder if runFor did not replace it with a live execution.
      if (this.#pendingSignIns.get(`profile:${profile}`) === pending) {
        this.#pendingSignIns.delete(`profile:${profile}`);
      }
    });
    this.#pendingSignIns.set(`profile:${profile}`, pending);
    return pending;
  }
}

function sameSecret(expected: string, header: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(header.replace(/^Bearer\s+/i, ''));
  return a.length === b.length && timingSafeEqual(a, b);
}
