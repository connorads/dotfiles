import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from '@effect/vitest';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { Effect, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import { RUN_CHANGED_CHANNEL, type CallView, type JournalEntryRecord, type RunView } from '../contracts.ts';
import {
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
import { createSqliteLedger, LEDGER_MIGRATIONS, type LedgerSql } from './ledger.ts';
import { McpBridge, Synth, Workers, WorkspaceHost, type SpawnWorkerRequest, type SynthRequest } from './ports.ts';
import { compileStructuredSchema } from './schema.ts';

// ---------------------------------------------------------------------------
// Fake BB
// ---------------------------------------------------------------------------

type Handler = (payload: unknown) => void;
/** Any fake implementation; `never[]` parameters accept every handler signature. */
type AnyFn = (...args: never[]) => unknown;
type CallableFn = (...args: unknown[]) => unknown;

interface OutputParser {
  readonly parse: (value: unknown) => unknown;
}

/** A recorded SDK argument, loosely indexable so tests can drill into nested fields. */
interface Recorded {
  readonly [key: string]: Recorded;
}

interface Call {
  readonly method: string;
  readonly args: Recorded;
}

interface FakeBb {
  readonly bb: BbPluginApi;
  readonly calls: Call[];
  readonly emit: (event: 'thread.idle' | 'thread.failed', payload: unknown) => void;
  readonly idle: (threadId: string, text: string | null) => void;
  readonly failed: (threadId: string, error: string | null) => void;
  readonly called: (method: string) => Recorded[];
}

/** A plain-object BB with recorded calls. Only the members the adapters touch exist. */
function fakeBb(impl: Record<string, AnyFn> = {}): FakeBb {
  const handlers = new Map<string, Handler[]>();
  const calls: Call[] = [];
  const record =
    (method: string, fallback: AnyFn): AnyFn =>
    (...args: unknown[]) => {
      calls.push({ method, args: args[0] as Recorded });
      return ((impl[method] ?? fallback) as CallableFn)(...args);
    };
  const emit = (event: string, payload: unknown) => {
    for (const handler of handlers.get(event) ?? []) handler(payload);
  };
  const thread = (id: string) => ({ id });
  const bb = {
    pluginId: 'bb-codemode',
    log: { warn: record('log.warn', () => {}), info: () => {}, error: () => {}, debug: () => {} },
    events: {
      on: (event: string, handler: Handler) => {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      },
    },
    realtime: { publish: record('realtime.publish', () => {}) },
    ui: { requestInput: record('ui.requestInput', async () => ({ outcome: 'cancelled', reason: 'user' })) },
    hosts: { experimental_client: record('hosts.experimental_client', () => ({ call: async () => ({}) })) },
    sdk: {
      threads: {
        get: record('threads.get', async ({ threadId }: { threadId: string }) => ({
          id: threadId,
          providerId: 'codex',
          projectId: 'prj_1',
          environmentId: 'env_origin',
        })),
        defaultExecutionOptions: record('threads.defaultExecutionOptions', async () => ({
          model: 'gpt-5.5',
          reasoningLevel: 'high',
          permissionMode: 'auto',
          serviceTier: '',
          source: 'client/turn/start',
        })),
        spawn: record('threads.spawn', async () => thread('thr_worker')),
        send: record('threads.send', async () => ({ kind: 'sent' })),
        queuedMessages: {
          delete: record('threads.queuedMessages.delete', async () => ({ ok: true })),
        },
        stop: record('threads.stop', async () => ({ ok: true, status: 'idle' })),
        archive: record('threads.archive', async () => ({ archivedThreadIds: [] })),
        storageLocation: record('threads.storageLocation', async () => ({ hostId: 'host_1', storageRootPath: '/store/thr_o' })),
        events: { list: record('threads.events.list', async () => []) },
      },
      environments: {
        get: record('environments.get', async ({ environmentId }: { environmentId: string }) => ({
          id: environmentId,
          hostId: 'host_1',
          path: '/repo',
          status: 'ready',
          statusMessage: null,
          branchName: 'main',
        })),
        experimental_create: record('environments.experimental_create', async () => ({
          id: 'env_wt',
          hostId: 'host_1',
          path: null,
          status: 'creating',
          statusMessage: null,
          branchName: null,
        })),
        delete: record('environments.delete', async () => ({ ok: true })),
      },
      files: {
        read: record('files.read', async () => ({ content: 'hello', contentEncoding: 'utf8' })),
        list: record('files.list', async () => ({ files: [], truncated: false })),
        write: record('files.write', async () => ({ outcome: 'written' })),
      },
      plugins: { callRpc: record('plugins.callRpc', async () => Promise.reject(new Error('plugin not found'))) },
      providers: {
        list: record('providers.list', async () => [
          { id: 'codex', available: true, capabilities: { permissionModes: ['accept-edits', 'auto', 'full'] } },
          { id: 'acp-antigravity', available: true, capabilities: { permissionModes: ['full'] } },
        ]),
      },
    },
  };
  return {
    bb: bb as unknown as BbPluginApi,
    calls,
    emit,
    idle: (threadId, text) => emit('thread.idle', { thread: { id: threadId }, lastAssistantText: text }),
    failed: (threadId, error) => emit('thread.failed', { thread: { id: threadId }, error }),
    called: (method) => calls.filter((c) => c.method === method).map((c) => c.args),
  };
}

/** Runs `fn` after the current promise chain settles, like a provider turn finishing later. */
const later = (fn: () => void) => setTimeout(fn, 0);

const methodOf = (args: Recorded): Recorded => args['method'];

const findById = <T extends { readonly id: string }>(items: ReadonlyArray<T>, id: string): T | undefined =>
  items.find((item) => item.id === id);

/** Never settles unless `signal` aborts, then runs `onAbort` and rejects. */
const rejectOnAbort = (signal: AbortSignal, onAbort: () => void): Promise<never> =>
  new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      onAbort();
      reject(new Error('aborted'));
    });
  });

