import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from '@effect/vitest';
import { makeQueueEntry, type ExperimentalFakeHostRpcCall, type FakePluginHost } from '@get-bb/plugin-sdk/testing';
import { type Duration, Effect, Fiber, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { z } from 'zod';
import { RUN_CHANGED_CHANNEL, type CallView, type JournalEntryRecord, type PermissionMode, type RunView } from '../contracts.ts';
import {
  deleteWorktreeEnvironment,
  formatResultReply,
  makeMcpBridgeLayer,
  makeResultRegistry,
  makeSynthLayer,
  makeWorkersLayer,
  makeWorkspaceHostLayer,
  parseJsonReply,
  resolveWithinRoot,
  toScriptDecision,
  toolCallsInEvents,
  type ResultRegistryInterface,
  type SynthConfig,
} from './adapters.ts';
import { createSqliteLedger, LEDGER_MIGRATIONS, type LedgerSql, type SqliteLedger } from './ledger.ts';
import {
  Ledger,
  McpBridge,
  Synth,
  Workers,
  WorkspaceHost,
  type SpawnedWorker,
  type SpawnWorkerRequest,
  type SynthRequest,
} from './ports.ts';
import { compileStructuredSchema } from './schema.ts';
import {
  agentMessageItem,
  archiveResponse,
  commandItem,
  createTypedHost,
  executionOptions,
  fileReadResponse,
  fileWriteResponse,
  HttpError,
  itemStartedRow,
  makeEnvironment,
  makeProvider,
  makeThread,
  operationResponse,
  queuedResponse,
  sentResponse,
  stopResponse,
  storageLocation,
  stubSdk,
  toolCallItem,
  type TypedSdkStubs,
} from './test-support/typed-stub.ts';

// ---------------------------------------------------------------------------
// Fake host rig
// ---------------------------------------------------------------------------

const firstArg = (args: ReadonlyArray<unknown>): unknown => args[0];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const methodOf = (args: unknown): unknown => (isRecord(args) ? args['method'] : undefined);

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** Lets pending SDK promises settle; TestClock only drives Effect sleeps. */
const flushPromises = Effect.promise(tick);

/** Runs `fn` after the current promise chain settles, like a provider turn finishing later. */
const later = (fn: () => unknown): void => {
  setTimeout(() => void fn(), 0);
};

const baseStubs = (): TypedSdkStubs => ({
  threads: {
    get: async ({ threadId }) =>
      makeThread({ id: threadId, providerId: 'codex', projectId: 'prj_1', environmentId: 'env_origin' }),
    defaultExecutionOptions: async () => executionOptions({ model: 'gpt-5.5', reasoningLevel: 'high' }),
    getPluginMetadata: async () => ({}),
    spawn: async () => makeThread({ id: 'thr_worker' }),
    send: async () => sentResponse(),
    queuedMessages: { list: async () => [], delete: async () => operationResponse() },
    stop: async () => stopResponse(),
    archive: async ({ threadId }) => archiveResponse(threadId),
    storageLocation: async () => storageLocation('/store/thr_o'),
    events: { list: async () => [] },
  },
  environments: {
    get: async ({ environmentId }) => makeEnvironment({ id: environmentId, path: '/repo', branchName: 'main' }),
    experimental_create: async () => makeEnvironment({ id: 'env_wt', path: null, status: 'creating' }),
    delete: async () => operationResponse(),
  },
  files: {
    read: async ({ path }) => fileReadResponse(path, 'hello'),
    write: async ({ content }) => fileWriteResponse(content),
  },
  plugins: {
    callRpc: async () => {
      throw new Error('plugin not found');
    },
  },
  providers: {
    list: async () => [makeProvider({ id: 'codex' }), providerWithModes('acp-antigravity', ['full'])],
  },
});

const providerWithModes = (id: string, permissionModes: PermissionMode[]) => {
  const base = makeProvider({ id });
  return { ...base, capabilities: { ...base.capabilities, permissionModes } };
};

const makeRig = (
  options: { readonly hostRpc?: (call: ExperimentalFakeHostRpcCall) => unknown } = {},
): FakePluginHost =>
  createTypedHost({
    sdk: baseStubs(),
    ...(options.hostRpc !== undefined ? { experimental_callHostRpc: options.hostRpc } : {}),
  });

const sdkArgs = (host: FakePluginHost, path: string): unknown[] => host.harness.sdk.callsTo(path).map(firstArg);

const emitIdle = (host: FakePluginHost, threadId: string, text: string | null) =>
  host.harness.emitThreadEvent('thread.idle', { thread: makeThread({ id: threadId }), lastAssistantText: text });

const emitFailed = (host: FakePluginHost, threadId: string, error: string | null) =>
  host.harness.emitThreadEvent('thread.failed', { thread: makeThread({ id: threadId }), error });

const emitArchived = (host: FakePluginHost, threadId: string) =>
  host.harness.emitThreadEvent('thread.archived', { thread: makeThread({ id: threadId }) });

const idleNow = (host: FakePluginHost, threadId: string, text: string | null) =>
  Effect.promise(() => emitIdle(host, threadId, text));

const failedNow = (host: FakePluginHost, threadId: string, error: string | null) =>
  Effect.promise(() => emitFailed(host, threadId, error));

const archivedNow = (host: FakePluginHost, threadId: string) => Effect.promise(() => emitArchived(host, threadId));

const warnings = (host: FakePluginHost) => host.harness.logEntries.filter((entry) => entry.level === 'warn');

const environmentIdOf = (record: { readonly environmentId: string }): string => record.environmentId;

const spawnReplying = (host: FakePluginHost, threadId: string, text: string): void =>
  stubSdk(host.harness.sdk, {
    threads: {
      spawn: async () => {
        later(() => emitIdle(host, threadId, text));
        return makeThread({ id: threadId });
      },
    },
  });

/** Spawns, then repeats `TestClock.adjust` with promise flushes until the fiber finishes. */
const driveClock = <A, E>(fiber: Fiber.Fiber<A, E>, step: Duration.Input, steps: number) =>
  Effect.gen(function* () {
    for (let i = 0; i < steps; i += 1) {
      yield* flushPromises;
      yield* TestClock.adjust(step);
    }
    return yield* Fiber.join(fiber);
  });

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------

const memoryDb = (): LedgerSql => {
  const db = new DatabaseSync(':memory:');
  return { exec: (sql) => db.exec(sql), prepare: (sql) => db.prepare(sql) };
};

const openFileDb = (dbPath: string): { readonly sql: LedgerSql; readonly close: () => void } => {
  const db = new DatabaseSync(dbPath);
  return {
    sql: { exec: (sql) => db.exec(sql), prepare: (sql) => db.prepare(sql) },
    close: () => db.close(),
  };
};

const memoryLedger = (): SqliteLedger => createSqliteLedger(memoryDb(), () => {});

const journalEntry = (overrides: Partial<JournalEntryRecord> = {}): JournalEntryRecord => ({
  runId: 'run_1',
  seq: 1,
  kind: 'agent',
  durability: 'agent',
  label: 'reviewer',
  argsHash: 'sha256:abc',
  status: 'running',
  resultJson: null,
  error: null,
  threadId: 'thr_w',
  createdAt: 1_100,
  updatedAt: 1_100,
  ...overrides,
});

const run = (overrides: Partial<RunView> = {}): RunView => ({
  id: 'run_1',
  originThreadId: 'thr_o',
  projectId: 'prj_1',
  environmentId: 'env_1',
  label: 'review',
  status: 'running',
  phase: null,
  backgrounded: false,
  startedAt: 1_000,
  updatedAt: 1_000,
  finishedAt: null,
  returnBytes: null,
  spilledPath: null,
  error: null,
  logs: [],
  calls: [],
  ...overrides,
});

const call = (overrides: Partial<CallView> = {}): CallView => ({
  id: 'c1',
  seq: 1,
  kind: 'agent',
  durability: 'agent',
  label: 'reviewer',
  phase: 'review',
  status: 'running',
  providerId: 'codex',
  model: 'gpt-5.5',
  reasoningLevel: 'high',
  threadId: 'thr_w',
  worktreeBranch: null,
  clampedFull: false,
  breakerTripped: false,
  startedAt: 1_100,
  finishedAt: null,
  error: null,
  ...overrides,
});

const runIdOf = (view: { readonly id: string }): string => view.id;

describe('SQLite Ledger', () => {
  const setup = (logThrottleMs = 0) => {
    const published: Array<{ channel: string; payload: { runId: string; threadId: string } }> = [];
    const db = memoryDb();
    const ledger = createSqliteLedger(db, (channel, payload) => published.push({ channel, payload }), { logThrottleMs });
    return { db, ledger, published };
  };

  it('round-trips a run with calls, patches and logs, publishing each change', () => {
    const { ledger, published } = setup();
    Effect.runSync(ledger.createRun(run({ calls: [call()] })));
    Effect.runSync(ledger.upsertCall('run_1', call({ id: 'c2', seq: 2, kind: 'mcp', durability: 'mutation', clampedFull: true })));
    Effect.runSync(ledger.upsertCall('run_1', call({ status: 'succeeded', finishedAt: 1_500 })));
    Effect.runSync(ledger.updateRun('run_1', { phase: 'synthesise', backgrounded: true, updatedAt: 1_600 }));
    Effect.runSync(ledger.appendLog('run_1', 'first'));
    Effect.runSync(ledger.appendLog('run_1', 'second'));

    const view = Effect.runSync(ledger.getRun('run_1'));
    expect(view).toMatchObject({
      id: 'run_1',
      phase: 'synthesise',
      backgrounded: true,
      updatedAt: 1_600,
      logs: ['first', 'second'],
    });
    expect(view?.calls.map((c) => [c.id, c.status, c.clampedFull])).toEqual([
      ['c1', 'succeeded', false],
      ['c2', 'running', true],
    ]);
    expect(view?.calls[0]?.finishedAt).toBe(1_500);
    expect(published).toHaveLength(6);
    expect(published.every((p) => p.channel === RUN_CHANGED_CHANNEL)).toBe(true);
    expect(published[0]?.payload).toEqual({ runId: 'run_1', threadId: 'thr_o' });
  });

  it('appends logs without touching updatedAt', () => {
    const { ledger } = setup();
    Effect.runSync(ledger.createRun(run({ updatedAt: 1_000 })));
    Effect.runSync(ledger.appendLog('run_1', 'line'));
    expect(Effect.runSync(ledger.getRun('run_1'))).toMatchObject({ updatedAt: 1_000, logs: ['line'] });
  });

  it('finishes a run atomically and lists summaries for its thread and only running runs', () => {
    const { ledger } = setup();
    Effect.runSync(ledger.createRun(run({ calls: [call(), call({ id: 'c2', seq: 2, status: 'succeeded' })] })));
    Effect.runSync(ledger.createRun(run({ id: 'run_2', startedAt: 2_000 })));
    Effect.runSync(ledger.createRun(run({ id: 'run_other', originThreadId: 'thr_x' })));
    Effect.runSync(
      ledger.finishRun(
        'run_1',
        { status: 'failed', finishedAt: 3_000, updatedAt: 3_000, error: 'boom', returnBytes: 12, spilledPath: '/x.json' },
        '{"partial":true}',
      ),
    );

    const summaries = Effect.runSync(ledger.listRunsForThread('thr_o'));
    expect(summaries.map(runIdOf)).toEqual(['run_2', 'run_1']);
    expect(summaries[1]).toMatchObject({ status: 'failed', error: 'boom', callCount: 2, runningCallCount: 1 });

    const running = Effect.runSync(ledger.listRunningRuns());
    expect(running.map(runIdOf).sort()).toEqual(['run_2', 'run_other']);
    expect(Effect.runSync(ledger.getRun('run_1'))).toMatchObject({
      status: 'failed',
      finishedAt: 3_000,
      returnBytes: 12,
      spilledPath: '/x.json',
      resultJson: '{"partial":true}',
    });
    expect(Effect.runSync(ledger.getRun('missing'))).toBeNull();
  });

  it('settles a call, its journal entry and run updatedAt together', () => {
    const { ledger } = setup();
    Effect.runSync(ledger.createRun(run({ calls: [call()] })));
    Effect.runSync(
      ledger.settleCall(
        'run_1',
        call({ status: 'succeeded', finishedAt: 1_400 }),
        journalEntry({ status: 'succeeded', resultJson: '"ok"', updatedAt: 1_400 }),
        1_400,
      ),
    );
    expect(Effect.runSync(ledger.getRun('run_1'))).toMatchObject({ updatedAt: 1_400, calls: [{ status: 'succeeded' }] });
    expect(Effect.runSync(ledger.listJournalEntries('run_1'))).toMatchObject([{ status: 'succeeded', resultJson: '"ok"' }]);
  });

  it('records, lists and deletes worktree rows', () => {
    const ledger = memoryLedger();
    Effect.runSync(ledger.recordWorktree({ environmentId: 'env_a', runId: 'run_1', branch: 'cm/a', createdAt: 2 }));
    Effect.runSync(ledger.recordWorktree({ environmentId: 'env_b', runId: 'run_2', branch: 'cm/b', createdAt: 1 }));
    expect(Effect.runSync(ledger.listWorktreesForRun('run_1'))).toEqual([
      { environmentId: 'env_a', runId: 'run_1', branch: 'cm/a', createdAt: 2 },
    ]);
    expect(Effect.runSync(ledger.listAllWorktrees()).map((w) => w.environmentId)).toEqual(['env_b', 'env_a']);
    Effect.runSync(ledger.deleteWorktreeRecord('env_a'));
    expect(Effect.runSync(ledger.listAllWorktrees()).map((w) => w.environmentId)).toEqual(['env_b']);
  });

  it('is idempotent across re-creation on the same database', () => {
    const db = memoryDb();
    const first = createSqliteLedger(db, () => {});
    Effect.runSync(first.createRun(run()));
    const second = createSqliteLedger(db, () => {});
    expect(Effect.runSync(second.getRun('run_1'))?.id).toBe('run_1');
  });

  it('coalesces log signals and flushes them', () => {
    const { ledger, published } = setup(10_000);
    Effect.runSync(ledger.createRun(run()));
    for (let i = 0; i < 5; i += 1) Effect.runSync(ledger.appendLog('run_1', `line ${i}`));
    expect(published).toHaveLength(1);
    ledger.flush();
    expect(published).toHaveLength(2);
    expect(Effect.runSync(ledger.getRun('run_1'))?.logs).toHaveLength(5);
  });

  it('ignores calls and logs for unknown runs', () => {
    const { ledger, published } = setup();
    Effect.runSync(ledger.upsertCall('missing', call()));
    Effect.runSync(ledger.appendLog('missing', 'x'));
    expect(published).toHaveLength(0);
  });

  it('persists resumedFromRunId and cached call flags across reopen', () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), 'bb-codemode-ledger-')), 'ledger.sqlite');
    const first = openFileDb(dbPath);
    try {
      const ledger = createSqliteLedger(first.sql, () => {});
      Effect.runSync(ledger.createRun(run({ id: 'run_prev', startedAt: 1_000, calls: [call({ id: 'c0', seq: 1 })] })));
      Effect.runSync(
        ledger.createRun(
          run({
            id: 'run_resumed',
            startedAt: 2_000,
            resumedFromRunId: 'run_prev',
            calls: [
              call({ id: 'c1', seq: 1, status: 'succeeded', cached: true }),
              call({ id: 'c2', seq: 2, status: 'running', cached: false }),
            ],
          }),
        ),
      );
      Effect.runSync(ledger.upsertCall('run_resumed', call({ id: 'c2', seq: 2, status: 'succeeded', cached: false })));
      Effect.runSync(ledger.upsertCall('run_resumed', call({ id: 'c3', seq: 3, status: 'succeeded', cached: true })));
    } finally {
      first.close();
    }

    const second = openFileDb(dbPath);
    try {
      const ledger = createSqliteLedger(second.sql, () => {});
      const resumed = Effect.runSync(ledger.getRun('run_resumed'));
      expect(resumed?.resumedFromRunId).toBe('run_prev');
      expect(resumed?.calls.map((c) => [c.id, c.cached])).toEqual([
        ['c1', true],
        ['c2', false],
        ['c3', true],
      ]);

      const prev = Effect.runSync(ledger.getRun('run_prev'));
      expect(prev?.resumedFromRunId).toBeNull();
      expect(prev?.calls.map((c) => [c.id, c.cached])).toEqual([['c0', false]]);

      const summaries = Effect.runSync(ledger.listRunsForThread('thr_o'));
      expect(summaries.map((s) => [s.id, s.resumedFromRunId])).toEqual([
        ['run_resumed', 'run_prev'],
        ['run_prev', null],
      ]);

      const running = Effect.runSync(ledger.listRunningRuns());
      expect(running.map((r) => [r.id, r.resumedFromRunId])).toEqual([
        ['run_prev', null],
        ['run_resumed', 'run_prev'],
      ]);
    } finally {
      second.close();
    }
  });

  it('upserts journal entries and lists them in seq order across reopen', () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), 'bb-codemode-journal-')), 'ledger.sqlite');
    const first = openFileDb(dbPath);
    try {
      const ledger = createSqliteLedger(first.sql, () => {});
      Effect.runSync(ledger.createRun(run({ id: 'run_1' })));
      Effect.runSync(
        ledger.recordJournalEntry(
          journalEntry({ seq: 3, kind: 'mcp', durability: 'mutation', label: 'send', argsHash: 'h3', status: 'failed', error: 'denied', threadId: null, createdAt: 1_300, updatedAt: 1_350 }),
        ),
      );
      Effect.runSync(
        ledger.recordJournalEntry(
          journalEntry({ seq: 1, label: 'plan', argsHash: 'h1', status: 'running', createdAt: 1_100, updatedAt: 1_100 }),
        ),
      );
      Effect.runSync(
        ledger.recordJournalEntry(
          journalEntry({ seq: 2, kind: 'llm', durability: 'read', label: 'synth', argsHash: 'h2', status: 'succeeded', resultJson: '"ok"', threadId: null, createdAt: 1_200, updatedAt: 1_250 }),
        ),
      );
      // Upsert seq 1: status/resultJson/threadId/updatedAt update while createdAt stays original.
      Effect.runSync(
        ledger.recordJournalEntry(
          journalEntry({
            seq: 1,
            label: 'plan',
            argsHash: 'h1',
            status: 'succeeded',
            resultJson: '{"steps":[1,2]}',
            threadId: 'thr_w1',
            createdAt: 9_999,
            updatedAt: 1_400,
          }),
        ),
      );
      Effect.runSync(
        ledger.finishRun(
          'run_1',
          { status: 'succeeded', returnBytes: 18, updatedAt: 1_500, finishedAt: 1_500, error: null },
          '{"summary":"done"}',
        ),
      );
      Effect.runSync(ledger.recordJournalEntry(journalEntry({ runId: 'missing', seq: 1 })));
    } finally {
      first.close();
    }

    const second = openFileDb(dbPath);
    try {
      const ledger = createSqliteLedger(second.sql, () => {});
      expect(Effect.runSync(ledger.getRun('run_1'))?.resultJson).toBe('{"summary":"done"}');
      const entries = Effect.runSync(ledger.listJournalEntries('run_1'));
      expect(entries.map((e) => e.seq)).toEqual([1, 2, 3]);
      expect(entries[0]).toEqual({
        runId: 'run_1',
        seq: 1,
        kind: 'agent',
        durability: 'agent',
        label: 'plan',
        argsHash: 'h1',
        status: 'succeeded',
        inputJson: null,
        resultJson: '{"steps":[1,2]}',
        error: null,
        threadId: 'thr_w1',
        createdAt: 1_100,
        updatedAt: 1_400,
      });
      expect(entries[1]).toMatchObject({ seq: 2, kind: 'llm', durability: 'read', resultJson: '"ok"', threadId: null });
      expect(entries[2]).toMatchObject({ seq: 3, kind: 'mcp', durability: 'mutation', status: 'failed', error: 'denied' });
      expect(Effect.runSync(ledger.listJournalEntries('missing'))).toEqual([]);
    } finally {
      second.close();
    }
  });

  it('persists journal inputJson across reopen alongside resultJson', () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), 'bb-cm-input-')), 'ledger.sqlite');

    const first = openFileDb(dbPath);
    try {
      const ledger = createSqliteLedger(first.sql, () => {});
      Effect.runSync(ledger.createRun(run({ id: 'run_1' })));
      Effect.runSync(
        ledger.recordJournalEntry(
          journalEntry({
            seq: 1,
            kind: 'workspace',
            durability: 'mutation',
            label: 'workspace.exec: git status',
            inputJson: '{"op":"exec","cmd":"git status"}',
            resultJson: '{"exitCode":0,"stdout":"clean","stderr":""}',
          }),
        ),
      );
    } finally {
      first.close();
    }

    const second = openFileDb(dbPath);
    try {
      const ledger = createSqliteLedger(second.sql, () => {});
      const entries = Effect.runSync(ledger.listJournalEntries('run_1'));
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        label: 'workspace.exec: git status',
        inputJson: '{"op":"exec","cmd":"git status"}',
        resultJson: '{"exitCode":0,"stdout":"clean","stderr":""}',
      });
    } finally {
      second.close();
    }
  });

  it('migrates pre-existing Slice 1 tables without altering cm_runs or cm_calls', () => {
    const db = memoryDb();
    for (const statement of LEDGER_MIGRATIONS.slice(0, 4)) db.exec(statement);
    db.prepare(
      `INSERT INTO cm_runs (id, origin_thread_id, project_id, environment_id, label, status, phase, backgrounded,
         started_at, updated_at, finished_at, return_bytes, spilled_path, error, logs)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('run_legacy', 'thr_o', 'prj_1', 'env_1', 'legacy', 'succeeded', null, 0, 100, 200, 200, 2, null, null, '[]');
    db.prepare(
      `INSERT INTO cm_calls (run_id, id, seq, kind, durability, label, phase, status, provider_id, model,
         reasoning_level, thread_id, worktree_branch, clamped_full, breaker_tripped, started_at, finished_at, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('run_legacy', 'c_legacy', 1, 'agent', 'agent', 'old', null, 'succeeded', 'codex', 'gpt-5.5', null, 'thr_w', null, 0, 0, 110, 190, null);

    const ledger = createSqliteLedger(db, () => {});
    const legacy = Effect.runSync(ledger.getRun('run_legacy'));
    expect(legacy?.resumedFromRunId).toBeNull();
    expect(legacy?.calls[0]?.cached).toBe(false);
    expect(Effect.runSync(ledger.listJournalEntries('run_legacy'))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// ResultRegistry
// ---------------------------------------------------------------------------

const scoreSchema = {
  type: 'object',
  properties: { score: { type: 'number' }, verdict: { type: 'string' } },
  required: ['score', 'verdict'],
  additionalProperties: false,
};

describe('ResultRegistry', () => {
  it('returns exact Ajv paths in-turn and accepts the corrected value', () => {
    const registry = makeResultRegistry();
    registry.register('c1', compileStructuredSchema(scoreSchema));
    registry.bindThread('c1', 'thr_w');

    const rejected = registry.submit({ threadId: 'thr_w' }, { value: { score: 'high', verdict: 'ok' } });
    expect(rejected).toEqual({ kind: 'rejected', issues: ['/score: must be number'] });
    expect(formatResultReply(rejected)).toMatchObject({ isError: true });
    expect(formatResultReply(rejected).text).toContain('/score: must be number');
    expect(registry.accepted('c1')).toBeNull();

    const accepted = registry.submit({ threadId: 'thr_w' }, { value: { score: 9, verdict: 'ok' } });
    expect(accepted).toEqual({ kind: 'accepted', value: { score: 9, verdict: 'ok' } });
    expect(registry.accepted('c1')).toEqual({ value: { score: 9, verdict: 'ok' } });

    registry.unregister('c1');
    expect(registry.submit({ threadId: 'thr_w' }, { value: {} })).toEqual({ kind: 'not-registered' });
  });

  it('wraps non-object roots under value', () => {
    const registry = makeResultRegistry();
    registry.register('c1', compileStructuredSchema({ type: 'array', items: { type: 'string' } }));
    expect(registry.submit({ callId: 'c1' }, { value: ['a', 'b'] })).toEqual({ kind: 'accepted', value: ['a', 'b'] });
    expect(registry.submit({ callId: 'c1' }, { value: [1] })).toEqual({ kind: 'rejected', issues: ['/0: must be string'] });
  });
});

// ---------------------------------------------------------------------------
// Workers
// ---------------------------------------------------------------------------

const workerRequest = (overrides: Partial<SpawnWorkerRequest> = {}): SpawnWorkerRequest => ({
  runId: 'run_1',
  callId: 'c1',
  originThreadId: 'thr_o',
  projectId: 'prj_1',
  environmentId: 'env_1',
  label: 'reviewer',
  prompt: 'Review the diff.',
  providerId: 'codex',
  model: 'gpt-5.5',
  reasoningLevel: 'high',
  permissionMode: 'auto',
  schema: null,
  depth: 1,
  ...overrides,
});

const workersLayer = (host: FakePluginHost, registry: ResultRegistryInterface = makeResultRegistry()) =>
  makeWorkersLayer(host.bb, registry, { retryDecisionPoll: { attempts: 1, interval: '1 millis' } });

/** Spawns a worker and awaits its first turn, as the engine does. */
const spawnAndWait = (request: SpawnWorkerRequest) =>
  Effect.gen(function* () {
    const workers = yield* Workers;
    const worker = yield* workers.spawnThread(request);
    return yield* workers.waitForTurn({ worker });
  });

const waitForWorker = (worker: SpawnedWorker, timeoutMs?: number) =>
  Effect.gen(function* () {
    const workers = yield* Workers;
    return yield* workers.waitForTurn({ worker, ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
  });

describe('Workers adapter', () => {
  it.effect('spawns a visible child with notifications off and forwards session options and submission', () => {
    const host = makeRig();
    spawnReplying(host, 'thr_worker', 'Looks good.');
    return Effect.gen(function* () {
      const workers = yield* Workers;
      const result = yield* spawnAndWait(
        workerRequest({
          sessionOptions: { fast: true, effort: 'high', budget: 3, nested: { no: 1 } },
          pluginSubmission: { pluginId: 'prompt-library', data: { promptId: 'p1' } },
        }),
      );
      expect(result).toEqual({ threadId: 'thr_worker', text: 'Looks good.' });
      expect(sdkArgs(host, 'threads.spawn')[0]).toMatchObject({
        projectId: 'prj_1',
        environment: { type: 'reuse', environmentId: 'env_1' },
        parentThreadId: 'thr_o',
        parentNotifications: 'off',
        visibility: 'visible',
        providerId: 'codex',
        model: 'gpt-5.5',
        reasoningLevel: 'high',
        permissionMode: 'auto',
        pluginMetadata: { bbCodemodeWorker: 1, runId: 'run_1', callId: 'c1', depth: 1, structured: false },
        sessionOptions: { fast: true, effort: 'high', budget: '3' },
        pluginSubmission: { pluginId: 'prompt-library', data: { promptId: 'p1' } },
      });
      expect(sdkArgs(host, 'threads.archive')).toHaveLength(0);
      yield* workers.stopAndArchive('thr_worker');
      expect(sdkArgs(host, 'threads.stop')).toEqual([expect.objectContaining({ threadId: 'thr_worker' })]);
      expect(sdkArgs(host, 'threads.archive')).toEqual([expect.objectContaining({ threadId: 'thr_worker' })]);
    }).pipe(Effect.provide(workersLayer(host)));
  });

  it.effect('buffers a turn that ends before waitForTurn and preserves threadId on timeout', () => {
    const host = makeRig();
    stubSdk(host.harness.sdk, { threads: { spawn: async () => makeThread({ id: 'thr_live_timeout' }) } });
    return Effect.gen(function* () {
      const workers = yield* Workers;
      const worker = yield* workers.spawnThread(workerRequest());
      expect(worker.threadId).toBe('thr_live_timeout');
      const fiber = yield* Effect.forkChild(Effect.flip(waitForWorker(worker, 5_000)));
      yield* TestClock.adjust('4 seconds');
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust('2 seconds');
      const err = yield* Fiber.join(fiber);
      expect(err).toMatchObject({
        _tag: 'Codemode.WorkerFailed',
        threadId: 'thr_live_timeout',
        reason: expect.stringContaining('Timed out after 5000 ms.'),
      });
    }).pipe(Effect.provide(workersLayer(host)));
  });

  it.effect('stops the thread when waitForTurn is interrupted, leaving archive to the caller', () => {
    const host = makeRig();
    return Effect.gen(function* () {
      const workers = yield* Workers;
      const worker = yield* workers.spawnThread(workerRequest());
      const fiber = yield* Effect.forkChild(waitForWorker(worker));
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(fiber);
      expect(sdkArgs(host, 'threads.stop')).toEqual([expect.objectContaining({ threadId: 'thr_worker' })]);
      expect(sdkArgs(host, 'threads.archive')).toHaveLength(0);
    }).pipe(Effect.provide(workersLayer(host)));
  });

  it.effect('settles waitForTurn with WorkerFailed when the worker thread is archived', () => {
    const host = makeRig();
    return Effect.gen(function* () {
      const workers = yield* Workers;
      const worker = yield* workers.spawnThread(workerRequest());
      yield* archivedNow(host, 'thr_worker');
      const err = yield* Effect.flip(workers.waitForTurn({ worker }));
      expect(err).toMatchObject({
        _tag: 'Codemode.WorkerFailed',
        threadId: 'thr_worker',
        isRateLimit: false,
        reason: expect.stringContaining('archived'),
      });
    }).pipe(Effect.provide(workersLayer(host)));
  });

  it.effect('validates bb_code_result in-turn and returns the accepted structured value', () => {
    const registry = makeResultRegistry();
    const host = makeRig();
    return Effect.gen(function* () {
      const workers = yield* Workers;
      const worker = yield* workers.spawnThread(workerRequest({ schema: scoreSchema }));
      const wrong = formatResultReply(registry.submit({ threadId: 'thr_worker' }, { value: { score: '7' } })).text;
      const right = formatResultReply(registry.submit({ threadId: 'thr_worker' }, { value: { score: 7, verdict: 'pass' } })).text;
      yield* idleNow(host, 'thr_worker', 'Submitted.');
      const result = yield* workers.waitForTurn({ worker });
      expect(result.structuredValue).toEqual({ score: 7, verdict: 'pass' });
      expect(wrong).toContain('/score: must be number');
      expect(wrong).toContain("(root): must have required property 'verdict'");
      expect(right).toBe('Result accepted. End your turn now.');
      expect(sdkArgs(host, 'threads.spawn')[0]).toMatchObject({
        prompt: expect.stringContaining('bb_code_result'),
        pluginMetadata: { structured: true },
      });
      expect(sdkArgs(host, 'threads.send')).toHaveLength(0);
      expect(registry.submit({ threadId: 'thr_worker' }, { value: {} })).toEqual({ kind: 'not-registered' });
    }).pipe(Effect.provide(workersLayer(host, registry)));
  });

  it.effect('sends a corrective follow-up when the worker forgets bb_code_result', () => {
    const registry = makeResultRegistry();
    const host = makeRig();
    spawnReplying(host, 'thr_worker', 'Score 8, pass.');
    stubSdk(host.harness.sdk, {
      threads: {
        send: async () => {
          later(() => {
            registry.submit({ threadId: 'thr_worker' }, { value: { score: 8, verdict: 'pass' } });
            return emitIdle(host, 'thr_worker', 'Done.');
          });
          return sentResponse();
        },
      },
    });
    return Effect.gen(function* () {
      const result = yield* spawnAndWait(workerRequest({ schema: scoreSchema }));
      expect(result).toEqual({ threadId: 'thr_worker', text: 'Done.', structuredValue: { score: 8, verdict: 'pass' } });
      const sends = sdkArgs(host, 'threads.send');
      expect(sends).toHaveLength(1);
      expect(sends[0]).toMatchObject({
        threadId: 'thr_worker',
        mode: 'queue-if-active',
        input: [{ text: expect.stringContaining('without an accepted `bb_code_result` call') }],
      });
    }).pipe(Effect.provide(workersLayer(host, registry)));
  });

  it.effect('fails with SchemaInvalid after two unanswered corrections', () => {
    const host = makeRig();
    spawnReplying(host, 'thr_worker', 'no tool');
    stubSdk(host.harness.sdk, {
      threads: {
        send: async () => {
          later(() => emitIdle(host, 'thr_worker', 'still no tool'));
          return sentResponse();
        },
      },
    });
    return Effect.gen(function* () {
      const error = yield* Effect.flip(spawnAndWait(workerRequest({ schema: scoreSchema })));
      expect(error).toMatchObject({ _tag: 'Codemode.SchemaInvalid', label: 'reviewer', lastOutput: 'still no tool' });
      expect(sdkArgs(host, 'threads.send')).toHaveLength(2);
    }).pipe(Effect.provide(workersLayer(host)));
  });

  it.effect('keeps threads open between turns and reuses them with sendAndWait', () => {
    const host = makeRig();
    spawnReplying(host, 'thr_worker', 'ready');
    stubSdk(host.harness.sdk, {
      threads: {
        send: async () => {
          later(() => emitIdle(host, 'thr_worker', 'fixed'));
          return sentResponse();
        },
      },
    });
    return Effect.gen(function* () {
      const workers = yield* Workers;
      yield* spawnAndWait(workerRequest());
      const next = yield* workers.sendAndWait({ threadId: 'thr_worker', runId: 'run_1', callId: 'c2', prompt: 'Fix it.', schema: null });
      expect(next.text).toBe('fixed');
      expect(sdkArgs(host, 'threads.archive')).toHaveLength(0);
      yield* workers.stopAndArchive('thr_worker');
      expect(sdkArgs(host, 'threads.archive')).toHaveLength(1);
    }).pipe(Effect.provide(workersLayer(host)));
  });

  it.effect('injects owns scope block on spawnThread and one-line reminder on sendAndWait', () => {
    const host = makeRig();
    spawnReplying(host, 'thr_worker', 'ready');
    stubSdk(host.harness.sdk, {
      threads: {
        send: async () => {
          later(() => emitIdle(host, 'thr_worker', 'updated'));
          return sentResponse();
        },
      },
    });
    return Effect.gen(function* () {
      const workers = yield* Workers;
      yield* spawnAndWait(workerRequest({ prompt: 'Edit auth.', owns: ['src/auth/**', 'README.md'] }));
      expect(sdkArgs(host, 'threads.spawn')[0]).toEqual(
        expect.objectContaining({
          prompt: expect.stringMatching(/Edit auth\.[\s\S]*File write scope \(owns\):[\s\S]*- src\/auth\/\*\*[\s\S]*- README\.md/),
        }),
      );

      yield* workers.sendAndWait({
        threadId: 'thr_worker',
        runId: 'run_1',
        callId: 'c2',
        prompt: 'Add tests.',
        schema: null,
        owns: ['src/auth/**', 'README.md'],
      });
      expect(sdkArgs(host, 'threads.send')[0]).toEqual(
        expect.objectContaining({
          input: [
            expect.objectContaining({
              text: expect.stringMatching(
                /Add tests\.[\s\S]*Reminder: restrict file edits to your declared write scope \(src\/auth\/\*\*, README\.md\)/,
              ),
            }),
          ],
        }),
      );
    }).pipe(Effect.provide(workersLayer(host)));
  });

  it.effect('reports a failed turn as WorkerFailed with rate-limit detection when provider-retry is absent', () => {
    const host = makeRig();
    return Effect.gen(function* () {
      const workers = yield* Workers;
      const worker = yield* workers.spawnThread(workerRequest());
      yield* failedNow(host, 'thr_worker', 'Rate limit reached for gpt-5.5');
      const error = yield* Effect.flip(workers.waitForTurn({ worker }));
      expect(error).toMatchObject({ _tag: 'Codemode.WorkerFailed', threadId: 'thr_worker', isRateLimit: true });
      expect(yield* workers.checkRetryDecision('thr_worker')).toEqual({
        status: 'none',
        isRateLimit: false,
        resetAtMs: null,
        reason: null,
      });
    }).pipe(Effect.provide(workersLayer(host)));
  });

  it.effect('rides through a failure provider-retry is retrying', () => {
    const host = makeRig();
    stubSdk(host.harness.sdk, {
      plugins: {
        callRpc: async (args) => {
          expect(args).toMatchObject({ pluginId: 'provider-retry', method: 'decision.get' });
          later(() => emitIdle(host, 'thr_worker', 'recovered'));
          return args.outputSchema.parse({
            requestId: 'r1',
            observedAt: Date.now() + 60_000,
            availability: { kind: 'blocked', retryAt: 9_000 },
            decision: { kind: 'retry', reason: 'overloaded', sendAt: 9_000 },
          });
        },
      },
    });
    return Effect.gen(function* () {
      const workers = yield* Workers;
      const worker = yield* workers.spawnThread(workerRequest());
      yield* failedNow(host, 'thr_worker', 'overloaded');
      expect((yield* workers.waitForTurn({ worker })).text).toBe('recovered');
      expect(yield* workers.checkRetryDecision('thr_worker')).toEqual({
        status: 'retrying',
        isRateLimit: true,
        resetAtMs: 9_000,
        reason: 'overloaded',
      });
    }).pipe(Effect.provide(workersLayer(host)));
  });

  it.effect('resolves origin defaults and caches provider capabilities', () => {
    const host = makeRig();
    return Effect.gen(function* () {
      const workers = yield* Workers;
      expect(yield* workers.resolveDefaults('thr_o')).toEqual({
        providerId: 'codex',
        model: 'gpt-5.5',
        reasoningLevel: 'high',
        permissionMode: 'auto',
        projectId: 'prj_1',
        environmentId: 'env_origin',
        hostId: 'host_1',
        rootPath: '/repo',
      });
      const first = yield* workers.listProviders('env_1');
      yield* workers.listProviders('env_1');
      expect(first).toContainEqual({ id: 'acp-antigravity', available: true, permissionModes: ['full'] });
      expect(sdkArgs(host, 'providers.list')).toHaveLength(1);
      expect(sdkArgs(host, 'providers.list')[0]).toMatchObject({ environmentId: 'env_1' });
    }).pipe(Effect.provide(workersLayer(host)));
  });

  it.effect('notifyOrigin steers agent-only, returns the queued message id and cancels it via queuedMessages.delete', () => {
    const host = makeRig();
    stubSdk(host.harness.sdk, { threads: { send: async () => queuedResponse('qm_1') } });
    return Effect.gen(function* () {
      const workers = yield* Workers;
      const queuedId = yield* workers.notifyOrigin({ threadId: 'thr_o', message: 'Run finished.' });
      expect(queuedId).toBe('qm_1');
      expect(sdkArgs(host, 'threads.send')).toEqual([
        {
          threadId: 'thr_o',
          mode: 'steer-if-active',
          input: [{ type: 'text', text: 'Run finished.', mentions: [], visibility: 'agent-only' }],
        },
      ]);
      yield* workers.cancelQueuedNotification({ threadId: 'thr_o', queuedMessageId: 'qm_1' });
      expect(sdkArgs(host, 'threads.queuedMessages.delete')).toEqual([
        expect.objectContaining({ threadId: 'thr_o', queuedMessageId: 'qm_1' }),
      ]);
    }).pipe(Effect.provide(workersLayer(host)));
  });

  it.effect('notifyOrigin returns null when delivered at once or when the send fails', () => {
    const host = makeRig();
    return Effect.gen(function* () {
      const workers = yield* Workers;
      expect(yield* workers.notifyOrigin({ threadId: 'thr_o', message: 'done' })).toBeNull();
      stubSdk(host.harness.sdk, {
        threads: {
          send: async () => {
            throw new HttpError(500, 'boom');
          },
        },
      });
      expect(yield* workers.notifyOrigin({ threadId: 'thr_o', message: 'done' })).toBeNull();
      expect(host.harness.logEntries).toContainEqual(
        expect.objectContaining({ level: 'warn', message: expect.stringContaining('notifying thr_o failed') }),
      );
    }).pipe(Effect.provide(workersLayer(host)));
  });

  it.effect('stopAndArchive retries archive 409 conflicts on a schedule, then succeeds', () => {
    const host = makeRig();
    let attempts = 0;
    stubSdk(host.harness.sdk, {
      threads: {
        archive: async ({ threadId }) => {
          attempts += 1;
          if (attempts <= 2) throw new HttpError(409, 'thread is busy');
          return archiveResponse(threadId);
        },
      },
    });
    return Effect.gen(function* () {
      const workers = yield* Workers;
      const fiber = yield* Effect.forkChild(workers.stopAndArchive('thr_busy'));
      yield* driveClock(fiber, '500 millis', 4);
      expect(attempts).toBe(3);
      expect(sdkArgs(host, 'threads.stop')).toHaveLength(1);
      expect(warnings(host)).toEqual([]);
    }).pipe(Effect.provide(workersLayer(host)));
  });

  it.effect('stopAndArchive drains queued messages before stopping and archiving a paused worker', () => {
    const host = makeRig();
    const order: string[] = [];
    stubSdk(host.harness.sdk, {
      threads: {
        queuedMessages: {
          list: async () => [makeQueueEntry({ id: 'qmsg_1' }), makeQueueEntry({ id: 'qmsg_2' })],
          delete: async ({ queuedMessageId }) => {
            order.push(`delete:${queuedMessageId}`);
            if (queuedMessageId === 'qmsg_1') throw new HttpError(404, 'already gone');
            return operationResponse();
          },
        },
        stop: async () => {
          order.push('stop');
          return stopResponse();
        },
        archive: async ({ threadId }) => {
          order.push('archive');
          return archiveResponse(threadId);
        },
      },
    });
    return Effect.gen(function* () {
      const workers = yield* Workers;
      yield* workers.stopAndArchive('thr_paused');
      expect(order).toEqual(['delete:qmsg_1', 'delete:qmsg_2', 'stop', 'archive']);
      expect(sdkArgs(host, 'threads.queuedMessages.list')).toEqual([
        expect.objectContaining({ threadId: 'thr_paused' }),
      ]);
      expect(sdkArgs(host, 'threads.queuedMessages.delete')).toEqual([
        { threadId: 'thr_paused', queuedMessageId: 'qmsg_1' },
        { threadId: 'thr_paused', queuedMessageId: 'qmsg_2' },
      ]);
      expect(warnings(host)).toEqual([]);
    }).pipe(Effect.provide(workersLayer(host)));
  });
});

// ---------------------------------------------------------------------------
// WorkspaceHost
// ---------------------------------------------------------------------------

const fastWorktrees = { worktreePoll: '1 millis', worktreeReadyTimeout: '200 millis', worktreeDeleteTimeout: '200 millis' } as const;

const workspaceLayer = (host: FakePluginHost, ledger: SqliteLedger, options = {}) =>
  makeWorkspaceHostLayer(host.bb, { ...fastWorktrees, ...options }).pipe(Layer.provide(Layer.succeed(Ledger, ledger)));

/** `environments.get` that reports `creating` for `creatingPolls` polls, then ready, and 404 once deleted. */
const stubWorktreeLifecycle = (host: FakePluginHost, creatingPolls: number) => {
  const state = { gets: 0, deleted: false, deletePolls: 0 };
  stubSdk(host.harness.sdk, {
    environments: {
      delete: async () => {
        state.deleted = true;
        return operationResponse();
      },
      get: async ({ environmentId }) => {
        if (state.deleted) {
          state.deletePolls += 1;
          if (state.deletePolls === 1) return makeEnvironment({ id: environmentId, status: 'creating' });
          throw new HttpError(404, 'not found');
        }
        state.gets += 1;
        return state.gets <= creatingPolls
          ? makeEnvironment({ id: environmentId, path: null, status: 'creating' })
          : makeEnvironment({ id: environmentId, path: '/wt/a', status: 'ready', branchName: 'codemode/a' });
      },
    },
  });
  return state;
};

const acquireAndRecord = (ledger: SqliteLedger, label: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* WorkspaceHost;
      const lease = yield* host.acquireWorktree({ projectId: 'prj_1', hostId: 'host_1', label, baseBranch: 'main' });
      yield* ledger.recordWorktree({ environmentId: lease.environmentId, runId: 'run_1', branch: lease.branchName, createdAt: 1 });
      return { lease, recordedInsideScope: yield* ledger.listAllWorktrees() };
    }),
  );

describe('WorkspaceHost adapter', () => {
  it.live('waits through creating to ready, deletes the environment on scope exit and drops its ledger row', () => {
    const host = makeRig();
    const ledger = memoryLedger();
    const state = stubWorktreeLifecycle(host, 2);
    return Effect.gen(function* () {
      const { lease, recordedInsideScope } = yield* acquireAndRecord(ledger, 'fixer');
      expect(lease).toEqual({ environmentId: 'env_wt', hostId: 'host_1', path: '/wt/a', branchName: 'codemode/a' });
      expect(state.gets).toBe(3);
      expect(state.deletePolls).toBe(2);
      expect(recordedInsideScope).toHaveLength(1);
      expect(yield* ledger.listAllWorktrees()).toEqual([]);
      expect(sdkArgs(host, 'environments.delete')).toEqual([expect.objectContaining({ environmentId: 'env_wt' })]);
      expect(sdkArgs(host, 'environments.experimental_create')[0]).toMatchObject({
        projectId: 'prj_1',
        hostId: 'host_1',
        provider: { id: 'git-worktree', inputs: { branch: { kind: 'named', name: 'main' } } },
        name: 'fixer',
        hold: 'user',
      });
    }).pipe(Effect.provide(workspaceLayer(host, ledger)));
  });

  it.live('keeps the ledger row when the worktree delete fails so the boot sweep can retry', () => {
    const host = makeRig();
    const ledger = memoryLedger();
    stubSdk(host.harness.sdk, {
      environments: {
        get: async ({ environmentId }) => makeEnvironment({ id: environmentId, path: '/wt/b', status: 'ready' }),
        delete: async () => {
          throw new HttpError(500, 'host offline');
        },
      },
    });
    return Effect.gen(function* () {
      yield* acquireAndRecord(ledger, 'leaky');
      expect((yield* ledger.listAllWorktrees()).map(environmentIdOf)).toEqual(['env_wt']);
      expect(host.harness.logEntries).toContainEqual(
        expect.objectContaining({ level: 'warn', message: expect.stringContaining('deleting worktree env_wt failed') }),
      );
    }).pipe(Effect.provide(workspaceLayer(host, ledger)));
  });

  it.live('deleteWorktreeEnvironment retries 409 conflicts, then confirms the environment is gone', () => {
    const host = makeRig();
    let deletes = 0;
    stubSdk(host.harness.sdk, {
      environments: {
        delete: async () => {
          deletes += 1;
          if (deletes <= 2) throw new HttpError(409, 'environment busy');
          return operationResponse();
        },
        get: async ({ environmentId }) => makeEnvironment({ id: environmentId, status: 'destroyed' }),
      },
    });
    return Effect.gen(function* () {
      expect(yield* deleteWorktreeEnvironment(host.bb, 'env_busy', { pollInterval: '1 millis', deleteTimeout: '200 millis' })).toBe(true);
      expect(deletes).toBe(3);
    });
  });

  it.live('deletes the environment when the worktree never becomes ready', () => {
    const host = makeRig();
    let deleted = false;
    stubSdk(host.harness.sdk, {
      environments: {
        delete: async () => {
          deleted = true;
          return operationResponse();
        },
        get: async ({ environmentId }) =>
          deleted
            ? makeEnvironment({ id: environmentId, path: null, status: 'destroyed' })
            : makeEnvironment({ id: environmentId, path: null, status: 'error', statusMessage: 'git worktree add failed' }),
      },
    });
    return Effect.gen(function* () {
      const workspace = yield* WorkspaceHost;
      const error = yield* Effect.flip(
        Effect.scoped(workspace.acquireWorktree({ projectId: 'prj_1', hostId: 'host_1', label: 'x' })),
      );
      expect(error).toMatchObject({ _tag: 'Codemode.WorktreeFailed', phase: 'ready', reason: 'git worktree add failed' });
      expect(sdkArgs(host, 'environments.delete')).toEqual([expect.objectContaining({ environmentId: 'env_wt' })]);
    }).pipe(Effect.provide(workspaceLayer(host, memoryLedger())));
  });

  it.live('times out a worktree stuck in creating and deletes it', () => {
    const host = makeRig();
    stubWorktreeLifecycle(host, Number.POSITIVE_INFINITY);
    return Effect.gen(function* () {
      const workspace = yield* WorkspaceHost;
      const error = yield* Effect.flip(
        Effect.scoped(workspace.acquireWorktree({ projectId: 'prj_1', hostId: 'host_1', label: 'x' })),
      );
      expect(error).toMatchObject({ _tag: 'Codemode.WorktreeFailed', phase: 'ready', environmentId: 'env_wt' });
      expect(error.reason).toContain('not ready within');
      expect(sdkArgs(host, 'environments.delete')).toHaveLength(1);
    }).pipe(Effect.provide(workspaceLayer(host, memoryLedger(), { worktreeReadyTimeout: '20 millis' })));
  });

  it.effect('reads through bb.sdk.files, confines paths and runs host RPCs with hostId', () => {
    const host = makeRig({ hostRpc: answerHostRpc });
    const target = { hostId: 'host_1', rootPath: '/repo', environmentId: 'env_1' };
    return Effect.gen(function* () {
      const workspace = yield* WorkspaceHost;
      expect(yield* workspace.read(target, 'src/a.ts')).toBe('hello');
      expect(sdkArgs(host, 'files.read')[0]).toMatchObject({ hostId: 'host_1', rootPath: '/repo', path: '/repo/src/a.ts' });
      const escape = yield* Effect.flip(workspace.read(target, '../etc/passwd'));
      expect(escape).toMatchObject({ _tag: 'Codemode.HostExecFailed', operation: 'read' });
      expect((yield* workspace.exec(target, 'pnpm test', { timeoutMs: 1_000 })).stdout).toBe('ok');
      expect(yield* workspace.write(target, 'a.txt', 'hello')).toEqual({ bytes: 5 });
      expect(yield* workspace.list(target, 'src', 10)).toEqual(['src/a.ts']);
      expect(host.harness.experimental_hostRpcCalls[0]).toMatchObject({
        method: 'exec',
        input: { rootPath: '/repo', cmd: 'pnpm test', timeoutMs: 1_000 },
        hostId: 'host_1',
        timeoutMs: 16_000,
      });
      expect(host.harness.experimental_hostRpcCalls[2]).toMatchObject({
        method: 'listFiles',
        input: { rootPath: '/repo', query: 'src', limit: 10 },
        hostId: 'host_1',
      });
      const spilled = yield* workspace.spillToThreadStorage({ originThreadId: 'thr_o', runId: 'run/1', content: '{}' });
      expect(spilled).toBe('/store/thr_o/bb-codemode/run_1.json');
      expect(sdkArgs(host, 'files.write')[0]).toMatchObject({ hostId: 'host_1', path: spilled, createParents: true });
    }).pipe(Effect.provide(workspaceLayer(host, memoryLedger())));
  });

  it.effect('clamps exec maxOutputBytes and timeoutMs to hostContract bounds instead of rejecting', () => {
    const host = makeRig({ hostRpc: answerHostRpc });
    const target = { hostId: 'host_1', rootPath: '/repo', environmentId: 'env_1' };
    return Effect.gen(function* () {
      const workspace = yield* WorkspaceHost;
      yield* workspace.exec(target, 'pnpm test', { maxOutputBytes: 1_000_000, timeoutMs: 900_000 });
      yield* workspace.exec(target, 'echo hi', { maxOutputBytes: 128, timeoutMs: 10 });
      expect(host.harness.experimental_hostRpcCalls[0]).toMatchObject({
        method: 'exec',
        input: { rootPath: '/repo', cmd: 'pnpm test', maxOutputBytes: 262_144, timeoutMs: 600_000 },
        timeoutMs: 615_000,
      });
      expect(host.harness.experimental_hostRpcCalls[1]).toMatchObject({
        method: 'exec',
        input: { rootPath: '/repo', cmd: 'echo hi', maxOutputBytes: 1_024, timeoutMs: 100 },
        timeoutMs: 15_100,
      });
    }).pipe(Effect.provide(workspaceLayer(host, memoryLedger())));
  });

  it('resolveWithinRoot rejects escapes', () => {
    expect(resolveWithinRoot('/repo', 'a/../b.ts')).toBe('/repo/b.ts');
    expect(resolveWithinRoot('/repo/', '/repo/x')).toBe('/repo/x');
    expect(resolveWithinRoot('/repo', '../repo2/x')).toBeNull();
    expect(resolveWithinRoot('/repo', '/etc/passwd')).toBeNull();
  });
});

function answerHostRpc(call: ExperimentalFakeHostRpcCall): unknown {
  switch (call.method) {
    case 'exec':
      return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false, truncated: false };
    case 'writeFile':
      return { bytes: 5 };
    case 'listFiles':
      return { files: ['src/a.ts'], truncated: false };
    default:
      throw new Error(`unexpected host rpc ${call.method}`);
  }
}

// ---------------------------------------------------------------------------
// Synth
// ---------------------------------------------------------------------------

const synthRequest = (overrides: Partial<SynthRequest> = {}): SynthRequest => ({
  originThreadId: 'thr_o',
  projectId: 'prj_1',
  environmentId: 'env_1',
  runId: 'run_1',
  label: 'summarise',
  prompt: 'Summarise the findings.',
  input: { findings: ['a', 'b'] },
  schema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
  ...overrides,
});

const recordSpawnedThread = (spawned: string[]) => (threadId: string) =>
  Effect.sync(() => {
    spawned.push(threadId);
  });

const httpConfig: SynthConfig = { synthBaseUrl: 'https://llm.test/v1/', synthApiKey: 'sk-test', synthModel: 'cheap-1' };

const chatBodySchema = z.object({
  model: z.string().optional(),
  reasoning_effort: z.string().optional(),
  tools: z.unknown().optional(),
  messages: z.array(z.object({ role: z.string(), content: z.string() })),
});
type ChatBody = z.infer<typeof chatBodySchema>;

const parseChatBody = (init: RequestInit | undefined): ChatBody => {
  if (typeof init?.body !== 'string') throw new Error('Expected a JSON string request body.');
  return chatBodySchema.parse(JSON.parse(init.body));
};

const urlOf = (input: string | URL | Request): string => (input instanceof Request ? input.url : String(input));

const hasReasoningEffort = (body: ChatBody): boolean => body.reasoning_effort !== undefined;
const lacksReasoningEffort = (body: ChatBody): boolean => body.reasoning_effort === undefined;

const chatReply = (content: string) =>
  new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }), { status: 200 });

const synthEvents = (host: FakePluginHost, rows: Parameters<typeof itemStartedRow>[2][]) =>
  stubSdk(host.harness.sdk, {
    threads: { events: { list: async ({ threadId }) => rows.map((item, index) => itemStartedRow(threadId, index + 1, item)) } },
  });

describe('Synth adapter', () => {
  it.effect('Tier 1 posts a stateless completion, repairs once and validates the schema', () => {
    const host = makeRig();
    const bodies: ChatBody[] = [];
    const replies = ['Sure! Here is the summary.', '```json\n{"summary":"two findings"}\n```'];
    const fetchFake: typeof fetch = async (input, init) => {
      expect(urlOf(input)).toBe('https://llm.test/v1/chat/completions');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer sk-test');
      bodies.push(parseChatBody(init));
      return chatReply(replies[bodies.length - 1] ?? '');
    };
    return Effect.gen(function* () {
      const synth = yield* Synth;
      expect(yield* synth.complete(synthRequest())).toEqual({ summary: 'two findings' });
      expect(bodies).toHaveLength(2);
      expect(bodies[0]).toMatchObject({ model: 'cheap-1', reasoning_effort: 'low' });
      expect(bodies[0]?.tools).toBeUndefined();
      expect(bodies[1]?.messages.at(-1)?.content).toContain('did not match the schema');
      expect(sdkArgs(host, 'threads.spawn')).toHaveLength(0);
    }).pipe(Effect.provide(makeSynthLayer(host.bb, () => httpConfig, { fetch: fetchFake })));
  });

  it.effect('Tier 1 drops reasoning_effort when the endpoint rejects it and fails after repairs', () => {
    const host = makeRig();
    const bodies: ChatBody[] = [];
    const fetchFake: typeof fetch = async (_input, init) => {
      const body = parseChatBody(init);
      bodies.push(body);
      if (body.reasoning_effort !== undefined) return new Response('Unsupported parameter: reasoning_effort', { status: 400 });
      return chatReply('{"wrong": true}');
    };
    return Effect.gen(function* () {
      const synth = yield* Synth;
      const error = yield* Effect.flip(synth.complete(synthRequest()));
      expect(error).toMatchObject({ _tag: 'Codemode.SchemaInvalid', label: 'summarise' });
      expect(bodies.filter(hasReasoningEffort)).toHaveLength(1);
      expect(bodies.filter(lacksReasoningEffort)).toHaveLength(3);
    }).pipe(Effect.provide(makeSynthLayer(host.bb, () => httpConfig, { fetch: fetchFake })));
  });

  it.effect('Tier 2 spawns a fresh hidden synth thread tagged bbCodemodeSynth one level below the origin and archives it', () => {
    const host = makeRig();
    spawnReplying(host, 'thr_synth', '{"summary":"ok"}');
    synthEvents(host, [agentMessageItem('{"summary":"ok"}')]);
    return Effect.gen(function* () {
      const synth = yield* Synth;
      const spawned: string[] = [];
      expect(
        yield* synth.complete(synthRequest({ onThreadSpawned: recordSpawnedThread(spawned) })),
      ).toEqual({ summary: 'ok' });
      expect(spawned).toEqual(['thr_synth']);
      const spawn = sdkArgs(host, 'threads.spawn')[0];
      expect(spawn).toMatchObject({
        visibility: 'hidden',
        lifecycleOwnerThreadId: 'thr_o',
        providerId: 'claude-code',
        model: 'haiku',
        reasoningLevel: 'low',
        permissionMode: 'accept-edits',
        environment: { type: 'reuse', environmentId: 'env_1' },
        pluginMetadata: { bbCodemodeSynth: 1, runId: 'run_1', depth: 1 },
      });
      expect(spawn).not.toHaveProperty('parentThreadId');
      expect(sdkArgs(host, 'threads.archive')).toEqual([expect.objectContaining({ threadId: 'thr_synth' })]);
    }).pipe(Effect.provide(makeSynthLayer(host.bb, () => ({ synthProfile: 'claude-code/haiku#low' }))));
  });

  it.effect('Tier 2 places a synth thread under a worker origin at the worker depth plus one', () => {
    const host = makeRig();
    spawnReplying(host, 'thr_synth', '{"summary":"ok"}');
    stubSdk(host.harness.sdk, {
      threads: { getPluginMetadata: async () => ({ bbCodemodeWorker: 1, runId: 'run_0', depth: 1 }) },
    });
    return Effect.gen(function* () {
      const synth = yield* Synth;
      yield* synth.complete(synthRequest());
      expect(sdkArgs(host, 'threads.spawn')[0]).toMatchObject({ pluginMetadata: { bbCodemodeSynth: 1, depth: 2 } });
    }).pipe(Effect.provide(makeSynthLayer(host.bb, () => ({}))));
  });

  it.effect('Tier 2 fails closed without spawning when origin metadata is corrupt, a synth, or unreadable', () => {
    const host = makeRig();
    const failWith = (metadata: TypedSdkStubs) =>
      Effect.gen(function* () {
        stubSdk(host.harness.sdk, metadata);
        const synth = yield* Synth;
        return yield* Effect.flip(synth.complete(synthRequest()));
      });
    return Effect.gen(function* () {
      const corrupt = yield* failWith({ threads: { getPluginMetadata: async () => ({ depth: 0 }) } });
      expect(corrupt).toMatchObject({ _tag: 'Codemode.SynthUnavailable', reason: expect.stringContaining('invalid') });
      const nested = yield* failWith({
        threads: { getPluginMetadata: async () => ({ bbCodemodeSynth: 1, runId: 'run_0', depth: 1 }) },
      });
      expect(nested).toMatchObject({ _tag: 'Codemode.SynthUnavailable' });
      const unreadable = yield* failWith({
        threads: {
          getPluginMetadata: async () => {
            throw new HttpError(500, 'metadata store down');
          },
        },
      });
      expect(unreadable).toMatchObject({ reason: expect.stringContaining('threads.getPluginMetadata failed') });
      expect(sdkArgs(host, 'threads.spawn')).toHaveLength(0);
    }).pipe(Effect.provide(makeSynthLayer(host.bb, () => ({}))));
  });

  it.effect('Tier 2 rejects SynthToolUse when the timeline shows a tool call and still archives', () => {
    const host = makeRig();
    spawnReplying(host, 'thr_synth', '{"summary":"ok"}');
    synthEvents(host, [commandItem('ls'), toolCallItem('read_file')]);
    return Effect.gen(function* () {
      const synth = yield* Synth;
      const error = yield* Effect.flip(synth.complete(synthRequest()));
      expect(error).toMatchObject({
        _tag: 'Codemode.SynthToolUse',
        threadId: 'thr_synth',
        toolsCalled: ['commandExecution', 'read_file'],
      });
      expect(sdkArgs(host, 'threads.archive')).toEqual([expect.objectContaining({ threadId: 'thr_synth' })]);
    }).pipe(Effect.provide(makeSynthLayer(host.bb, () => ({}))));
  });

  it.effect('Tier 2 fails when the synth thread is archived mid-turn', () => {
    const host = makeRig();
    stubSdk(host.harness.sdk, {
      threads: {
        spawn: async () => {
          later(() => emitArchived(host, 'thr_synth'));
          return makeThread({ id: 'thr_synth' });
        },
      },
    });
    return Effect.gen(function* () {
      const synth = yield* Synth;
      const error = yield* Effect.flip(synth.complete(synthRequest()));
      expect(error).toMatchObject({ _tag: 'Codemode.WorkerFailed', reason: expect.stringContaining('archived') });
      expect(sdkArgs(host, 'threads.archive')).toHaveLength(1);
    }).pipe(Effect.provide(makeSynthLayer(host.bb, () => ({}))));
  });

  it.effect('Tier 2 falls back to the origin provider and model and repairs once', () => {
    const host = makeRig();
    spawnReplying(host, 'thr_synth', 'not json');
    stubSdk(host.harness.sdk, {
      threads: {
        send: async () => {
          later(() => emitIdle(host, 'thr_synth', '{"summary":"fixed"}'));
          return sentResponse();
        },
      },
    });
    return Effect.gen(function* () {
      const synth = yield* Synth;
      expect(yield* synth.complete(synthRequest())).toEqual({ summary: 'fixed' });
      expect(sdkArgs(host, 'threads.spawn')[0]).toMatchObject({ providerId: 'codex', model: 'gpt-5.5' });
      expect(sdkArgs(host, 'threads.send')).toHaveLength(1);
      expect(sdkArgs(host, 'threads.archive')).toHaveLength(1);
    }).pipe(Effect.provide(makeSynthLayer(host.bb, () => ({}))));
  });

  it.live('Tier 2 honours per-call request.timeoutMs and archives the timed-out synth thread', () => {
    const host = makeRig();
    stubSdk(host.harness.sdk, {
      threads: {
        spawn: async () => makeThread({ id: 'thr_slow_synth' }),
      },
    });
    return Effect.gen(function* () {
      const synth = yield* Synth;
      const spawned: string[] = [];
      const error = yield* Effect.flip(
        synth.complete(synthRequest({ timeoutMs: 25, onThreadSpawned: recordSpawnedThread(spawned) })),
      );
      expect(spawned).toEqual(['thr_slow_synth']);
      expect(error).toMatchObject({
        _tag: 'Codemode.WorkerFailed',
        threadId: 'thr_slow_synth',
        reason: 'Synth thread timed out after 25 ms.',
      });
      expect(sdkArgs(host, 'threads.archive')).toEqual([expect.objectContaining({ threadId: 'thr_slow_synth' })]);
    }).pipe(Effect.provide(makeSynthLayer(host.bb, () => ({}), { threadTimeoutMs: 60_000 })));
  });

  it('detects tool items in thread events', () => {
    expect(
      toolCallsInEvents([
        { type: 'item/started', data: { item: { type: 'reasoning' } } },
        { type: 'item/started', data: { item: { type: 'webSearch' } } },
        { type: 'item/completed', data: { item: { type: 'toolCall', tool: 'x' } } },
      ]),
    ).toEqual(['webSearch']);
    expect(parseJsonReply('Result:\n{"a":1}\nThanks')).toEqual({ ok: true, value: { a: 1 } });
  });
});

// ---------------------------------------------------------------------------
// McpBridge
// ---------------------------------------------------------------------------

const interaction = {
  kind: 'approval',
  title: 'Approve Gmail / send',
  rendererId: 'executor-approval',
  payload: { kind: 'approval', connectionId: 'c', connectionName: 'Main', appId: 'gmail', appName: 'Gmail', tool: 'send', arguments: {} },
  timeoutMs: 60_000,
};

/** Waits until the bridge has asked for input and returns the pending interaction id. */
const awaitInteraction = (host: FakePluginHost) =>
  Effect.promise(async () => {
    while (host.harness.pendingInteractions.length === 0) await tick();
    return host.harness.pendingInteractions[0]?.id ?? '';
  });

const rpcInput = (host: FakePluginHost, index: number): unknown => {
  const args = sdkArgs(host, 'plugins.callRpc')[index];
  return isRecord(args) ? args['input'] : undefined;
};

describe('McpBridge adapter', () => {
  it.effect('drives start -> needs-input -> requestInput -> respond -> done', () => {
    const host = makeRig();
    stubSdk(host.harness.sdk, {
      plugins: {
        callRpc: async (args) => {
          expect(args.pluginId).toBe('executor');
          switch (args.method) {
            case 'scriptCallStart':
              return args.outputSchema.parse({ status: 'running', callId: 'sc_1' });
            case 'scriptCallWait':
              return args.outputSchema.parse({ status: 'needs-input', callId: 'sc_1', interaction });
            case 'scriptCallRespond':
              return args.outputSchema.parse({ status: 'done', ok: true, value: { sent: true } });
          }
          throw new Error(`unexpected ${args.method}`);
        },
      },
    });
    return Effect.gen(function* () {
      const bridge = yield* McpBridge;
      const fiber = yield* Effect.forkChild(
        bridge.call({ originThreadId: 'thr_o', projectId: 'prj_1', path: 'tools.gmail.send', input: { to: 'a' } }),
      );
      const id = yield* awaitInteraction(host);
      expect(host.harness.pendingInteractions[0]).toMatchObject({
        threadId: 'thr_o',
        rendererId: 'executor-approval',
        title: 'Approve Gmail / send',
        payload: interaction.payload,
        timeoutMs: 60_000,
      });
      host.harness.submitInteraction(id, { action: 'allow-thread', scope: 'tool' });
      expect(yield* Fiber.join(fiber)).toEqual({ sent: true });
      expect(sdkArgs(host, 'plugins.callRpc').map(methodOf)).toEqual(['scriptCallStart', 'scriptCallWait', 'scriptCallRespond']);
      expect(rpcInput(host, 0)).toEqual({
        threadId: 'thr_o',
        projectId: 'prj_1',
        toolName: 'call',
        args: { calls: { path: 'tools.gmail.send', input: { to: 'a' } } },
      });
      expect(rpcInput(host, 2)).toEqual({ callId: 'sc_1', decision: { kind: 'approve', scope: 'session' } });
    }).pipe(Effect.provide(makeMcpBridgeLayer(host.bb)));
  });

  it.effect('maps a failed done to ExecutorBridgeError and a cancelled form to cancel', () => {
    const host = makeRig();
    stubSdk(host.harness.sdk, {
      plugins: {
        callRpc: async (args) =>
          args.method === 'scriptCallStart'
            ? args.outputSchema.parse({ status: 'needs-input', callId: 'sc_2', interaction })
            : args.outputSchema.parse({ status: 'done', ok: false, error: 'Cancelled by the user.' }),
      },
    });
    return Effect.gen(function* () {
      const bridge = yield* McpBridge;
      const fiber = yield* Effect.forkChild(Effect.flip(bridge.execute({ originThreadId: 'thr_o', projectId: null, code: 'return 1' })));
      host.harness.cancelInteraction(yield* awaitInteraction(host));
      const error = yield* Fiber.join(fiber);
      expect(error).toMatchObject({ _tag: 'Codemode.ExecutorBridgeError', operation: 'execute', reason: 'Cancelled by the user.' });
      expect(rpcInput(host, 1)).toEqual({ callId: 'sc_2', decision: { kind: 'cancel' } });
    }).pipe(Effect.provide(makeMcpBridgeLayer(host.bb)));
  });

  it.effect('calls scriptCallCancel and aborts the form when the run is interrupted mid-approval', () => {
    const host = makeRig();
    stubSdk(host.harness.sdk, {
      plugins: {
        callRpc: async (args) =>
          args.method === 'scriptCallCancel'
            ? args.outputSchema.parse({ cancelled: true })
            : args.outputSchema.parse({ status: 'needs-input', callId: 'sc_3', interaction }),
      },
    });
    return Effect.gen(function* () {
      const bridge = yield* McpBridge;
      const fiber = yield* Effect.forkChild(bridge.search({ originThreadId: 'thr_o', projectId: null, query: 'gmail' }));
      yield* awaitInteraction(host);
      yield* Fiber.interrupt(fiber);
      expect(host.harness.pendingInteractions).toHaveLength(0);
      expect(sdkArgs(host, 'plugins.callRpc').map(methodOf)).toEqual(['scriptCallStart', 'scriptCallCancel']);
      expect(rpcInput(host, 1)).toEqual({ callId: 'sc_3' });
    }).pipe(Effect.provide(makeMcpBridgeLayer(host.bb)));
  });

  it('maps renderer and direct decisions', () => {
    expect(toScriptDecision({ action: 'allow-once' })).toEqual({ kind: 'approve', scope: 'once' });
    expect(toScriptDecision({ action: 'deny', note: 'no' })).toEqual({ kind: 'deny' });
    expect(toScriptDecision({ action: 'submit', content: { a: 1 } })).toEqual({ kind: 'submit', values: { a: 1 } });
    expect(toScriptDecision({ kind: 'approve', scope: 'session' })).toEqual({ kind: 'approve', scope: 'session' });
    expect(toScriptDecision('nonsense')).toEqual({ kind: 'cancel' });
  });
});
