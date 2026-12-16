import type { CallDurability, CallStatus, PermissionMode, RunStatus } from '../contracts.ts';

/**
 * Pure functional core for code mode.
 * No I/O, no Effect, no BB SDK. Time is always passed in explicitly.
 */

// ---------------------------------------------------------------------------
// Permission modes
// ---------------------------------------------------------------------------

export const PERMISSION_RANK: Readonly<Record<PermissionMode, number>> = {
  'accept-edits': 0,
  auto: 1,
  full: 2,
};

export type PermissionClamp =
  | { readonly kind: 'allowed'; readonly mode: PermissionMode; readonly clampedFull: boolean }
  | { readonly kind: 'rejected'; readonly reason: string };

/**
 * Resolves a worker permission mode against the origin thread and provider support.
 * Never escalates above the origin, except `auto` adapting to `full` for providers without `auto`.
 */
export function clampPermissionMode(args: {
  readonly requested?: PermissionMode;
  readonly origin: PermissionMode;
  readonly supported: ReadonlyArray<PermissionMode>;
  readonly providerId: string;
}): PermissionClamp {
  const { origin, supported, providerId } = args;
  const requested = args.requested ?? origin;
  if (PERMISSION_RANK[requested] > PERMISSION_RANK[origin]) {
    return {
      kind: 'rejected',
      reason: `Permission mode '${requested}' exceeds the origin thread's '${origin}'.`,
    };
  }
  if (supported.includes(requested)) {
    return { kind: 'allowed', mode: requested, clampedFull: false };
  }
  if (requested === 'auto' && (origin === 'auto' || origin === 'full') && supported.includes('full')) {
    return { kind: 'allowed', mode: 'full', clampedFull: true };
  }
  const offered = supported.length === 0 ? 'none' : supported.join(', ');
  return {
    kind: 'rejected',
    reason: `Provider '${providerId}' does not support permission mode '${requested}' (supports: ${offered}).`,
  };
}

// ---------------------------------------------------------------------------
// Model specs
// ---------------------------------------------------------------------------

export interface ModelSpec {
  readonly providerId?: string;
  readonly model?: string;
  readonly reasoningLevel?: string;
}

/**
 * Parses `provider/model#effort` and its partial forms.
 * Splits on the first `/` and the last `#`. Empty segments are omitted.
 */
