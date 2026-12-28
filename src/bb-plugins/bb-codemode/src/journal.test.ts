import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { CallDurability, CallKind, CallStatus, RunView } from '../contracts.ts';
import {
  canonicalJson,
  checkJournalResumeSafety,
  createReplayPlanner,
  mergeAncestorJournals,
  formatHistoryPage,
  hashCallArgs,
  HISTORY_RESULT_MAX_BYTES,
  HISTORY_SINGLE_CALL_RESULT_MAX_BYTES,
  type JournalEntry,
  type ReplayPlanner,
  type ReplayRequest,
} from './journal.ts';

const KINDS: ReadonlyArray<CallKind> = ['agent', 'session', 'session_send', 'llm', 'workspace', 'mcp'];
const CACHEABLE: ReadonlyArray<CallKind> = ['agent', 'llm', 'workspace', 'mcp'];
const DURABILITIES: ReadonlyArray<CallDurability> = ['read', 'agent', 'mutation'];
const STATUSES: ReadonlyArray<CallStatus> = ['running', 'retrying', 'succeeded', 'failed', 'cancelled', 'unknown'];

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

const requestFor = (prior: JournalEntry): ReplayRequest => ({
  seq: prior.seq,
  kind: prior.kind,
  durability: prior.durability,
  argsHash: prior.argsHash,
});

