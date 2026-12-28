import { createHash } from 'node:crypto';
import type { CallDurability, CallKind, CallStatus, RunView } from '../contracts.ts';
import { truncateUtf8, utf8ByteLength } from './core.ts';

/**
 * Pure call journal and history formatting helpers.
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