interface ChatBody {
  readonly model?: string;
  readonly reasoning_effort?: string;
  readonly tools?: unknown;
  readonly messages: ReadonlyArray<{ readonly role: string; readonly content: string }>;
}

const parseChatBody = (init: RequestInit): ChatBody => {
  if (typeof init.body !== 'string') throw new Error('Expected a JSON string request body.');
  return JSON.parse(init.body) as ChatBody;
};

const hasReasoningEffort = (body: ChatBody): boolean => body.reasoning_effort !== undefined;
const lacksReasoningEffort = (body: ChatBody): boolean => body.reasoning_effort === undefined;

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

  it('finishes a run and lists summaries for its thread and only running runs', () => {
    const { ledger } = setup();
    Effect.runSync(ledger.createRun(run({ calls: [call(), call({ id: 'c2', seq: 2, status: 'succeeded' })] })));
    Effect.runSync(ledger.createRun(run({ id: 'run_2', startedAt: 2_000 })));
    Effect.runSync(ledger.createRun(run({ id: 'run_other', originThreadId: 'thr_x' })));
    Effect.runSync(
      ledger.updateRun('run_1', { status: 'failed', finishedAt: 3_000, error: 'boom', returnBytes: 12, spilledPath: '/x.json' }),
    );

    const summaries = Effect.runSync(ledger.listRunsForThread('thr_o'));
    expect(summaries.map((s) => s.id)).toEqual(['run_2', 'run_1']);
    expect(summaries[1]).toMatchObject({ status: 'failed', error: 'boom', callCount: 2, runningCallCount: 1 });

    const running = Effect.runSync(ledger.listRunningRuns());
    expect(running.map((r) => r.id).sort()).toEqual(['run_2', 'run_other']);
    expect(Effect.runSync(ledger.getRun('run_1'))).toMatchObject({ returnBytes: 12, spilledPath: '/x.json' });
    expect(Effect.runSync(ledger.getRun('missing'))).toBeNull();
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
        ledger.updateRun('run_1', {
          status: 'succeeded',
          returnBytes: 18,
          resultJson: '{"summary":"done"}',
          updatedAt: 1_500,
          finishedAt: 1_500,
        }),
      );
      // Unknown run is ignored safely.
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
  keepOpen: false,
  ...overrides,
});

const workersLayer = (fake: FakeBb, registry: ResultRegistryInterface = makeResultRegistry()) =>
  makeWorkersLayer(fake.bb, registry, { retryDecisionPoll: { attempts: 1, interval: '1 millis' } });