export function parseModelSpec(raw: string, aliases?: Record<string, string>): ModelSpec {
  const trimmed = raw.trim();
  const alias =
    aliases !== undefined && Object.hasOwn(aliases, trimmed) ? aliases[trimmed] : undefined;
  const source = (alias ?? trimmed).trim();

  let rest = source;
  let reasoningLevel: string | undefined;
  const hash = rest.lastIndexOf('#');
  if (hash >= 0) {
    reasoningLevel = nonEmpty(rest.slice(hash + 1));
    rest = rest.slice(0, hash);
  }

  let providerId: string | undefined;
  let model: string | undefined;
  const slash = rest.indexOf('/');
  if (slash >= 0) {
    providerId = nonEmpty(rest.slice(0, slash));
    model = nonEmpty(rest.slice(slash + 1));
  } else {
    model = nonEmpty(rest);
  }

  return {
    ...(providerId !== undefined ? { providerId } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(reasoningLevel !== undefined ? { reasoningLevel } : {}),
  };
}

const nonEmpty = (segment: string): string | undefined => {
  const t = segment.trim();
  return t === '' ? undefined : t;
};

// ---------------------------------------------------------------------------
// File ownership
// ---------------------------------------------------------------------------

const GLOB_CHARS = /[*?[{]/;

/** Strips leading `./` and trailing `/`, and collapses duplicate slashes. */
export function normaliseOwnedPath(path: string): string {
  let p = path.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  while (p.startsWith('./')) p = p.slice(2);
  if (p === '.') p = '';
  while (p.endsWith('/')) p = p.slice(0, -1);
  return p;
}

/** The literal directory or file prefix a pattern can touch. Empty means the whole tree. */
const ownedBase = (pattern: string): string => {
  const p = normaliseOwnedPath(pattern);
  const glob = p.search(GLOB_CHARS);
  if (glob < 0) return p;
  const head = p.slice(0, glob);
  const lastSlash = head.lastIndexOf('/');
  return lastSlash < 0 ? '' : head.slice(0, lastSlash);
};

const basesOverlap = (a: string, b: string): boolean =>
  a === '' || b === '' || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

/** Conservative overlap check. Over-reporting a conflict is safer than missing one. */
export function ownedPatternsOverlap(a: string, b: string): boolean {
  return basesOverlap(ownedBase(a), ownedBase(b));
}

export type OwnershipCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly conflicting: string[]; readonly ownerLabel: string };

/**
 * Finds the first active claim that overlaps the requested paths.
 * `conflicting` lists the active owner's overlapping patterns.
 */
export function checkOwnershipConflict(
  activeClaims: ReadonlyArray<{ readonly ownerLabel: string; readonly owns: ReadonlyArray<string> }>,
  requestedOwns: ReadonlyArray<string>,
): OwnershipCheck {
  for (const claim of activeClaims) {
    const conflicting = claim.owns.filter((owned) =>
      requestedOwns.some((requested) => ownedPatternsOverlap(owned, requested)),
    );
    if (conflicting.length > 0) return { ok: false, conflicting, ownerLabel: claim.ownerLabel };
  }
  return { ok: true };
}

const globToRegExp = (pattern: string): RegExp => {
  let out = '';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 3;
        } else {
          out += '.*';
          i += 2;
        }
      } else {
        out += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      out += '[^/]';
      i += 1;
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  return new RegExp(`^${out}$`);
};

/** True when `file` is covered by a declared ownership pattern. */
export function ownsFile(pattern: string, file: string): boolean {
  const p = normaliseOwnedPath(pattern);
  const f = normaliseOwnedPath(file);
  if (p === '') return true;
  if (!GLOB_CHARS.test(p)) return f === p || f.startsWith(`${p}/`);
  return globToRegExp(p).test(f);
}

/** Lists changed files that no declared ownership pattern covers. */
export function auditOwnershipDiff(
  declaredOwns: ReadonlyArray<string>,
  changedFiles: ReadonlyArray<string>,
): { violations: string[] } {
  const violations = changedFiles.filter(
    (file) => !declaredOwns.some((pattern) => ownsFile(pattern, file)),
  );
  return { violations };
}

// ---------------------------------------------------------------------------
// Circuit breaker per (provider, model)
// ---------------------------------------------------------------------------

export type BreakerState = Readonly<Record<string, { readonly resetAtMs: number; readonly reason: string }>>;

export const DEFAULT_BREAKER_COOLDOWN_MS = 60_000;

/** Collision-free key. Separator-based keys would let `a/b` + `c` collide with `a` + `b/c`. */
export function breakerKey(providerId: string, model: string): string {
  return JSON.stringify([providerId, model]);
}

export function isBreakerOpen(
  state: BreakerState,
  providerId: string,
  model: string,
  nowMs: number,
): { open: false } | { open: true; resetAtMs: number; reason: string } {
  const key = breakerKey(providerId, model);
  const entry = Object.hasOwn(state, key) ? state[key] : undefined;
  if (entry === undefined || nowMs >= entry.resetAtMs) return { open: false };
  return { open: true, resetAtMs: entry.resetAtMs, reason: entry.reason };
}

/**
 * Trips the breaker for one (provider, model) pair.
 * Keeps the later reset when already open and prunes expired entries.
 */
export function recordRateLimit(
  state: BreakerState,
  args: {
    readonly providerId: string;
    readonly model: string;
    readonly nowMs: number;
    readonly resetAtMs: number | null;
    readonly reason: string;
    readonly defaultCooldownMs?: number;
  },
): BreakerState {
  const next: Record<string, { resetAtMs: number; reason: string }> = {};
  for (const [key, entry] of Object.entries(state)) {
    if (args.nowMs < entry.resetAtMs) next[key] = entry;
  }
  const key = breakerKey(args.providerId, args.model);
  const resetAtMs = args.resetAtMs ?? args.nowMs + (args.defaultCooldownMs ?? DEFAULT_BREAKER_COOLDOWN_MS);
  const existing = next[key];
  if (existing === undefined || resetAtMs >= existing.resetAtMs) {
    next[key] = { resetAtMs, reason: args.reason };
  }
  return next;
}

// ---------------------------------------------------------------------------
// Input heredocs
// ---------------------------------------------------------------------------

const INPUT_HEADER = /^\s*\/\/\s*@input:\s*([A-Za-z_$][\w$-]*)\s*<<\s*(['"]?)([A-Za-z_][\w]*)\2\s*$/;

/**
 * Extracts `// @input: name <<'TAG'` heredocs.
 * Consumed lines become blank so diagnostic line numbers stay correct.
 * Unterminated blocks are left untouched.
 */
export function extractInputBlocks(code: string): { code: string; inputs: Record<string, string> } {
  const lines = code.split('\n');
  const inputs: Record<string, string> = {};
  let i = 0;
  while (i < lines.length) {
    const header = INPUT_HEADER.exec(stripCr(lines[i]!));
    if (header === null) {
      i += 1;
      continue;
    }
    const name = header[1]!;
    const tag = header[3]!;
    let end = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (stripCr(lines[j]!).trim() === tag) {
        end = j;
        break;
      }
    }
    if (end < 0) {
      i += 1;
      continue;
    }
    inputs[name] = lines.slice(i + 1, end).map(stripCr).join('\n');
    for (let k = i; k <= end; k += 1) lines[k] = '';
    i = end + 1;
  }
  return { code: lines.join('\n'), inputs };
}

const stripCr = (line: string): string => (line.endsWith('\r') ? line.slice(0, -1) : line);

// ---------------------------------------------------------------------------
// Return budget
// ---------------------------------------------------------------------------

export const DEFAULT_RETURN_BUDGET_BYTES = 8192;
const PREVIEW_MAX_BYTES = 2048;

export type ReturnBudget =
  | { readonly kind: 'inline'; readonly json: string; readonly bytes: number }
  | {
      readonly kind: 'spilled';
      readonly json: string;
      readonly bytes: number;
      readonly preview: string;
      readonly hint: string;
    };

const encoder = new TextEncoder();

export const utf8ByteLength = (text: string): number => encoder.encode(text).byteLength;

/** Truncates on code point boundaries so the result is at most `maxBytes` UTF-8 bytes. */
export function truncateUtf8(text: string, maxBytes: number): string {
  let bytes = 0;
  let out = '';
  for (const ch of text) {
    const size = utf8ByteLength(ch);
    if (bytes + size > maxBytes) break;
    bytes += size;
    out += ch;
  }
  return out;
}

/**
 * Serialises a script return value and decides whether it fits inline.
 * `undefined` becomes `null`. Throws on values `JSON.stringify` rejects, such as cycles.
 */
export function enforceReturnBudget(value: unknown, maxBytes: number = DEFAULT_RETURN_BUDGET_BYTES): ReturnBudget {
  const json = JSON.stringify(value === undefined ? null : value) ?? 'null';
  const bytes = utf8ByteLength(json);
  if (bytes <= maxBytes) return { kind: 'inline', json, bytes };
  const previewBytes = Math.max(0, Math.min(PREVIEW_MAX_BYTES, Math.floor(maxBytes / 2)));
  const preview = truncateUtf8(json, previewBytes);
  const hint =
    `Return value is ${bytes} bytes, over the ${maxBytes}-byte inline budget. ` +
    'The full JSON was spilled to a file. Return a smaller summary instead, ' +
    "or compress it first with llm({ prompt: 'Summarise the key findings', input: value }).";
  return { kind: 'spilled', json, bytes, preview, hint };
}

// ---------------------------------------------------------------------------
// Run and call journal state machine
// ---------------------------------------------------------------------------

export interface RunMachineCall {
  readonly seq: number;
  readonly label: string;
  readonly durability: CallDurability;
  readonly status: CallStatus;
  readonly attempts: number;
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly error: string | null;
}

export interface RunMachineState {
  readonly runId: string;
  readonly status: RunStatus;
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly error: string | null;
  readonly calls: ReadonlyArray<RunMachineCall>;
}

export type RunMachineEvent =
  | { readonly type: 'dispatch'; readonly seq: number; readonly label: string; readonly durability: CallDurability; readonly at: number }
  | { readonly type: 'retrying'; readonly seq: number; readonly at: number; readonly reason: string }
  | { readonly type: 'settle'; readonly seq: number; readonly at: number }
  | { readonly type: 'fail'; readonly seq: number; readonly at: number; readonly error: string }
  | { readonly type: 'cancel'; readonly seq: number; readonly at: number }
  | { readonly type: 'crash'; readonly at: number; readonly reason: string }
  | { readonly type: 'complete'; readonly at: number; readonly error: string | null }
  | { readonly type: 'stop'; readonly at: number };

export function initialRunMachineState(runId: string, startedAt: number): RunMachineState {
  return { runId, status: 'running', startedAt, finishedAt: null, error: null, calls: [] };
}

export const isCallInFlight = (status: CallStatus): boolean => status === 'running' || status === 'retrying';

/**
 * Interrupted in-flight calls. A mutation may have landed, so its outcome is unknown.
 * Reads and agent calls are safe to repeat, so they are cancelled.
 */
const sweepInFlight = (
  calls: ReadonlyArray<RunMachineCall>,
  at: number,
  reason: string,
): ReadonlyArray<RunMachineCall> =>
  calls.map((call) =>
    isCallInFlight(call.status)
      ? {
          ...call,
          status: call.durability === 'mutation' ? 'unknown' : 'cancelled',
          finishedAt: at,
          error: call.error ?? reason,
        }
      : call,
  );

const updateInFlightCall = (
  state: RunMachineState,
  seq: number,
  update: (call: RunMachineCall) => RunMachineCall,
): RunMachineState => {
  const index = state.calls.findIndex((call) => call.seq === seq);
  if (index < 0) return state;
  const call = state.calls[index]!;
  if (!isCallInFlight(call.status)) return state;
  const calls = state.calls.slice();
  calls[index] = update(call);
  return { ...state, calls };
};

/**
 * Pure reducer. Invalid transitions return the state unchanged.
 * Once the run leaves `running`, every event is ignored.
 * `crash` interrupts the run. `stop` and `complete` end it. All three settle in-flight calls.
 */
export function reduceRunMachine(state: RunMachineState, event: RunMachineEvent): RunMachineState {
  if (state.status !== 'running') return state;
  switch (event.type) {
    case 'dispatch': {
      if (state.calls.some((call) => call.seq === event.seq)) return state;
      const call: RunMachineCall = {
        seq: event.seq,
        label: event.label,
        durability: event.durability,
        status: 'running',
        attempts: 1,
        startedAt: event.at,
        finishedAt: null,
        error: null,
      };
      return { ...state, calls: [...state.calls, call] };
    }
    case 'retrying':
      return updateInFlightCall(state, event.seq, (call) => ({
        ...call,
        status: 'retrying',
        attempts: call.attempts + 1,
        error: event.reason,
      }));
    case 'settle':
      return updateInFlightCall(state, event.seq, (call) => ({
        ...call,
        status: 'succeeded',
        finishedAt: event.at,
        error: null,
      }));
    case 'fail':
      return updateInFlightCall(state, event.seq, (call) => ({
        ...call,
        status: 'failed',
        finishedAt: event.at,
        error: event.error,
      }));
    case 'cancel':
      return updateInFlightCall(state, event.seq, (call) => ({
        ...call,
        status: 'cancelled',
        finishedAt: event.at,
      }));
    case 'crash':
      return {
        ...state,
        status: 'interrupted',
        finishedAt: event.at,
        error: event.reason,
        calls: sweepInFlight(state.calls, event.at, `Interrupted: ${event.reason}`),
      };
    case 'stop':
      return {
        ...state,
        status: 'stopped',
        finishedAt: event.at,
        calls: sweepInFlight(state.calls, event.at, 'Stopped'),
      };
    case 'complete':
      return {
        ...state,
        status: event.error === null ? 'succeeded' : 'failed',
        finishedAt: event.at,
        error: event.error,
        calls: sweepInFlight(state.calls, event.at, 'Run finished before the call settled'),
      };
  }
}

/** A run is safe to resume only when no mutation has an unknown outcome. */
export function assertResumeSafe(
  state: RunMachineState,
): { safe: true } | { safe: false; unknownCalls: Array<{ seq: number; label: string }> } {
  const unknownCalls = state.calls
    .filter((call) => call.status === 'unknown')
    .map((call) => ({ seq: call.seq, label: call.label }));
  return unknownCalls.length === 0 ? { safe: true } : { safe: false, unknownCalls };
}

// ---------------------------------------------------------------------------
// Fan-out coverage
// ---------------------------------------------------------------------------

export interface CoverageReport {
  readonly requested: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly complete: boolean;
  readonly failures: Array<{ label: string; error: string }>;
}

export function validateCoverage<T>(
  entries: ReadonlyArray<{ readonly label: string; readonly ok: boolean; readonly value?: T; readonly error?: string }>,
): CoverageReport {
  const failures = entries
    .filter((entry) => !entry.ok)
    .map((entry) => ({ label: entry.label, error: entry.error ?? 'Unknown error' }));
  const failed = failures.length;
  return {
    requested: entries.length,
    succeeded: entries.length - failed,
    failed,
    complete: failed === 0,
    failures,
  };
}
