import { createHash } from 'node:crypto';
import type { CallDurability, CallKind, CallStatus, RunView } from '../contracts.ts';
import { truncateUtf8, utf8ByteLength } from './core.ts';

/**
 * Pure call journal helpers for durable resume.
 * No I/O, no Effect, no BB SDK.
 */

export interface JournalEntry {
  readonly runId: string;
  readonly seq: number;
  readonly kind: CallKind;
  readonly durability: CallDurability;
  readonly label: string;
  readonly argsHash: string;
  readonly status: CallStatus;
  readonly resultJson: string | null;
  readonly error: string | null;
  readonly threadId: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

// ---------------------------------------------------------------------------
// Canonical JSON and argument hashing
// ---------------------------------------------------------------------------

type JsonWritable = { readonly toJSON: (key: string) => unknown };

const hasToJson = (value: object): value is JsonWritable => 'toJSON' in value && typeof value.toJSON === 'function';

const writeCanonical = (raw: unknown, key: string, stack: Set<object>): string | undefined => {
  const value = typeof raw === 'object' && raw !== null && hasToJson(raw) ? raw.toJSON(key) : raw;
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'number':
      return Number.isFinite(value) ? JSON.stringify(value) : 'null';
    case 'boolean':
      return value ? 'true' : 'false';
    case 'bigint':
      throw new TypeError('canonicalJson: BigInt values are not JSON serialisable');
    case 'object':
      return writeCanonicalObject(value, stack);
    default:
      return undefined;
  }
};

const writeCanonicalObject = (value: object, stack: Set<object>): string => {
  if (stack.has(value)) throw new TypeError('canonicalJson: circular structure');
  stack.add(value);
  try {
    if (Array.isArray(value)) {
      const items: string[] = [];
      for (let i = 0; i < value.length; i += 1) {
        items.push(writeCanonical(value[i], String(i), stack) ?? 'null');
      }
      return `[${items.join(',')}]`;
    }
    const parts: string[] = [];
    for (const key of Object.keys(value).sort()) {
      const written = writeCanonical(Reflect.get(value, key), key, stack);
      if (written !== undefined) parts.push(`${JSON.stringify(key)}:${written}`);
    }
    return `{${parts.join(',')}}`;
  } finally {
    stack.delete(value);
  }
};

/**
 * Deterministic JSON. Object keys are sorted by code unit at every depth.
 * Follows `JSON.stringify` value rules, and top-level `undefined` becomes `null`.
 * Throws a `TypeError` on cycles and BigInt values.
 */
export function canonicalJson(value: unknown): string {
  return writeCanonical(value, '', new Set()) ?? 'null';
}

/** SHA-256 hex digest of the canonical `{ kind, label, payload }` triple. */
export function hashCallArgs(kind: CallKind, label: string, payload: unknown): string {
  return createHash('sha256').update(canonicalJson({ kind, label, payload })).digest('hex');
}

// ---------------------------------------------------------------------------
// Resume safety
// ---------------------------------------------------------------------------

/** `unknown`: the outcome was never recorded. `missing-result`: it succeeded but its result row is empty. */
export type UnsafeMutationReason = 'unknown' | 'missing-result';

export type JournalResumeSafety =
  | { readonly safe: true }
  | {
      readonly safe: false;
      readonly unknownCalls: Array<{ seq: number; label: string; reason: UnsafeMutationReason }>;
    };

const unsafeMutationReason = (entry: JournalEntry): UnsafeMutationReason | null => {
  if (entry.durability !== 'mutation') return null;
  if (entry.status === 'unknown') return 'unknown';
  if (entry.status === 'succeeded' && entry.resultJson === null) return 'missing-result';
  return null;
};

/**
 * A run can resume only when every mutation has a known, replayable outcome.
 * An unknown mutation may or may not have landed, so neither replaying nor repeating it is safe.
 * A succeeded mutation without a recorded result landed but cannot be replayed, so it is unsafe too.
 */
export function checkJournalResumeSafety(priorEntries: ReadonlyArray<JournalEntry>): JournalResumeSafety {
  const unknownCalls: Array<{ seq: number; label: string; reason: UnsafeMutationReason }> = [];
  for (const entry of [...priorEntries].sort((a, b) => a.seq - b.seq)) {
    const reason = unsafeMutationReason(entry);
    if (reason !== null) unknownCalls.push({ seq: entry.seq, label: entry.label, reason });
  }
  return unknownCalls.length === 0 ? { safe: true } : { safe: false, unknownCalls };
}

// ---------------------------------------------------------------------------
// Resume ancestry
// ---------------------------------------------------------------------------

const isSameCall = (a: JournalEntry, b: JournalEntry): boolean =>
  a.kind === b.kind && a.durability === b.durability && a.argsHash === b.argsHash;