describe('Workers adapter', () => {
  it.effect('spawns a visible child with notifications off and forwards session options and submission', () => {
    const fake = fakeBb({
      'threads.spawn': async () => {
        later(() => fake.idle('thr_worker', 'Looks good.'));
        return { id: 'thr_worker' };
      },
    });
    return Effect.gen(function* () {
      const workers = yield* Workers;
      const result = yield* workers.spawnAndWait(
        workerRequest({
          sessionOptions: { fast: true, effort: 'high', budget: 3, nested: { no: 1 } },
          pluginSubmission: { pluginId: 'prompt-library', data: { promptId: 'p1' } },
        }),
      );
      expect(result).toEqual({ threadId: 'thr_worker', text: 'Looks good.' });
      const [spawn] = fake.called('threads.spawn');
      expect(spawn).toMatchObject({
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
      expect(fake.called('threads.stop')).toEqual([expect.objectContaining({ threadId: 'thr_worker' })]);
      expect(fake.called('threads.archive')).toEqual([expect.objectContaining({ threadId: 'thr_worker' })]);
    }).pipe(Effect.provide(workersLayer(fake)));
  });

  it.effect('invokes onSpawned immediately before the turn settles and preserves threadId on timeout', () => {
    const spawnedIds: string[] = [];
    const onSpawned = (threadId: string) =>
      Effect.sync(() => {
        spawnedIds.push(threadId);
      });
    const fake = fakeBb({
      'threads.spawn': async () => ({ id: 'thr_live_timeout' }),
    });
    return Effect.gen(function* () {
      const workers = yield* Workers;
      const fiber = yield* Effect.forkChild(
        Effect.flip(workers.spawnAndWait(workerRequest({ timeoutMs: 5_000, onSpawned }))),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust('1 second');
      expect(spawnedIds).toEqual(['thr_live_timeout']);
      expect(fiber.pollUnsafe()).toBeUndefined();

      yield* TestClock.adjust('5 seconds');
      const err = yield* Fiber.join(fiber);
      expect(err).toMatchObject({
        _tag: 'Codemode.WorkerFailed',
        threadId: 'thr_live_timeout',
        reason: expect.stringContaining('Timed out after 5000 ms.'),
      });
    }).pipe(Effect.provide(workersLayer(fake)));
  });

  it.effect('validates bb_code_result in-turn and returns the accepted structured value', () => {
    const registry = makeResultRegistry();
    const replies: string[] = [];
    const fake = fakeBb({
      'threads.spawn': async () => {
        later(() => {
          // The worker's first try is wrong; the tool answers at once with the Ajv path.
          replies.push(formatResultReply(registry.submit({ threadId: 'thr_worker' }, { value: { score: '7' } })).text);
          replies.push(formatResultReply(registry.submit({ threadId: 'thr_worker' }, { value: { score: 7, verdict: 'pass' } })).text);
          fake.idle('thr_worker', 'Submitted.');
        });
        return { id: 'thr_worker' };
      },
    });
    return Effect.gen(function* () {
      const workers = yield* Workers;
      const result = yield* workers.spawnAndWait(workerRequest({ schema: scoreSchema }));
      expect(result.structuredValue).toEqual({ score: 7, verdict: 'pass' });
      expect(replies[0]).toContain('/score: must be number');
      expect(replies[0]).toContain("(root): must have required property 'verdict'");
      expect(replies[1]).toBe('Result accepted. End your turn now.');
      const [spawn] = fake.called('threads.spawn');
      expect(spawn.prompt).toContain('bb_code_result');
      expect(spawn.pluginMetadata.structured).toBe(true);
      expect(fake.called('threads.send')).toHaveLength(0);
      expect(registry.submit({ threadId: 'thr_worker' }, { value: {} })).toEqual({ kind: 'not-registered' });
    }).pipe(Effect.provide(workersLayer(fake, registry)));
  });

  it.effect('sends a corrective follow-up when the worker forgets bb_code_result', () => {
    const registry = makeResultRegistry();
    const fake = fakeBb({
      'threads.spawn': async () => {
        later(() => fake.idle('thr_worker', 'Score 8, pass.'));
        return { id: 'thr_worker' };
      },
      'threads.send': async () => {
        later(() => {
          registry.submit({ threadId: 'thr_worker' }, { value: { score: 8, verdict: 'pass' } });
          fake.idle('thr_worker', 'Done.');
        });
        return { kind: 'sent' };
      },
    });
    return Effect.gen(function* () {
      const workers = yield* Workers;
      const result = yield* workers.spawnAndWait(workerRequest({ schema: scoreSchema }));
      expect(result).toEqual({ threadId: 'thr_worker', text: 'Done.', structuredValue: { score: 8, verdict: 'pass' } });
      const sends = fake.called('threads.send');
      expect(sends).toHaveLength(1);
      expect(sends[0]).toMatchObject({ threadId: 'thr_worker', mode: 'queue-if-active' });
      expect(sends[0].input[0].text).toContain('without an accepted `bb_code_result` call');
    }).pipe(Effect.provide(workersLayer(fake, registry)));
  });

  it.effect('fails with SchemaInvalid after two unanswered corrections', () => {
    const fake = fakeBb({
      'threads.spawn': async () => {
        later(() => fake.idle('thr_worker', 'no tool'));
        return { id: 'thr_worker' };
      },
      'threads.send': async () => {
        later(() => fake.idle('thr_worker', 'still no tool'));
        return { kind: 'sent' };
      },
    });
    return Effect.gen(function* () {
      const workers = yield* Workers;
      const error = yield* Effect.flip(workers.spawnAndWait(workerRequest({ schema: scoreSchema })));
      expect(error).toMatchObject({ _tag: 'Codemode.SchemaInvalid', label: 'reviewer', lastOutput: 'still no tool' });
      expect(fake.called('threads.send')).toHaveLength(2);
      expect(fake.called('threads.archive')).toHaveLength(1);
    }).pipe(Effect.provide(workersLayer(fake)));
  });

  it.effect('keeps session threads open and reuses them with sendAndWait', () => {
    const fake = fakeBb({
      'threads.spawn': async () => {
        later(() => fake.idle('thr_worker', 'ready'));
        return { id: 'thr_worker' };
      },
      'threads.send': async () => {
        later(() => fake.idle('thr_worker', 'fixed'));
        return { kind: 'sent' };
      },
    });
    return Effect.gen(function* () {
      const workers = yield* Workers;
      yield* workers.spawnAndWait(workerRequest({ keepOpen: true }));
      const next = yield* workers.sendAndWait({ threadId: 'thr_worker', runId: 'run_1', callId: 'c2', prompt: 'Fix it.', schema: null });
      expect(next.text).toBe('fixed');
      expect(fake.called('threads.archive')).toHaveLength(0);
      yield* workers.stopAndArchive('thr_worker');
      expect(fake.called('threads.archive')).toHaveLength(1);
    }).pipe(Effect.provide(workersLayer(fake)));
  });

  it.effect('reports a failed turn as WorkerFailed with rate-limit detection when provider-retry is absent', () => {
    const fake = fakeBb({
      'threads.spawn': async () => {
        later(() => fake.failed('thr_worker', 'Rate limit reached for gpt-5.5'));
        return { id: 'thr_worker' };
      },
    });
    return Effect.gen(function* () {
      const workers = yield* Workers;
      const error = yield* Effect.flip(workers.spawnAndWait(workerRequest()));
      expect(error).toMatchObject({ _tag: 'Codemode.WorkerFailed', threadId: 'thr_worker', isRateLimit: true });
      expect(yield* workers.checkRetryDecision('thr_worker')).toEqual({
        status: 'none',
        isRateLimit: false,
        resetAtMs: null,
        reason: null,
      });
    }).pipe(Effect.provide(workersLayer(fake)));
  });

  it.effect('rides through a failure provider-retry is retrying', () => {
    const fake = fakeBb({
      'threads.spawn': async () => {
        later(() => fake.failed('thr_worker', 'overloaded'));
        return { id: 'thr_worker' };
      },
      'plugins.callRpc': async (args: { pluginId: string; method: string; outputSchema: OutputParser }) => {
        expect(args).toMatchObject({ pluginId: 'provider-retry', method: 'decision.get' });
        later(() => fake.idle('thr_worker', 'recovered'));
        return args.outputSchema.parse({
          requestId: 'r1',
          observedAt: Date.now() + 60_000,
          availability: { kind: 'blocked', retryAt: 9_000 },
          decision: { kind: 'retry', reason: 'overloaded', sendAt: 9_000 },
        });
      },
    });
    return Effect.gen(function* () {
      const workers = yield* Workers;
      expect((yield* workers.spawnAndWait(workerRequest())).text).toBe('recovered');
      expect(yield* workers.checkRetryDecision('thr_worker')).toEqual({
        status: 'retrying',
        isRateLimit: true,
        resetAtMs: 9_000,
        reason: 'overloaded',
      });
    }).pipe(Effect.provide(workersLayer(fake)));
  });

  it.effect('resolves origin defaults and caches provider capabilities', () => {
    const fake = fakeBb();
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
      expect(findById(first, 'acp-antigravity')?.permissionModes).toEqual(['full']);
      expect(fake.called('providers.list')).toHaveLength(1);
      expect(fake.called('providers.list')[0]).toMatchObject({ environmentId: 'env_1' });
    }).pipe(Effect.provide(workersLayer(fake)));
  });

  it.effect('notifies the origin thread, returns queuedMessageId when queued, and cancels via queuedMessages.delete', () => {
    const fake = fakeBb({
      'threads.send': async () => ({ status: 'queued', queuedMessageId: 'qm_stale_1' }),
    });
    return Effect.gen(function* () {
      const workers = yield* Workers;
      const queuedId = yield* workers.notifyOrigin({ threadId: 'thr_o', message: 'Run finished.' });
      expect(queuedId).toBe('qm_stale_1');
      expect(fake.called('threads.send')).toEqual([
        { threadId: 'thr_o', mode: 'queue-if-active', input: [{ type: 'text', text: 'Run finished.', mentions: [] }] },
      ]);
      yield* workers.cancelQueuedNotification!({ threadId: 'thr_o', queuedMessageId: 'qm_stale_1' });
      expect(fake.called('threads.queuedMessages.delete')).toEqual([
        expect.objectContaining({ threadId: 'thr_o', queuedMessageId: 'qm_stale_1' }),
      ]);
    }).pipe(Effect.provide(workersLayer(fake)));
  });
});

// ---------------------------------------------------------------------------
// WorkspaceHost
// ---------------------------------------------------------------------------

describe('WorkspaceHost adapter', () => {
  it.effect('waits through creating to ready on git-worktree and deletes the environment on scope exit', () => {
    let gets = 0;
    let deletePolls = 0;
    let deleted = false;
    const fake = fakeBb({
      'environments.delete': async () => {
        deleted = true;
        return { ok: true };
      },
      'environments.get': async ({ environmentId }: { environmentId: string }) => {
        if (deleted) {
          deletePolls += 1;
          if (deletePolls === 1) {
            return { id: environmentId, hostId: 'host_1', path: '/wt/a', status: 'destroying', statusMessage: null, branchName: 'codemode/a' };
          }
          const err = new Error('not found') as Error & { status?: number };
          err.status = 404;
          throw err;
        }
        gets += 1;
        return gets < 3
          ? { id: environmentId, hostId: 'host_1', path: null, status: 'creating', statusMessage: null, branchName: null }
          : { id: environmentId, hostId: 'host_1', path: '/wt/a', status: 'ready', statusMessage: null, branchName: 'codemode/a' };
      },
    });
    const acquireFixerLease = Effect.scoped(
      Effect.gen(function* () {
        const host = yield* WorkspaceHost;
        const lease = yield* host.acquireWorktree({ projectId: 'prj_1', hostId: 'host_1', label: 'fixer', baseBranch: 'main' });
        return { lease, deletesInsideScope: fake.called('environments.delete').length };
      }),
    );
    return Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(acquireFixerLease);
      yield* TestClock.adjust('3 seconds');
      const { lease, deletesInsideScope } = yield* Fiber.join(fiber);
      expect(lease).toEqual({ environmentId: 'env_wt', hostId: 'host_1', path: '/wt/a', branchName: 'codemode/a' });
      expect(gets).toBe(3);
      expect(deletePolls).toBe(2);
      expect(deletesInsideScope).toBe(0);
      expect(fake.called('environments.delete')).toEqual([{ environmentId: 'env_wt' }]);
      expect(fake.called('environments.experimental_create')[0]).toMatchObject({
        projectId: 'prj_1',
        hostId: 'host_1',
        provider: { id: 'git-worktree', inputs: { branch: { kind: 'named', name: 'main' } } },
        name: 'fixer',
      });
    }).pipe(Effect.provide(makeWorkspaceHostLayer(fake.bb)));
  });

  it.effect('deletes the environment when the worktree never becomes ready', () => {
    let deleted = false;
    const fake = fakeBb({
      'environments.delete': async () => {
        deleted = true;
        return { ok: true };
      },
      'environments.get': async ({ environmentId }: { environmentId: string }) => {
        if (deleted) {
          return { id: environmentId, hostId: 'host_1', path: null, status: 'destroyed', statusMessage: null, branchName: null };
        }
        return {
          id: environmentId,
          hostId: 'host_1',
          path: null,
          status: 'error',
          statusMessage: 'git worktree add failed',
          branchName: null,
        };
      },
    });
    return Effect.gen(function* () {
      const host = yield* WorkspaceHost;
      const error = yield* Effect.flip(
        Effect.scoped(host.acquireWorktree({ projectId: 'prj_1', hostId: 'host_1', label: 'x' })),
      );
      expect(error).toMatchObject({ _tag: 'Codemode.WorktreeFailed', phase: 'ready', reason: 'git worktree add failed' });
      expect(fake.called('environments.delete')).toEqual([{ environmentId: 'env_wt' }]);
    }).pipe(Effect.provide(makeWorkspaceHostLayer(fake.bb)));
  });

  it.effect('times out a worktree stuck in creating after 60 seconds', () => {
    let deleted = false;
    const fake = fakeBb({
      'environments.delete': async () => {
        deleted = true;
        return { ok: true };
      },
      'environments.get': async ({ environmentId }: { environmentId: string }) => {
        if (deleted) {
          return { id: environmentId, hostId: 'host_1', path: null, status: 'destroyed', statusMessage: null, branchName: null };
        }
        return {
          id: environmentId,
          hostId: 'host_1',
          path: null,
          status: 'creating',
          statusMessage: null,
          branchName: null,
        };
      },
    });
    return Effect.gen(function* () {
      const host = yield* WorkspaceHost;
      const fiber = yield* Effect.forkChild(
        Effect.flip(Effect.scoped(host.acquireWorktree({ projectId: 'prj_1', hostId: 'host_1', label: 'x' }))),
      );
      yield* TestClock.adjust('59 seconds');
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust('2 seconds');
      const error = yield* Fiber.join(fiber);
      expect(error).toMatchObject({ _tag: 'Codemode.WorktreeFailed', phase: 'ready', environmentId: 'env_wt' });
      expect(error.reason).toContain('not ready within');
      expect(fake.called('environments.delete')).toHaveLength(1);
    }).pipe(Effect.provide(makeWorkspaceHostLayer(fake.bb)));
  });

  it.effect('reads through bb.sdk.files, confines paths and runs host RPCs with hostId', () => {
    const hostCalls: Array<{ method: string; input: unknown; options: unknown }> = [];
    const fake = fakeBb();
    const hostClient = {
      call: async (method: string, input: unknown, options: unknown) => {
        hostCalls.push({ method, input, options });
        if (method === 'exec') return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false, truncated: false };
        if (method === 'writeFile') return { bytes: 5 };
        if (method === 'listFiles') return { files: ['src/a.ts'], truncated: false };
        return {};
      },
    } as never;
    const target = { hostId: 'host_1', rootPath: '/repo', environmentId: 'env_1' };
    return Effect.gen(function* () {
      const host = yield* WorkspaceHost;
      expect(yield* host.read(target, 'src/a.ts')).toBe('hello');
      expect(fake.called('files.read')[0]).toMatchObject({ hostId: 'host_1', rootPath: '/repo', path: '/repo/src/a.ts' });
      const escape = yield* Effect.flip(host.read(target, '../etc/passwd'));
      expect(escape).toMatchObject({ _tag: 'Codemode.HostExecFailed', operation: 'read' });
      expect((yield* host.exec(target, 'pnpm test', { timeoutMs: 1_000 })).stdout).toBe('ok');
      expect(yield* host.write(target, 'a.txt', 'hello')).toEqual({ bytes: 5 });
      expect(yield* host.list(target, 'src', 10)).toEqual(['src/a.ts']);
      expect(hostCalls[0]).toMatchObject({
        method: 'exec',
        input: { rootPath: '/repo', cmd: 'pnpm test', timeoutMs: 1_000 },
        options: { hostId: 'host_1', timeoutMs: 16_000 },
      });
      expect(hostCalls[2]).toMatchObject({
        method: 'listFiles',
        input: { rootPath: '/repo', query: 'src', limit: 10 },
        options: { hostId: 'host_1' },
      });
      const spilled = yield* host.spillToThreadStorage({ originThreadId: 'thr_o', runId: 'run/1', content: '{}' });
      expect(spilled).toBe('/store/thr_o/bb-codemode/run_1.json');
      expect(fake.called('files.write')[0]).toMatchObject({ hostId: 'host_1', path: spilled, createParents: true });
    }).pipe(Effect.provide(makeWorkspaceHostLayer(fake.bb, { hostClient })));
  });

  it('resolveWithinRoot rejects escapes', () => {
    expect(resolveWithinRoot('/repo', 'a/../b.ts')).toBe('/repo/b.ts');
    expect(resolveWithinRoot('/repo/', '/repo/x')).toBe('/repo/x');
    expect(resolveWithinRoot('/repo', '../repo2/x')).toBeNull();
    expect(resolveWithinRoot('/repo', '/etc/passwd')).toBeNull();
  });
});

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

