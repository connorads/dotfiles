import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { CallKind, RunView } from '../contracts.ts';
import {
  canonicalJson,
  formatHistoryPage,
  hashCallArgs,
  HISTORY_RESULT_MAX_BYTES,
  HISTORY_SINGLE_CALL_RESULT_MAX_BYTES,
  type JournalEntry,
} from './journal.ts';

const KINDS: ReadonlyArray<CallKind> = ['agent', 'llm', 'workspace', 'mcp', 'session', 'session_send'];

const entry = (overrides: Partial<JournalEntry> & { seq: number }): JournalEntry => ({
  runId: 'run_prior',
  kind: 'agent',
  durability: 'agent',
  label: `call-${overrides.seq}`,
  argsHash: `hash-${overrides.seq}`,
  status: 'succeeded',
  resultJson: JSON.stringify({ seq: overrides.seq }),
  error: null,
  threadId: null,
  createdAt: 1_000 + overrides.seq,
  updatedAt: 2_000 + overrides.seq,
  ...overrides,
});

const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i);

const toEntries = (fields: ReadonlyArray<Partial<JournalEntry>>): JournalEntry[] => {
  const out: JournalEntry[] = [];
  for (let seq = 0; seq < fields.length; seq += 1) out.push(entry({ ...fields[seq], seq }));
  return out;
};

/** Rebuilds an object with keys inserted in the given order, recursively. */
const permuteKeys = (value: unknown, seed: number): unknown => {
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    for (const item of value) items.push(permuteKeys(item, seed + 1));
    return items;
  }
  if (typeof value !== 'object' || value === null) return value;
  const keys = Object.keys(value);
  const rotated = keys.slice(seed % Math.max(1, keys.length)).concat(keys.slice(0, seed % Math.max(1, keys.length)));
  rotated.reverse();
  const out: Record<string, unknown> = {};
  for (const key of rotated) {
    Object.defineProperty(out, key, {
      value: permuteKeys(Reflect.get(value, key), seed + 1),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return out;
};

describe('canonicalJson', () => {
  it('sorts keys at every depth', () => {
    expect(canonicalJson({ b: 1, a: { d: [{ z: 1, y: 2 }], c: null } })).toBe(
      '{"a":{"c":null,"d":[{"y":2,"z":1}]},"b":1}',
    );
  });

  it('follows JSON value rules', () => {
    expect(canonicalJson(undefined)).toBe('null');
    expect(canonicalJson({ a: undefined, b: () => 1, c: Number.NaN })).toBe('{"c":null}');
    expect(canonicalJson([undefined, Number.POSITIVE_INFINITY])).toBe('[null,null]');
    expect(canonicalJson({ at: new Date(0) })).toBe('{"at":"1970-01-01T00:00:00.000Z"}');
    expect(canonicalJson({ '10': 1, '2': 2 })).toBe('{"10":1,"2":2}');
  });

  it('rejects cycles and BigInt', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    expect(() => canonicalJson(cyclic)).toThrow(TypeError);
    expect(() => canonicalJson({ n: 1n })).toThrow(TypeError);
  });

  it('allows repeated non-cyclic references', () => {
    const shared = { x: 1 };
    expect(canonicalJson({ a: shared, b: shared })).toBe('{"a":{"x":1},"b":{"x":1}}');
  });

  it('round-trips to an equal value', () => {
    fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        expect(JSON.parse(canonicalJson(value))).toStrictEqual(JSON.parse(JSON.stringify(value)));
      }),
    );
  });

  it('is invariant under key permutation', () => {
    fc.assert(
      fc.property(fc.jsonValue(), fc.nat(10), (value, seed) => {
        expect(canonicalJson(permuteKeys(value, seed))).toBe(canonicalJson(value));
      }),
    );
  });
});

describe('hashCallArgs', () => {
  it('is a SHA-256 hex digest', () => {
    expect(hashCallArgs('agent', 'review', { prompt: 'x' })).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is invariant under payload key permutation', () => {
    fc.assert(
      fc.property(fc.constantFrom(...KINDS), fc.string(), fc.jsonValue(), fc.nat(10), (kind, label, payload, seed) => {
        expect(hashCallArgs(kind, label, permuteKeys(payload, seed))).toBe(hashCallArgs(kind, label, payload));
      }),
    );
  });

  it('separates kind, label and payload', () => {
    const base = hashCallArgs('agent', 'a', { x: 1 });
    expect(hashCallArgs('llm', 'a', { x: 1 })).not.toBe(base);
    expect(hashCallArgs('agent', 'b', { x: 1 })).not.toBe(base);
    expect(hashCallArgs('agent', 'a', { x: 2 })).not.toBe(base);
  });
});

const run: RunView = {
  id: 'run_1',
  originThreadId: 'thr_origin',
  projectId: null,
  environmentId: null,
  label: 'review',
  status: 'failed',
  phase: 'Verify',
  backgrounded: true,
  startedAt: 10,
  updatedAt: 20,
  finishedAt: 30,
  returnBytes: null,
  spilledPath: null,
  error: 'boom',
  logs: [],
  calls: [],
};

type PageLine = { type: string } & Record<string, unknown>;

const isPageLine = (value: unknown): value is PageLine =>
  typeof value === 'object' && value !== null && 'type' in value && typeof value.type === 'string';

const parseLines = (lines: ReadonlyArray<string>): PageLine[] => {
  const out: PageLine[] = [];
  for (const line of lines) {
    const parsed: unknown = JSON.parse(line);
    if (!isPageLine(parsed)) throw new TypeError(`Not a history record: ${line}`);
    out.push(parsed);
  }
  return out;
};