const overlayJournal = (
  older: ReadonlyArray<JournalEntry>,
  newer: ReadonlyArray<JournalEntry>,
): ReadonlyArray<JournalEntry> => {
  const olderBySeq = new Map(older.map((entry) => [entry.seq, entry]));
  const newerSeqs = new Set(newer.map((entry) => entry.seq));
  let divergedAt = Number.POSITIVE_INFINITY;
  for (const entry of newer) {
    const prior = olderBySeq.get(entry.seq);
    if (prior !== undefined && !isSameCall(prior, entry)) divergedAt = Math.min(divergedAt, entry.seq);
  }
  const inherited = older.filter((entry) => !newerSeqs.has(entry.seq) && entry.seq < divergedAt);
  return [...inherited, ...newer].sort((a, b) => a.seq - b.seq);
};

/**
 * Effective prior journal for a resume across a whole `resumedFromRunId` chain, ordered oldest to newest.
 *
 * - A newer run's entry for a `seq` overrides every older one, so a newer `failed` or `unknown` status wins.
 * - Older entries the newer run never reached are inherited. An interrupted resume therefore keeps its
 *   ancestors' later succeeded mutations instead of repeating them.
 * - Once a newer run diverges from an older one at some `seq`, the older entries from that `seq` on are dropped,
 *   because they ran against a different history.
 */
export function mergeAncestorJournals(
  chainOldestToNewest: ReadonlyArray<ReadonlyArray<JournalEntry>>,
): ReadonlyArray<JournalEntry> {
  let merged: ReadonlyArray<JournalEntry> = [];
  for (const journal of chainOldestToNewest) merged = overlayJournal(merged, journal);
  return merged;
}

// ---------------------------------------------------------------------------
// Replay planner
// ---------------------------------------------------------------------------

export interface ReplayRequest {
  readonly seq: number;
  readonly kind: CallKind;
  readonly durability: CallDurability;
  readonly argsHash: string;
}

export type ReplayMissReason = 'diverged' | 'exhausted' | 'not-cacheable' | 'not-succeeded' | 'missing-result';

export type ReplayMatch =
  | { readonly hit: true; readonly resultJson: string; readonly threadId: string | null }
  | { readonly hit: false; readonly reason: ReplayMissReason };

export interface ReplayPlanner {
  /** Matches the next call against the prior journal. Call once per dispatched call, in `seq` order. */
  tryMatch(req: ReplayRequest): ReplayMatch;
  /** `replay` until the first miss, then `live` for the rest of the run. */
  readonly mode: 'replay' | 'live';
  /** Number of calls served from the prior journal. */
  readonly hits: number;
}

export interface ReplayPlannerOptions {
  /**
   * Kinds whose recorded result fully replaces a live call.
   * Sessions are excluded by default because a session handle owns live worktree state that JSON cannot rebuild.
   */
  readonly cacheableKinds?: ReadonlyArray<CallKind>;
}

export const DEFAULT_CACHEABLE_KINDS: ReadonlyArray<CallKind> = ['agent', 'llm', 'workspace', 'mcp'];

/**
 * Plans a resume by matching the new run's calls against the prior journal as a strict `seq`-ordered prefix.
 *
 * Invariants:
 * - A hit needs the same `seq`, `kind`, `durability` and `argsHash` as the next prior entry, a cacheable kind,
 *   prior `status === 'succeeded'` and a recorded `resultJson`. A succeeded row without a result misses with
 *   `missing-result` instead of replaying as `null`.
 * - This holds for every durability. A succeeded `read` or `agent` call is replayed to save work.
 *   A succeeded `mutation` is replayed because its side effect already landed, so running it again would
 *   apply it twice.
 * - A `failed`, `cancelled`, `running`, `retrying` or `unknown` entry is never replayed. Unknown mutations are
 *   rejected before planning by `checkJournalResumeSafety`.
 * - The first miss flips the planner to `live` for good. Every later call misses with that first reason,
 *   because the prior suffix ran against a different history.
 */
export function createReplayPlanner(
  priorEntries: ReadonlyArray<JournalEntry>,
  options: ReplayPlannerOptions = {},
): ReplayPlanner {
  const ordered = [...priorEntries].sort((a, b) => a.seq - b.seq);
  const cacheable = new Set<CallKind>(options.cacheableKinds ?? DEFAULT_CACHEABLE_KINDS);
  let cursor = 0;
  let hits = 0;
  let liveReason: ReplayMissReason | null = null;

  const classify = (req: ReplayRequest): ReplayMatch => {
    const prior = ordered[cursor];
    if (prior === undefined) return { hit: false, reason: 'exhausted' };
    const sameCall =
      prior.seq === req.seq &&
      prior.kind === req.kind &&
      prior.durability === req.durability &&
      prior.argsHash === req.argsHash;
    if (!sameCall) return { hit: false, reason: 'diverged' };
    if (!cacheable.has(prior.kind)) return { hit: false, reason: 'not-cacheable' };
    if (prior.status !== 'succeeded') return { hit: false, reason: 'not-succeeded' };
    if (prior.resultJson === null) return { hit: false, reason: 'missing-result' };
    return { hit: true, resultJson: prior.resultJson, threadId: prior.threadId };
  };

  return {
    tryMatch(req) {
      if (liveReason !== null) return { hit: false, reason: liveReason };
      const match = classify(req);
      if (match.hit) {
        cursor += 1;
        hits += 1;
      } else {
        liveReason = match.reason;
      }
      return match;
    },
    get mode() {
      return liveReason === null ? 'replay' : 'live';
    },
    get hits() {
      return hits;
    },
  };
}