const httpConfig: SynthConfig = { synthBaseUrl: 'https://llm.test/v1/', synthApiKey: 'sk-test', synthModel: 'cheap-1' };

const chatReply = (content: string) =>
  new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }), { status: 200 });

describe('Synth adapter', () => {
  it.effect('Tier 1 posts a stateless completion, repairs once and validates the schema', () => {
    const fake = fakeBb();
    const bodies: ChatBody[] = [];
    const replies = ['Sure! Here is the summary.', '```json\n{"summary":"two findings"}\n```'];
    const fetchFake = (async (url: string, init: RequestInit) => {
      expect(url).toBe('https://llm.test/v1/chat/completions');
      expect((init.headers as Record<string, string>)['authorization']).toBe('Bearer sk-test');
      bodies.push(parseChatBody(init));
      return chatReply(replies[bodies.length - 1]!);
    }) as unknown as typeof fetch;
    return Effect.gen(function* () {
      const synth = yield* Synth;
      expect(yield* synth.complete(synthRequest())).toEqual({ summary: 'two findings' });
      expect(bodies).toHaveLength(2);
      expect(bodies[0]).toMatchObject({ model: 'cheap-1', reasoning_effort: 'low' });
      expect(bodies[0]?.tools).toBeUndefined();
      expect(bodies[1]?.messages.at(-1)?.content).toContain('did not match the schema');
      expect(fake.called('threads.spawn')).toHaveLength(0);
    }).pipe(Effect.provide(makeSynthLayer(fake.bb, () => httpConfig, { fetch: fetchFake })));
  });

  it.effect('Tier 1 drops reasoning_effort when the endpoint rejects it and fails after repairs', () => {
    const fake = fakeBb();
    const bodies: ChatBody[] = [];
    const fetchFake = (async (_url: string, init: RequestInit) => {
      const body = parseChatBody(init);
      bodies.push(body);
      if (body.reasoning_effort !== undefined) return new Response('Unsupported parameter: reasoning_effort', { status: 400 });
      return chatReply('{"wrong": true}');
    }) as unknown as typeof fetch;
    return Effect.gen(function* () {
      const synth = yield* Synth;
      const error = yield* Effect.flip(synth.complete(synthRequest()));
      expect(error).toMatchObject({ _tag: 'Codemode.SchemaInvalid', label: 'summarise' });
      expect(bodies.filter(hasReasoningEffort)).toHaveLength(1);
      expect(bodies.filter(lacksReasoningEffort)).toHaveLength(3);
    }).pipe(Effect.provide(makeSynthLayer(fake.bb, () => httpConfig, { fetch: fetchFake })));
  });

  it.effect('Tier 2 spawns a fresh hidden thread, validates JSON and archives it', () => {
    const fake = fakeBb({
      'threads.spawn': async () => {
        later(() => fake.idle('thr_synth', '{"summary":"ok"}'));
        return { id: 'thr_synth' };
      },
      'threads.events.list': async () => [
        { seq: 1, type: 'item/started', data: { item: { type: 'userMessage' } } },
        { seq: 2, type: 'item/started', data: { item: { type: 'agentMessage' } } },
      ],
    });
    return Effect.gen(function* () {
      const synth = yield* Synth;
      expect(yield* synth.complete(synthRequest())).toEqual({ summary: 'ok' });
      const [spawn] = fake.called('threads.spawn');
      expect(spawn).toMatchObject({
        visibility: 'hidden',
        lifecycleOwnerThreadId: 'thr_o',
        providerId: 'claude-code',
        model: 'haiku',
        reasoningLevel: 'low',
        permissionMode: 'accept-edits',
        environment: { type: 'reuse', environmentId: 'env_1' },
      });
      expect(spawn.parentThreadId).toBeUndefined();
      expect(fake.called('threads.archive')).toEqual([expect.objectContaining({ threadId: 'thr_synth' })]);
    }).pipe(Effect.provide(makeSynthLayer(fake.bb, () => ({ synthProfile: 'claude-code/haiku#low' }))));
  });

  it.effect('Tier 2 rejects SynthToolUse when the timeline shows a tool call and still archives', () => {
    const fake = fakeBb({
      'threads.spawn': async () => {
        later(() => fake.idle('thr_synth', '{"summary":"ok"}'));
        return { id: 'thr_synth' };
      },
      'threads.events.list': async () => [
        { seq: 3, type: 'item/started', data: { item: { type: 'commandExecution', command: 'ls' } } },
        { seq: 4, type: 'item/started', data: { item: { type: 'toolCall', tool: 'read_file', server: 'fs' } } },
      ],
    });
    return Effect.gen(function* () {
      const synth = yield* Synth;
      const error = yield* Effect.flip(synth.complete(synthRequest()));
      expect(error).toMatchObject({
        _tag: 'Codemode.SynthToolUse',
        threadId: 'thr_synth',
        toolsCalled: ['commandExecution', 'read_file'],
      });
      expect(fake.called('threads.archive')).toEqual([expect.objectContaining({ threadId: 'thr_synth' })]);
    }).pipe(Effect.provide(makeSynthLayer(fake.bb, () => ({}))));
  });

  it.effect('Tier 2 falls back to the origin provider and model and repairs once', () => {
    const fake = fakeBb({
      'threads.spawn': async () => {
        later(() => fake.idle('thr_synth', 'not json'));
        return { id: 'thr_synth' };
      },
      'threads.send': async () => {
        later(() => fake.idle('thr_synth', '{"summary":"fixed"}'));
        return { kind: 'sent' };
      },
    });
    return Effect.gen(function* () {
      const synth = yield* Synth;
      expect(yield* synth.complete(synthRequest())).toEqual({ summary: 'fixed' });
      expect(fake.called('threads.spawn')[0]).toMatchObject({ providerId: 'codex', model: 'gpt-5.5' });
      expect(fake.called('threads.send')).toHaveLength(1);
      expect(fake.called('threads.archive')).toHaveLength(1);
    }).pipe(Effect.provide(makeSynthLayer(fake.bb, () => ({}))));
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

describe('McpBridge adapter', () => {
  const interaction = {
    kind: 'approval',
    title: 'Approve Gmail / send',
    rendererId: 'executor-approval',
    payload: { kind: 'approval', connectionId: 'c', connectionName: 'Main', appId: 'gmail', appName: 'Gmail', tool: 'send', arguments: {} },
    timeoutMs: 60_000,
  };

  it.effect('drives start -> needs-input -> requestInput -> respond -> done', () => {
    const fake = fakeBb({
      'plugins.callRpc': async (args: { pluginId: string; method: string; input: unknown; outputSchema: OutputParser }) => {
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
      'ui.requestInput': async () => ({ outcome: 'submitted', value: { action: 'allow-thread', scope: 'tool' } }),
    });
    return Effect.gen(function* () {
      const bridge = yield* McpBridge;
      const value = yield* bridge.call({ originThreadId: 'thr_o', projectId: 'prj_1', path: 'tools.gmail.send', input: { to: 'a' } });
      expect(value).toEqual({ sent: true });
      const rpcs = fake.called('plugins.callRpc');
      expect(rpcs.map(methodOf)).toEqual(['scriptCallStart', 'scriptCallWait', 'scriptCallRespond']);
      expect(rpcs[0].input).toEqual({
        threadId: 'thr_o',
        projectId: 'prj_1',
        toolName: 'call',
        args: { calls: { path: 'tools.gmail.send', input: { to: 'a' } } },
      });
      expect(rpcs[2].input).toEqual({ callId: 'sc_1', decision: { kind: 'approve', scope: 'session' } });
      expect(fake.called('ui.requestInput')[0]).toMatchObject({
        threadId: 'thr_o',
        rendererId: 'executor-approval',
        title: 'Approve Gmail / send',
        payload: interaction.payload,
        timeoutMs: 60_000,
      });
    }).pipe(Effect.provide(makeMcpBridgeLayer(fake.bb)));
  });

  it.effect('maps a failed done to ExecutorBridgeError and a cancelled form to cancel', () => {
    const fake = fakeBb({
      'plugins.callRpc': async (args: { method: string; input: unknown; outputSchema: OutputParser }) =>
        args.method === 'scriptCallStart'
          ? args.outputSchema.parse({ status: 'needs-input', callId: 'sc_2', interaction })
          : args.outputSchema.parse({ status: 'done', ok: false, error: 'Cancelled by the user.' }),
    });
    return Effect.gen(function* () {
      const bridge = yield* McpBridge;
      const error = yield* Effect.flip(bridge.execute({ originThreadId: 'thr_o', projectId: null, code: 'return 1' }));
      expect(error).toMatchObject({ _tag: 'Codemode.ExecutorBridgeError', operation: 'execute', reason: 'Cancelled by the user.' });
      expect(fake.called('plugins.callRpc')[1].input).toEqual({ callId: 'sc_2', decision: { kind: 'cancel' } });
    }).pipe(Effect.provide(makeMcpBridgeLayer(fake.bb)));
  });

  it.effect('calls scriptCallCancel when the run is interrupted mid-approval', () => {
    let asked!: () => void;
    const askedPromise = new Promise<void>((resolve) => (asked = resolve));
    let aborted = false;
    const fake = fakeBb({
      'plugins.callRpc': async (args: { method: string; outputSchema: OutputParser }) =>
        args.method === 'scriptCallCancel'
          ? args.outputSchema.parse({ cancelled: true })
          : args.outputSchema.parse({ status: 'needs-input', callId: 'sc_3', interaction }),
      'ui.requestInput': (_request: unknown, options: { signal: AbortSignal }) => {
        asked();
        return rejectOnAbort(options.signal, () => {
          aborted = true;
        });
      },
    });
    const waitUntilAsked = Effect.promise(() => askedPromise);
    return Effect.gen(function* () {
      const bridge = yield* McpBridge;
      const fiber = yield* Effect.forkChild(bridge.search({ originThreadId: 'thr_o', projectId: null, query: 'gmail' }));
      yield* waitUntilAsked;
      yield* Fiber.interrupt(fiber);
      expect(aborted).toBe(true);
      const rpcs = fake.called('plugins.callRpc');
      expect(rpcs.map(methodOf)).toEqual(['scriptCallStart', 'scriptCallCancel']);
      expect(rpcs[1].input).toEqual({ callId: 'sc_3' });
    }).pipe(Effect.provide(makeMcpBridgeLayer(fake.bb)));
  });

  it('maps renderer and direct decisions', () => {
    expect(toScriptDecision({ action: 'allow-once' })).toEqual({ kind: 'approve', scope: 'once' });
    expect(toScriptDecision({ action: 'deny', note: 'no' })).toEqual({ kind: 'deny' });
    expect(toScriptDecision({ action: 'submit', content: { a: 1 } })).toEqual({ kind: 'submit', values: { a: 1 } });
    expect(toScriptDecision({ kind: 'approve', scope: 'session' })).toEqual({ kind: 'approve', scope: 'session' });
    expect(toScriptDecision('nonsense')).toEqual({ kind: 'cancel' });
  });
});