/** Walks every page and returns the visited call seqs plus the number of run records seen. */
const walkHistory = (entries: ReadonlyArray<JournalEntry>, limit: number): { seqs: number[]; runRecords: number } => {
  const seqs: number[] = [];
  let runRecords = 0;
  let cursor: number | null = 0;
  let guard = 0;
  while (cursor !== null && guard <= entries.length + 1) {
    guard += 1;
    const page = formatHistoryPage({ run, entries, cursor, limit });
    const records = parseLines(page.lines);
    const footer = records.at(-1)!;
    expect(footer).toMatchObject({ type: 'page', cursor, limit, total: entries.length, nextCursor: page.nextCursor });
    for (const record of records) {
      if (record.type === 'run') runRecords += 1;
      const seq = record['seq'];
      if (record.type === 'call' && typeof seq === 'number') seqs.push(seq);
    }
    expect(footer['returned']).toBe(records.filter(isCallRecord).length);
    expect(page.total).toBe(entries.length);
    cursor = page.nextCursor;
  }
  return { seqs, runRecords };
};

const isCallRecord = (record: PageLine): boolean => record.type === 'call';

const shuffledEntriesArb = fc
  .integer({ min: 0, max: 45 })
  .chain((n) => {
    const ordered = toEntries(Array.from({ length: n }, () => ({})));
    return fc.shuffledSubarray(ordered, { minLength: n, maxLength: n });
  });

describe('formatHistoryPage', () => {
  it('writes run, call and page records', () => {
    const first = entry({ seq: 0 });
    const page = formatHistoryPage({ run, entries: [first] });
    expect(parseLines(page.lines)).toStrictEqual([
      {
        type: 'run',
        runId: 'run_1',
        label: 'review',
        status: 'failed',
        phase: 'Verify',
        startedAt: 10,
        finishedAt: 30,
        error: 'boom',
        callCounts: { total: 1, succeeded: 1, failed: 0, cancelled: 0, unknown: 0, running: 0 },
      },
      { type: 'call', ...first, resultBytes: Buffer.byteLength(first.resultJson ?? '', 'utf8'), resultTruncated: false },
      { type: 'page', cursor: 0, limit: 50, returned: 1, total: 1, nextCursor: null },
    ]);
  });

  it('omits the run record after page one', () => {
    const entries = [entry({ seq: 0 }), entry({ seq: 1 })];
    expect(parseLines(formatHistoryPage({ run, entries }).lines)[0]).toMatchObject({ type: 'run', runId: 'run_1' });
    const second = parseLines(formatHistoryPage({ run, entries, cursor: 1, limit: 1 }).lines);
    expect(second.map((record) => record.type)).toStrictEqual(['call', 'page']);
  });

  it('clamps limit to 1..100', () => {
    const entries = toEntries(Array.from({ length: 120 }, () => ({})));
    expect(formatHistoryPage({ run, entries, limit: 0 }).nextCursor).toBe(1);
    expect(formatHistoryPage({ run, entries, limit: 500 }).nextCursor).toBe(100);
    expect(formatHistoryPage({ run, entries }).nextCursor).toBe(50);
  });

  it('bounds large results in paged view and expands them when querying one seq', () => {
    const mediumPayload = JSON.stringify('x'.repeat(HISTORY_RESULT_MAX_BYTES * 2));
    const hugePayload = JSON.stringify('y'.repeat(HISTORY_SINGLE_CALL_RESULT_MAX_BYTES + 1024));
    const entries = [
      entry({ seq: 0, status: 'succeeded', resultJson: mediumPayload }),
      entry({ seq: 1, status: 'failed', resultJson: null, error: 'interrupted' }),
      entry({ seq: 2, status: 'succeeded', resultJson: hugePayload }),
    ];

    const [runLine, call0, call1] = parseLines(formatHistoryPage({ run, entries }).lines);
    expect(runLine).toMatchObject({
      type: 'run',
      callCounts: { total: 3, succeeded: 2, failed: 1, cancelled: 0, unknown: 0, running: 0 },
    });
    expect(call0).toMatchObject({ resultBytes: Buffer.byteLength(mediumPayload, 'utf8'), resultTruncated: true });
    expect(call0!['resultJson']).toHaveLength(HISTORY_RESULT_MAX_BYTES);
    expect(call1).toMatchObject({ resultBytes: null, resultTruncated: false });

    const single = parseLines(formatHistoryPage({ run, entries, seq: 0 }).lines);
    expect(single[1]).toMatchObject({
      type: 'call',
      seq: 0,
      resultJson: mediumPayload,
      resultBytes: Buffer.byteLength(mediumPayload, 'utf8'),
      resultTruncated: false,
    });
    expect(single[2]).toStrictEqual({ type: 'page', seq: 0, returned: 1, total: 3, nextCursor: null });

    const singleHuge = parseLines(formatHistoryPage({ run, entries, seq: 2 }).lines);
    expect(singleHuge[1]).toMatchObject({ resultTruncated: true });
    expect(singleHuge[1]!['resultJson']).toHaveLength(HISTORY_SINGLE_CALL_RESULT_MAX_BYTES);

    const missing = parseLines(formatHistoryPage({ run, entries, seq: 99 }).lines);
    expect(missing).toHaveLength(2);
    expect(missing[1]).toStrictEqual({ type: 'page', seq: 99, returned: 0, total: 3, nextCursor: null });
  });

  it('visits every entry once, in seq order, across any page size', () => {
    fc.assert(
      fc.property(shuffledEntriesArb, fc.integer({ min: 1, max: 20 }), (entries, limit) => {
        const { seqs, runRecords } = walkHistory(entries, limit);
        expect(runRecords).toBe(1);
        expect(seqs).toStrictEqual(range(entries.length));
      }),
    );
  });
});