// ---------------------------------------------------------------------------
// History pages
// ---------------------------------------------------------------------------

export const DEFAULT_HISTORY_LIMIT = 50;
export const MAX_HISTORY_LIMIT = 100;
/** Larger results are truncated in paged history lines so each JSONL record stays bounded. */
export const HISTORY_RESULT_MAX_BYTES = 4096;
/** Expanded result ceiling when fetching a single call by `seq` (for example after a crash or timeout). */
export const HISTORY_SINGLE_CALL_RESULT_MAX_BYTES = 65_536;

export interface HistoryCallCounts {
  readonly total: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly cancelled: number;
  readonly unknown: number;
  readonly running: number;
}

export interface HistoryPage {
  readonly lines: string[];
  readonly nextCursor: number | null;
  readonly total: number;
}

const clampInt = (value: number | undefined, fallback: number, bounds: { min: number; max: number }): number => {
  const n = value === undefined || !Number.isFinite(value) ? fallback : Math.floor(value);
  return Math.min(bounds.max, Math.max(bounds.min, n));
};

const readResumedFrom = (run: RunView): string | null =>
  'resumedFromRunId' in run && typeof run.resumedFromRunId === 'string' ? run.resumedFromRunId : null;

const summarizeCallCounts = (entries: ReadonlyArray<JournalEntry>): HistoryCallCounts => {
  let succeeded = 0;
  let failed = 0;
  let cancelled = 0;
  let unknown = 0;
  let running = 0;
  for (const entry of entries) {
    switch (entry.status) {
      case 'succeeded':
        succeeded += 1;
        break;
      case 'failed':
        failed += 1;
        break;
      case 'cancelled':
        cancelled += 1;
        break;
      case 'unknown':
        unknown += 1;
        break;
      case 'running':
      case 'retrying':
        running += 1;
        break;
    }
  }
  return { total: entries.length, succeeded, failed, cancelled, unknown, running };
};

const historyRunLine = (run: RunView, callCounts: HistoryCallCounts): string =>
  JSON.stringify({
    type: 'run',
    runId: run.id,
    label: run.label,
    status: run.status,
    phase: run.phase,
    resumedFromRunId: readResumedFrom(run),
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    error: run.error,
    callCounts,
  });

const historyCallLine = (entry: JournalEntry, maxResultBytes: number): string => {
  const resultJson = entry.resultJson;
  const resultBytes = resultJson === null ? null : utf8ByteLength(resultJson);
  const resultTruncated = resultBytes !== null && resultBytes > maxResultBytes;
  return JSON.stringify({
    type: 'call',
    ...entry,
    resultJson: resultTruncated && resultJson !== null ? truncateUtf8(resultJson, maxResultBytes) : resultJson,
    resultBytes,
    resultTruncated,
  });
};

/**
 * One bounded JSONL page of a run's call journal, in `seq` order.
 * Page one starts with a `run` record including `callCounts`. Every page ends with a `page` record.
 * Passing `seq` returns that single call with an expanded result limit (64 KiB) for crash/failure recovery.
 * `limit` defaults to 50 and is clamped to 1..100. `cursor` is an entry offset.
 */
export function formatHistoryPage(args: {
  readonly run: RunView;
  readonly entries: ReadonlyArray<JournalEntry>;
  readonly cursor?: number;
  readonly limit?: number;
  readonly seq?: number;
}): HistoryPage {
  const { run } = args;
  const ordered = [...args.entries].sort((a, b) => a.seq - b.seq);
  const total = ordered.length;
  const callCounts = summarizeCallCounts(ordered);

  if (args.seq !== undefined) {
    const seq = Math.max(0, Math.floor(args.seq));
    const matched = ordered.filter((entry) => entry.seq === seq);
    const lines: string[] = [historyRunLine(run, callCounts)];
    for (const entry of matched) lines.push(historyCallLine(entry, HISTORY_SINGLE_CALL_RESULT_MAX_BYTES));
    lines.push(JSON.stringify({ type: 'page', seq, returned: matched.length, total, nextCursor: null }));
    return { lines, nextCursor: null, total };
  }

  const limit = clampInt(args.limit, DEFAULT_HISTORY_LIMIT, { min: 1, max: MAX_HISTORY_LIMIT });
  const cursor = clampInt(args.cursor, 0, { min: 0, max: total });
  const page = ordered.slice(cursor, cursor + limit);
  const end = cursor + page.length;
  const nextCursor = end < total ? end : null;

  const lines: string[] = [];
  if (cursor === 0) lines.push(historyRunLine(run, callCounts));
  for (const entry of page) lines.push(historyCallLine(entry, HISTORY_RESULT_MAX_BYTES));
  lines.push(JSON.stringify({ type: 'page', cursor, limit, returned: page.length, total, nextCursor }));
  return { lines, nextCursor, total };
}