const hashArb = fc.string({ unit: fc.constantFrom('0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'a', 'b', 'c', 'd', 'e', 'f'), minLength: 4, maxLength: 8 });

const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i);

const entryFieldsArb = fc.record({
  kind: fc.constantFrom(...KINDS),
  durability: fc.constantFrom(...DURABILITIES),
  status: fc.constantFrom(...STATUSES),
  label: fc.string({ maxLength: 12 }),
  argsHash: hashArb,
});

const toEntries = (fields: ReadonlyArray<Partial<JournalEntry>>): JournalEntry[] => {
  const out: JournalEntry[] = [];
  for (let seq = 0; seq < fields.length; seq += 1) out.push(entry({ ...fields[seq], seq }));
  return out;
};

const entriesArb = fc.array(entryFieldsArb, { maxLength: 30 }).map(toEntries);

const cacheableSucceededArb = fc
  .array(
    fc.record({
      kind: fc.constantFrom(...CACHEABLE),
      durability: fc.constantFrom(...DURABILITIES),
      argsHash: hashArb,
    }),
    { minLength: 1, maxLength: 25 },
  )
  .map(toEntries);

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

const missesForRest = (planner: ReplayPlanner, requests: ReadonlyArray<ReplayRequest>): boolean => {
  for (const req of requests) {
    if (planner.tryMatch(req).hit) return false;
  }
  return true;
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

describe('checkJournalResumeSafety', () => {
  it('is safe with no unknown mutations', () => {
    expect(checkJournalResumeSafety([])).toStrictEqual({ safe: true });
    expect(
      checkJournalResumeSafety([
        entry({ seq: 0, durability: 'agent', status: 'unknown' }),
        entry({ seq: 1, durability: 'mutation', status: 'failed' }),
      ]),
    ).toStrictEqual({ safe: true });
  });

  it('lists unknown mutations in seq order', () => {
    const result = checkJournalResumeSafety([
      entry({ seq: 4, durability: 'mutation', status: 'unknown', label: 'write b' }),
      entry({ seq: 1, durability: 'mutation', status: 'unknown', label: 'write a' }),
    ]);
    expect(result).toStrictEqual({
      safe: false,
      unknownCalls: [
        { seq: 1, label: 'write a', reason: 'unknown' },
        { seq: 4, label: 'write b', reason: 'unknown' },
      ],
    });
  });

  it('flags a succeeded mutation whose result row is empty', () => {
    const corrupt = entry({ seq: 2, kind: 'workspace', durability: 'mutation', resultJson: null, label: 'write' });
    expect(checkJournalResumeSafety([entry({ seq: 0 }), corrupt])).toStrictEqual({
      safe: false,
      unknownCalls: [{ seq: 2, label: 'write', reason: 'missing-result' }],
    });
    expect(checkJournalResumeSafety([{ ...corrupt, durability: 'read' }])).toStrictEqual({ safe: true });
  });

  it('is unsafe exactly when some mutation is unknown', () => {
    fc.assert(
      fc.property(entriesArb, (entries) => {
        const hasUnknownMutation = entries.some(isUnknownMutation);
        const result = checkJournalResumeSafety(entries);
        expect(result.safe).toBe(!hasUnknownMutation);
        if (!result.safe) expect(result.unknownCalls.length).toBe(entries.filter(isUnknownMutation).length);
      }),
    );
  });

  it('is always unsafe once an unknown mutation is added', () => {
    fc.assert(
      fc.property(entriesArb, fc.nat(), (entries, at) => {
        const poisoned = entries.slice();
        poisoned.splice(at % (entries.length + 1), 0, entry({ seq: 999, durability: 'mutation', status: 'unknown' }));
        expect(checkJournalResumeSafety(poisoned).safe).toBe(false);
      }),
    );
  });
});

const isUnknownMutation = (e: JournalEntry): boolean => e.durability === 'mutation' && e.status === 'unknown';

describe('createReplayPlanner', () => {
  it('replays an exact prefix, then reports exhaustion', () => {
    fc.assert(
      fc.property(cacheableSucceededArb, (prior) => {
        const planner = createReplayPlanner(prior);
        for (const e of prior) {
          expect(planner.tryMatch(requestFor(e))).toStrictEqual({ hit: true, resultJson: e.resultJson, threadId: e.threadId });
        }
        expect(planner.hits).toBe(prior.length);
        expect(planner.mode).toBe('replay');
        expect(planner.tryMatch({ ...requestFor(prior[0]!), seq: prior.length })).toStrictEqual({ hit: false, reason: 'exhausted' });
        expect(planner.mode).toBe('live');
      }),
    );
  });

  it('matches in seq order regardless of input order', () => {
    const prior = [entry({ seq: 2 }), entry({ seq: 0 }), entry({ seq: 1 })];
    const planner = createReplayPlanner(prior);
    expect(planner.tryMatch(requestFor(prior[1]!)).hit).toBe(true);
    expect(planner.tryMatch(requestFor(prior[2]!)).hit).toBe(true);
    expect(planner.tryMatch(requestFor(prior[0]!)).hit).toBe(true);
  });

  it('invalidates the whole suffix after the first divergence', () => {
    fc.assert(
      fc.property(cacheableSucceededArb, fc.nat(), (prior, at) => {
        const k = at % prior.length;
        const planner = createReplayPlanner(prior);
        const requests = prior.map(requestFor);
        for (let i = 0; i < k; i += 1) expect(planner.tryMatch(requests[i]!).hit).toBe(true);
        expect(planner.tryMatch({ ...requests[k]!, argsHash: 'changed' })).toStrictEqual({ hit: false, reason: 'diverged' });
        expect(planner.mode).toBe('live');
        expect(missesForRest(planner, requests.slice(k + 1))).toBe(true);
        expect(planner.hits).toBe(k);
      }),
    );
  });

  it('never re-enters replay mode after any miss', () => {
    fc.assert(
      fc.property(entriesArb, fc.array(fc.nat(40), { maxLength: 40 }), (prior, seqs) => {
        const planner = createReplayPlanner(prior);
        let missed = false;
        for (const seq of seqs) {
          const match = planner.tryMatch(requestFor(prior[seq] ?? entry({ seq })));
          if (missed) expect(match.hit).toBe(false);
          if (!match.hit) missed = true;
          expect(planner.mode).toBe(missed ? 'live' : 'replay');
        }
      }),
    );
  });

  it('invalidates the suffix at the first non-succeeded entry', () => {
    fc.assert(
      fc.property(
        cacheableSucceededArb,
        fc.nat(),
        fc.constantFrom<CallStatus>('running', 'retrying', 'failed', 'cancelled', 'unknown'),
        (base, at, status) => {
          const k = at % base.length;
          const prior = base.slice();
          prior[k] = { ...prior[k]!, status };
          const planner = createReplayPlanner(prior);
          const requests = prior.map(requestFor);
          for (let i = 0; i < k; i += 1) expect(planner.tryMatch(requests[i]!).hit).toBe(true);
          expect(planner.tryMatch(requests[k]!)).toStrictEqual({ hit: false, reason: 'not-succeeded' });
          expect(missesForRest(planner, requests.slice(k + 1))).toBe(true);
        },
      ),
    );
  });

  it('replays a succeeded mutation so its side effect is not applied twice', () => {
    const write = entry({ seq: 0, kind: 'workspace', durability: 'mutation', resultJson: '{"bytes":3}' });
    const review = entry({ seq: 1, kind: 'agent', durability: 'agent', threadId: 'thr_1' });
    const planner = createReplayPlanner([write, review]);
    expect(planner.tryMatch(requestFor(write))).toStrictEqual({ hit: true, resultJson: '{"bytes":3}', threadId: null });
    expect(planner.tryMatch(requestFor(review))).toStrictEqual({ hit: true, resultJson: review.resultJson, threadId: 'thr_1' });
  });

  it('treats a seq, kind or durability change as divergence', () => {
    const prior = entry({ seq: 0 });
    for (const req of [
      { ...requestFor(prior), seq: 1 },
      { ...requestFor(prior), kind: 'llm' as const },
      { ...requestFor(prior), durability: 'mutation' as const },
    ]) {
      expect(createReplayPlanner([prior]).tryMatch(req)).toStrictEqual({ hit: false, reason: 'diverged' });
    }
  });

  it('never replays a succeeded row without a result as null', () => {
    fc.assert(
      fc.property(cacheableSucceededArb, fc.nat(), (base, at) => {
        const k = at % base.length;
        const prior = base.slice();
        prior[k] = { ...prior[k]!, resultJson: null };
        const planner = createReplayPlanner(prior);
        const requests = prior.map(requestFor);
        for (let i = 0; i < k; i += 1) expect(planner.tryMatch(requests[i]!).hit).toBe(true);
        expect(planner.tryMatch(requests[k]!)).toStrictEqual({ hit: false, reason: 'missing-result' });
        expect(missesForRest(planner, requests.slice(k + 1))).toBe(true);
      }),
    );
  });

  it('never replays session calls by default', () => {
    const session = entry({ seq: 0, kind: 'session', durability: 'mutation' });
    const planner = createReplayPlanner([session, entry({ seq: 1 })]);
    expect(planner.tryMatch(requestFor(session))).toStrictEqual({ hit: false, reason: 'not-cacheable' });
    expect(planner.tryMatch(requestFor(entry({ seq: 1 }))).hit).toBe(false);
    expect(createReplayPlanner([session], { cacheableKinds: ['session'] }).tryMatch(requestFor(session)).hit).toBe(true);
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
    const resumed: RunView = { ...run, resumedFromRunId: 'run_0' };
    const first = entry({ seq: 0 });
    const page = formatHistoryPage({ run: resumed, entries: [first] });
    expect(parseLines(page.lines)).toStrictEqual([
      {
        type: 'run',
        runId: 'run_1',
        label: 'review',
        status: 'failed',
        phase: 'Verify',
        resumedFromRunId: 'run_0',
        startedAt: 10,
        finishedAt: 30,
        error: 'boom',
        callCounts: { total: 1, succeeded: 1, failed: 0, cancelled: 0, unknown: 0, running: 0 },
      },
      { type: 'call', ...first, resultBytes: Buffer.byteLength(first.resultJson ?? '', 'utf8'), resultTruncated: false },
      { type: 'page', cursor: 0, limit: 50, returned: 1, total: 1, nextCursor: null },
    ]);
  });

  it('defaults resumedFromRunId to null and omits the run record after page one', () => {
    const entries = [entry({ seq: 0 }), entry({ seq: 1 })];
    expect(parseLines(formatHistoryPage({ run, entries }).lines)[0]).toMatchObject({ type: 'run', resumedFromRunId: null });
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

const seqOf = (e: JournalEntry): number => e.seq;

describe('mergeAncestorJournals', () => {
  const write = (runId: string, seq: number, overrides: Partial<JournalEntry> = {}): JournalEntry =>
    entry({ runId, seq, kind: 'workspace', durability: 'mutation', label: `write-${seq}`, ...overrides });

  /** Replays every entry of `journal` in seq order and returns the seqs served from cache. */
  const replayedSeqs = (prior: ReadonlyArray<JournalEntry>, calls: ReadonlyArray<JournalEntry>): number[] => {
    const planner = createReplayPlanner(prior);
    const out: number[] = [];
    for (const call of calls) {
      if (planner.tryMatch(requestFor(call)).hit) out.push(call.seq);
    }
    return out;
  };

  it('keeps an ancestor mutation that an interrupted resume never reached', () => {
    const runA = [write('run_a', 1), write('run_a', 2), write('run_a', 3)];
    const runB = [write('run_b', 1), write('run_b', 2)];
    const merged = mergeAncestorJournals([runA, runB]);

    expect(merged.map((e) => [e.seq, e.runId])).toStrictEqual([
      [1, 'run_b'],
      [2, 'run_b'],
      [3, 'run_a'],
    ]);
    expect(checkJournalResumeSafety(merged)).toStrictEqual({ safe: true });
    expect(replayedSeqs(merged, runA)).toStrictEqual([1, 2, 3]);
    expect(replayedSeqs(runB, runA)).toStrictEqual([1, 2]);
  });

  it('lets a newer unknown mutation override an older success and block resume', () => {
    const runA = [write('run_a', 1), write('run_a', 2), write('run_a', 3)];
    const runB = [write('run_b', 1), write('run_b', 2, { status: 'unknown', resultJson: null })];
    const merged = mergeAncestorJournals([runA, runB]);

    expect(merged.find((e) => e.seq === 2)).toMatchObject({ runId: 'run_b', status: 'unknown' });
    expect(checkJournalResumeSafety(merged)).toStrictEqual({
      safe: false,
      unknownCalls: [{ seq: 2, label: 'write-2', reason: 'unknown' }],
    });
  });

  it('lets a newer failure override an older success', () => {
    const runA = [write('run_a', 1), write('run_a', 2)];
    const runB = [write('run_b', 1, { status: 'failed', resultJson: null })];
    const merged = mergeAncestorJournals([runA, runB]);

    expect(merged.map((e) => e.status)).toStrictEqual(['failed', 'succeeded']);
    expect(replayedSeqs(merged, runA)).toStrictEqual([]);
  });

  it('drops ancestor entries from the seq where a newer run diverged', () => {
    const runA = [write('run_a', 1), write('run_a', 2), write('run_a', 3), write('run_a', 4)];
    const runB = [write('run_b', 1), write('run_b', 2, { argsHash: 'changed' })];
    const runC = [write('run_c', 1)];
    const merged = mergeAncestorJournals([runA, runB, runC]);

    expect(merged.map((e) => [e.seq, e.runId, e.argsHash])).toStrictEqual([
      [1, 'run_c', 'hash-1'],
      [2, 'run_b', 'changed'],
    ]);
  });

  it('is the identity for a single journal and empty for no journals', () => {
    fc.assert(
      fc.property(entriesArb, (entries) => {
        expect(mergeAncestorJournals([entries])).toStrictEqual(entries);
      }),
    );
    expect(mergeAncestorJournals([])).toStrictEqual([]);
  });

  it('always keeps every entry of the newest run', () => {
    fc.assert(
      fc.property(fc.array(entriesArb, { minLength: 1, maxLength: 4 }), (chain) => {
        const newest = chain.at(-1)!;
        const merged = mergeAncestorJournals(chain);
        for (const e of newest) expect(merged).toContain(e);
        expect(new Set(merged.map(seqOf)).size).toBe(merged.length);
      }),
    );
  });

  it('never repeats a corrupt null-result ancestor row', () => {
    const runA = [write('run_a', 1), write('run_a', 2, { resultJson: null })];
    const runB = [write('run_b', 1)];
    const merged = mergeAncestorJournals([runA, runB]);

    expect(checkJournalResumeSafety(merged)).toStrictEqual({
      safe: false,
      unknownCalls: [{ seq: 2, label: 'write-2', reason: 'missing-result' }],
    });
    const planner = createReplayPlanner(merged);
    expect(planner.tryMatch(requestFor(runA[0]!)).hit).toBe(true);
    expect(planner.tryMatch(requestFor(runA[1]!))).toStrictEqual({ hit: false, reason: 'missing-result' });
  });
});
