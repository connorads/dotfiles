import { describe, expect, it } from '@effect/vitest';
import { DatabaseSync } from 'node:sqlite';
import {
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Latch,
  Layer,
  ManagedRuntime,
  Ref,
} from 'effect';
import { TestClock } from 'effect/testing';
import fc from 'fast-check';
import type { CallView, RunView } from '../contracts.ts';
import { CodemodeEngine, EngineConfig, type EngineConfigValue } from './engine.ts';
import {
  ExecutorBridgeError,
  HostExecFailed,
  SchemaInvalid,
  SynthToolUse,
  WorkerFailed,
} from './errors.ts';
import { RunExtras } from './extras.ts';
import { createSqliteLedger, type LedgerSql } from './ledger.ts';
import {
  type JsonValue,
  Ledger,
  type LedgerInterface,
  McpBridge,
  type McpBridgeInterface,
  type ProviderCapabilities,
  type ResolvedExecutionDefaults,
  type RetryDecision,
  type SpawnWorkerRequest,
  Synth,
  type SynthInterface,
  type SynthRequest,
  Workers,
  type WorkersInterface,
  type WorkerTurnResult,
  WorkspaceHost,
  type WorkspaceHostInterface,
  type WorkspaceTarget,
  type WorktreeLease,
} from './ports.ts';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Narrows a JSON value to an object for property assertions. */
const asRecord = (value: unknown): Record<string, unknown> => {
  if (!isRecord(value)) throw new Error(`Expected a JSON object, got ${JSON.stringify(value)}`);
  return value;
};

const parseRecord = (text: string | null | undefined): Record<string, unknown> => {
  if (text === null || text === undefined) throw new Error('Expected JSON text, got nothing');
  return asRecord(JSON.parse(text));
};

// ---------------------------------------------------------------------------
// Shared lifecycle trace for cross-service ordering assertions
// ---------------------------------------------------------------------------

interface LifecycleEvent {
  readonly kind: 'acquire_worktree' | 'delete_worktree' | 'spawn_thread' | 'archive_thread';
  readonly id: string;
}

interface LifecycleTraceInterface {
  readonly record: (event: LifecycleEvent) => Effect.Effect<void>;
  readonly events: () => Effect.Effect<ReadonlyArray<LifecycleEvent>>;
}

class LifecycleTrace extends Context.Service<LifecycleTrace, LifecycleTraceInterface>()(
  '@bb-codemode/Test/LifecycleTrace',
) {}

const lifecycleTraceLayer = Layer.effect(
  LifecycleTrace,
  Effect.gen(function* () {
    const eventsRef = yield* Ref.make<ReadonlyArray<LifecycleEvent>>([]);
    return LifecycleTrace.of({
      record: (event) => Ref.update(eventsRef, (list) => [...list, event]),
      events: () => Ref.get(eventsRef),
    });
  }),
);

// ---------------------------------------------------------------------------
// Gates: a blocking port signals entry, then never returns on its own
// ---------------------------------------------------------------------------

interface GatesInterface {
  readonly block: (name: string) => Effect.Effect<never>;
  readonly entered: (name: string) => Effect.Effect<void>;
}

class Gates extends Context.Service<Gates, GatesInterface>()('@bb-codemode/Test/Gates') {}

const gatesLayer = Layer.effect(
  Gates,
  Effect.gen(function* () {
    const signalsRef = yield* Ref.make<ReadonlyMap<string, Deferred.Deferred<void>>>(new Map());
    const signalFor = (name: string) =>
      Effect.gen(function* () {
        const existing = (yield* Ref.get(signalsRef)).get(name);
        if (existing !== undefined) return existing;
        const created = yield* Deferred.make<void>();
        return yield* Ref.modify(signalsRef, (map) => {
          const raced = map.get(name);
          if (raced !== undefined) return [raced, map] as const;
          return [created, new Map(map).set(name, created)] as const;
        });
      });
    return Gates.of({
      block: (name) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(yield* signalFor(name), undefined);
          return yield* Effect.never;
        }),
      entered: (name) => Effect.flatMap(signalFor(name), Deferred.await),
    });
  }),
);

// ---------------------------------------------------------------------------
// Ledger: the production SQLite ledger over an in-memory database
// ---------------------------------------------------------------------------

interface LedgerTestInterface extends LedgerInterface {
  readonly allRuns: () => Effect.Effect<ReadonlyArray<RunView>>;
  readonly updateRunCount: () => Effect.Effect<number>;
  readonly db: DatabaseSync;
}

class LedgerTest extends Context.Service<LedgerTest, LedgerTestInterface>()(
  '@bb-codemode/Ledger/Test',
) {}

const runIdRowSchema = (row: unknown): string => {
  const record = asRecord(row);
  const id = record['id'];
  if (typeof id !== 'string') throw new Error('cm_runs row without id');
  return id;
};

const ledgerTestLayer = Layer.effectContext(
  Effect.sync(() => {
    const db = new DatabaseSync(':memory:');
    const { flush: _flush, ...ledger } = createSqliteLedger(db, () => undefined, { logThrottleMs: 0 });
    let updateRunCount = 0;
    const service = LedgerTest.of({
      ...ledger,
      updateRun: (runId, patch) =>
        Effect.suspend(() => {
          updateRunCount += 1;
          return ledger.updateRun(runId, patch);
        }),
      allRuns: () =>
        Effect.gen(function* () {
          const ids = db.prepare('SELECT id FROM cm_runs ORDER BY started_at ASC, id ASC').all().map(runIdRowSchema);
          const runs: RunView[] = [];
          for (const id of ids) {
            const run = yield* ledger.getRun(id);
            if (run !== null) runs.push(run);
          }
          return runs;
        }),
      updateRunCount: () => Effect.sync(() => updateRunCount),
      db,
    });
    return Context.empty().pipe(Context.add(Ledger, service), Context.add(LedgerTest, service));
  }),
);

// ---------------------------------------------------------------------------
// Workers fake: spawnThread records the thread, waitForTurn runs the handler
// ---------------------------------------------------------------------------

type SpawnHandler = (
  req: SpawnWorkerRequest,
  threadId: string,
) => Effect.Effect<WorkerTurnResult, WorkerFailed | SchemaInvalid>;

type SendHandler = (args: {
  readonly threadId: string;
  readonly prompt: string;
  readonly schema: Record<string, unknown> | null;
  readonly owns?: ReadonlyArray<string>;
}) => Effect.Effect<WorkerTurnResult, WorkerFailed | SchemaInvalid>;

interface WorkersTestInterface extends WorkersInterface {
  readonly setDefaults: (patch: Partial<ResolvedExecutionDefaults>) => Effect.Effect<void>;
  readonly setProviders: (providers: ReadonlyArray<ProviderCapabilities>) => Effect.Effect<void>;
  readonly setSpawnHandler: (handler: SpawnHandler) => Effect.Effect<void>;
  readonly setSendHandler: (handler: SendHandler) => Effect.Effect<void>;
  readonly setRetryDecision: (threadId: string, decision: RetryDecision) => Effect.Effect<void>;
  /** Runs inside `stopAndArchive` before the thread counts as archived. */
  readonly setArchiveDelay: (delay: Effect.Effect<void>) => Effect.Effect<void>;
  readonly spawnedRequests: () => Effect.Effect<ReadonlyArray<SpawnWorkerRequest>>;
  readonly spawnedThreads: () => Effect.Effect<ReadonlyArray<string>>;
  readonly activeThreads: () => Effect.Effect<ReadonlySet<string>>;
  readonly archivedThreads: () => Effect.Effect<ReadonlyArray<string>>;
  readonly notifications: () => Effect.Effect<
    ReadonlyArray<{ readonly threadId: string; readonly message: string }>
  >;
  readonly cancelledNotifications: () => Effect.Effect<
    ReadonlyArray<{ readonly threadId: string; readonly queuedMessageId: string }>
  >;
  readonly setQueueNextNotifications: (enabled: boolean) => Effect.Effect<void>;
  readonly maxObservedConcurrency: () => Effect.Effect<number>;
  readonly awaitFirstSpawn: () => Effect.Effect<void>;
  readonly awaitSpawnCount: (count: number) => Effect.Effect<void>;
}

interface SpawnWaiter {
  readonly target: number;
  readonly deferred: Deferred.Deferred<void>;
}

function partitionSpawnWaiters(
  list: ReadonlyArray<SpawnWaiter>,
  count: number,
): readonly [ReadonlyArray<SpawnWaiter>, ReadonlyArray<SpawnWaiter>] {
  const ready = list.filter((w) => count >= w.target);
  const remaining = list.filter((w) => count < w.target);
  return [ready, remaining] as const;
}

const withItem = <A>(set: ReadonlySet<A>, item: A): ReadonlySet<A> => new Set(set).add(item);

const withoutItem = <A>(set: ReadonlySet<A>, item: A): ReadonlySet<A> => {
  const next = new Set(set);
  next.delete(item);
  return next;
};

class WorkersTest extends Context.Service<WorkersTest, WorkersTestInterface>()(
  '@bb-codemode/Workers/Test',
) {}

const workersTestLayer = Layer.effectContext(
  Effect.gen(function* () {
    const trace = yield* LifecycleTrace;

    const defaultsRef = yield* Ref.make<ResolvedExecutionDefaults>({
      providerId: 'codex',
      model: 'gpt-5.4',
      reasoningLevel: 'medium',
      permissionMode: 'auto',
      projectId: 'proj_1',
      environmentId: 'env_origin',
      hostId: 'host_1',
      rootPath: '/workspace/origin',
    });

    const providersRef = yield* Ref.make<ReadonlyArray<ProviderCapabilities>>([
      { id: 'codex', permissionModes: ['accept-edits', 'auto', 'full'], available: true },
      { id: 'claude-code', permissionModes: ['accept-edits', 'auto', 'full'], available: true },
      { id: 'acp-antigravity', permissionModes: ['accept-edits', 'full'], available: true },
      { id: 'providerA', permissionModes: ['accept-edits', 'auto', 'full'], available: true },
      { id: 'providerB', permissionModes: ['accept-edits', 'auto', 'full'], available: true },
    ]);

    const seqRef = yield* Ref.make(0);
    const spawnedRef = yield* Ref.make<ReadonlyArray<SpawnWorkerRequest>>([]);
    const spawnedThreadsRef = yield* Ref.make<ReadonlyArray<string>>([]);
    const pendingRef = yield* Ref.make<ReadonlyMap<string, SpawnWorkerRequest>>(new Map());
    const activeRef = yield* Ref.make<ReadonlySet<string>>(new Set());
    const archivedRef = yield* Ref.make<ReadonlyArray<string>>([]);
    const notificationsRef = yield* Ref.make<
      ReadonlyArray<{ readonly threadId: string; readonly message: string }>
    >([]);
    const cancelledNotificationsRef = yield* Ref.make<
      ReadonlyArray<{ readonly threadId: string; readonly queuedMessageId: string }>
    >([]);
    const queueNextNotificationsRef = yield* Ref.make(false);
    const queuedSeqRef = yield* Ref.make(0);
    const retryDecisionsRef = yield* Ref.make<ReadonlyMap<string, RetryDecision>>(new Map());
    const inFlightRef = yield* Ref.make(0);
    const maxConcurrencyRef = yield* Ref.make(0);
    const firstSpawnLatch = yield* Latch.make();
    const archiveDelayRef = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const spawnWaitersRef = yield* Ref.make<ReadonlyArray<SpawnWaiter>>([]);

    const spawnHandlerRef = yield* Ref.make<SpawnHandler>((req, threadId) =>
      Effect.succeed({
        threadId,
        text: `reply:${req.providerId}/${req.model}:${req.prompt}`,
      }),
    );

    const sendHandlerRef = yield* Ref.make<SendHandler>((args) =>
      Effect.succeed({
        threadId: args.threadId,
        text: `turn:${args.threadId}:${args.prompt}`,
      }),
    );

    const notifySpawnWaiters = (count: number) =>
      Effect.gen(function* () {
        const waiters = yield* Ref.modify(spawnWaitersRef, (list) =>
          partitionSpawnWaiters(list, count),
        );
        for (const waiter of waiters) {
          yield* Deferred.succeed(waiter.deferred, undefined);
        }
      });

    const runTurn = (req: SpawnWorkerRequest, threadId: string) =>
      Effect.gen(function* () {
        const current = yield* Ref.updateAndGet(inFlightRef, (n) => n + 1);
        yield* Ref.update(maxConcurrencyRef, (m) => Math.max(m, current));
        const handler = yield* Ref.get(spawnHandlerRef);
        return yield* handler(req, threadId).pipe(
          Effect.ensuring(Ref.update(inFlightRef, (n) => Math.max(0, n - 1))),
        );
      });

    const service = WorkersTest.of({
      resolveDefaults: () => Ref.get(defaultsRef),
      listProviders: () => Ref.get(providersRef),
      spawnThread: (req) =>
        Effect.gen(function* () {
          const num = yield* Ref.updateAndGet(seqRef, (n) => n + 1);
          const threadId = `thr_worker_${num}`;
          yield* Ref.update(spawnedRef, (list) => [...list, req]);
          yield* Ref.update(spawnedThreadsRef, (list) => [...list, threadId]);
          yield* Ref.update(pendingRef, (map) => new Map(map).set(threadId, req));
          yield* Ref.update(activeRef, (set) => withItem(set, threadId));
          yield* trace.record({ kind: 'spawn_thread', id: threadId });
          yield* firstSpawnLatch.open;
          yield* notifySpawnWaiters(num);
          return {
            threadId,
            callId: req.callId,
            label: req.label,
            providerId: req.providerId,
            model: req.model,
            reasoningLevel: req.reasoningLevel,
            schema: req.schema,
          };
        }),
      waitForTurn: ({ worker }) =>
        Effect.gen(function* () {
          const req = (yield* Ref.get(pendingRef)).get(worker.threadId);
          if (req === undefined) {
            return yield* new WorkerFailed({
              threadId: worker.threadId,
              providerId: worker.providerId,
              model: worker.model,
              reason: 'No pending first turn.',
              isRateLimit: false,
              resetAtMs: null,
            });
          }
          return yield* runTurn(req, worker.threadId);
        }),
      sendAndWait: (args) =>
        Effect.gen(function* () {
          const handler = yield* Ref.get(sendHandlerRef);
          return yield* handler(args);
        }),
      stopAndArchive: (threadId) =>
        Effect.gen(function* () {
          yield* Effect.flatten(Ref.get(archiveDelayRef));
          yield* Ref.update(activeRef, (set) => withoutItem(set, threadId));
          yield* Ref.update(archivedRef, (list) => [...list, threadId]);
          yield* trace.record({ kind: 'archive_thread', id: threadId });
        }),
      checkRetryDecision: (threadId) =>
        Effect.gen(function* () {
          const map = yield* Ref.get(retryDecisionsRef);
          return (
            map.get(threadId) ?? {
              status: 'none',
              isRateLimit: false,
              resetAtMs: null,
              reason: null,
            }
          );
        }),
      notifyOrigin: (args) =>
        Effect.gen(function* () {
          yield* Ref.update(notificationsRef, (list) => [...list, args]);
          const shouldQueue = yield* Ref.get(queueNextNotificationsRef);
          if (!shouldQueue) return null;
          const n = yield* Ref.updateAndGet(queuedSeqRef, (v) => v + 1);
          return `qm_${n}`;
        }),
      cancelQueuedNotification: (args) =>
        Ref.update(cancelledNotificationsRef, (list) => [...list, args]),
      setDefaults: (patch) =>
        Ref.update(defaultsRef, (cur) => ({ ...cur, ...patch })),
      setProviders: (providers) => Ref.set(providersRef, providers),
      setSpawnHandler: (handler) => Ref.set(spawnHandlerRef, handler),
      setSendHandler: (handler) => Ref.set(sendHandlerRef, handler),
      setRetryDecision: (threadId, decision) =>
        Ref.update(retryDecisionsRef, (map) => new Map(map).set(threadId, decision)),
      setArchiveDelay: (delay) => Ref.set(archiveDelayRef, delay),
      spawnedRequests: () => Ref.get(spawnedRef),
      spawnedThreads: () => Ref.get(spawnedThreadsRef),
      activeThreads: () => Ref.get(activeRef),
      archivedThreads: () => Ref.get(archivedRef),
      notifications: () => Ref.get(notificationsRef),
      cancelledNotifications: () => Ref.get(cancelledNotificationsRef),
      setQueueNextNotifications: (enabled) => Ref.set(queueNextNotificationsRef, enabled),
      maxObservedConcurrency: () => Ref.get(maxConcurrencyRef),
      awaitFirstSpawn: () => firstSpawnLatch.await,
      awaitSpawnCount: (target) =>
        Effect.gen(function* () {
          const current = yield* Ref.get(seqRef);
          if (current >= target) return;
          const deferred = yield* Deferred.make<void>();
          yield* Ref.update(spawnWaitersRef, (list) => [...list, { target, deferred }]);
          const recheck = yield* Ref.get(seqRef);
          if (recheck >= target) {
            yield* Deferred.succeed(deferred, undefined);
          }
          yield* Deferred.await(deferred);
        }),
    });

    return Context.empty().pipe(
      Context.add(Workers, service),
      Context.add(WorkersTest, service),
    );
  }),
);

// ---------------------------------------------------------------------------
// WorkspaceHost fake: worktree release deletes the ledger record, like the adapter
// ---------------------------------------------------------------------------

type WorkspaceWriteHandler = (
  target: WorkspaceTarget,
  relPath: string,
  content: string,
) => Effect.Effect<{ readonly bytes: number }, HostExecFailed>;

type ExecResult = {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly truncated: boolean;
};

type WorkspaceExecHandler = (target: WorkspaceTarget, cmd: string) => Effect.Effect<ExecResult, HostExecFailed>;

type WorkspaceDiff = {
  readonly onlyPath?: string;
  readonly files: ReadonlyArray<{ readonly path: string; readonly status: string }>;
  readonly patch: string;
};

interface WorkspaceHostTestInterface extends WorkspaceHostInterface {
  readonly setFile: (rootPath: string, relPath: string, content: string) => Effect.Effect<void>;
  readonly setDiff: (rootPath: string, diff: WorkspaceDiff) => Effect.Effect<void>;
  readonly setDiffGate: (gate: Effect.Effect<void>) => Effect.Effect<void>;
  readonly setWriteHandler: (handler: WorkspaceWriteHandler) => Effect.Effect<void>;
  readonly setExecHandler: (handler: WorkspaceExecHandler) => Effect.Effect<void>;
  /** Runs after a worktree is created and before it is ready, like the adapter's readiness poll. */
  readonly setReadyGate: (gate: Effect.Effect<void>) => Effect.Effect<void>;
  readonly readCalls: () => Effect.Effect<
    ReadonlyArray<{ readonly target: WorkspaceTarget; readonly relPath: string }>
  >;
  readonly writeCalls: () => Effect.Effect<
    ReadonlyArray<{ readonly target: WorkspaceTarget; readonly relPath: string; readonly content: string }>
  >;
  readonly execCalls: () => Effect.Effect<
    ReadonlyArray<{
      readonly target: WorkspaceTarget;
      readonly cmd: string;
      readonly opts?: { readonly cwd?: string; readonly timeoutMs?: number; readonly maxOutputBytes?: number };
    }>
  >;
  readonly diffCalls: () => Effect.Effect<ReadonlyArray<WorkspaceTarget>>;
  readonly activeWorktrees: () => Effect.Effect<ReadonlySet<string>>;
  readonly acquiredWorktrees: () => Effect.Effect<ReadonlyArray<string>>;
  readonly deletedWorktrees: () => Effect.Effect<ReadonlyArray<string>>;
  readonly spilledFiles: () => Effect.Effect<ReadonlyMap<string, string>>;
}

function defaultWriteFile(
  filesRef: Ref.Ref<ReadonlyMap<string, string>>,
  target: WorkspaceTarget,
  relPath: string,
  content: string,
): Effect.Effect<{ readonly bytes: number }> {
  return Effect.gen(function* () {
    yield* Ref.update(filesRef, (map) => new Map(map).set(`${target.rootPath}::${relPath}`, content));
    return { bytes: new TextEncoder().encode(content).byteLength };
  });
}

interface WorktreeBook {
  readonly activeWtRef: Ref.Ref<ReadonlySet<string>>;
  readonly acquiredWtRef: Ref.Ref<ReadonlyArray<string>>;
  readonly deletedWtRef: Ref.Ref<ReadonlyArray<string>>;
  readonly trace: LifecycleTraceInterface;
  readonly ledger: LedgerInterface;
}

function releaseWorktreeLease(book: WorktreeBook, lease: WorktreeLease) {
  return Effect.gen(function* () {
    yield* Ref.update(book.activeWtRef, (set) => withoutItem(set, lease.environmentId));
    yield* Ref.update(book.deletedWtRef, (list) => [...list, lease.environmentId]);
    yield* book.trace.record({ kind: 'delete_worktree', id: lease.environmentId });
    yield* book.ledger.deleteWorktreeRecord(lease.environmentId);
  });
}

function createWorktreeLease(book: WorktreeBook, seqRef: Ref.Ref<number>, args: { hostId: string; label: string }) {
  return Effect.gen(function* () {
    const num = yield* Ref.updateAndGet(seqRef, (n) => n + 1);
    const environmentId = `env_wt_${num}`;
    const lease: WorktreeLease = {
      environmentId,
      hostId: args.hostId,
      path: `/workspace/worktrees/${args.label}_${num}`,
      branchName: `codemode/${args.label}-${num}`,
    };
    yield* Ref.update(book.activeWtRef, (set) => withItem(set, environmentId));
    yield* Ref.update(book.acquiredWtRef, (list) => [...list, environmentId]);
    yield* book.trace.record({ kind: 'acquire_worktree', id: environmentId });
    return lease;
  });
}

function grepFiles(
  files: ReadonlyMap<string, string>,
  rootPath: string,
  pattern: string,
): Array<{ path: string; line: number; text: string }> {
  const prefix = `${rootPath}::`;
  const regex = new RegExp(pattern);
  const matches: Array<{ path: string; line: number; text: string }> = [];
  for (const [key, content] of files.entries()) {
    if (!key.startsWith(prefix)) continue;
    content.split('\n').forEach((text, index) => {
      if (regex.test(text)) matches.push({ path: key.slice(prefix.length), line: index + 1, text });
    });
  }
  return matches;
}

class WorkspaceHostTest extends Context.Service<WorkspaceHostTest, WorkspaceHostTestInterface>()(
  '@bb-codemode/WorkspaceHost/Test',
) {}

const workspaceHostTestLayer = Layer.effectContext(
  Effect.gen(function* () {
    const book: WorktreeBook = {
      trace: yield* LifecycleTrace,
      ledger: yield* Ledger,
      activeWtRef: yield* Ref.make<ReadonlySet<string>>(new Set()),
      acquiredWtRef: yield* Ref.make<ReadonlyArray<string>>([]),
      deletedWtRef: yield* Ref.make<ReadonlyArray<string>>([]),
    };

    const filesRef = yield* Ref.make<ReadonlyMap<string, string>>(
      new Map([
        ['/workspace/origin::README.md', '# Origin Readme\nHello world'],
        ['/workspace/origin::src/index.ts', 'export const answer = 42;\n'],
      ]),
    );
    const diffsRef = yield* Ref.make<ReadonlyMap<string, WorkspaceDiff>>(new Map());
    const readCallsRef = yield* Ref.make<
      ReadonlyArray<{ readonly target: WorkspaceTarget; readonly relPath: string }>
    >([]);
    const writeCallsRef = yield* Ref.make<
      ReadonlyArray<{ readonly target: WorkspaceTarget; readonly relPath: string; readonly content: string }>
    >([]);
    const execCallsRef = yield* Ref.make<
      ReadonlyArray<{
        readonly target: WorkspaceTarget;
        readonly cmd: string;
        readonly opts?: { readonly cwd?: string; readonly timeoutMs?: number; readonly maxOutputBytes?: number };
      }>
    >([]);
    const diffCallsRef = yield* Ref.make<ReadonlyArray<WorkspaceTarget>>([]);
    const wtSeqRef = yield* Ref.make(0);
    const spilledRef = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
    const diffGateRef = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const readyGateRef = yield* Ref.make<Effect.Effect<void>>(Effect.void);

    const fileKey = (rootPath: string, relPath: string) => `${rootPath}::${relPath}`;

    const writeHandlerRef = yield* Ref.make<WorkspaceWriteHandler>((target, relPath, content) =>
      defaultWriteFile(filesRef, target, relPath, content),
    );

    const execHandlerRef = yield* Ref.make<WorkspaceExecHandler>((target, cmd) =>
      Effect.succeed({
        exitCode: 0,
        stdout: `executed[${target.rootPath}]: ${cmd}`,
        stderr: '',
        timedOut: false,
        truncated: false,
      }),
    );

    const service = WorkspaceHostTest.of({
      read: (target, relPath) =>
        Effect.gen(function* () {
          yield* Ref.update(readCallsRef, (list) => [...list, { target, relPath }]);
          const files = yield* Ref.get(filesRef);
          const content = files.get(fileKey(target.rootPath, relPath));
          if (content === undefined) {
            return yield* new HostExecFailed({
              operation: 'read',
              reason: `ENOENT: ${relPath} in ${target.rootPath}`,
            });
          }
          return content;
        }),
      readOptional: (target, relPath) =>
        Effect.gen(function* () {
          yield* Ref.update(readCallsRef, (list) => [...list, { target, relPath }]);
          const files = yield* Ref.get(filesRef);
          return files.get(fileKey(target.rootPath, relPath)) ?? null;
        }),
      exists: (target, relPath) =>
        Effect.gen(function* () {
          const files = yield* Ref.get(filesRef);
          return files.has(fileKey(target.rootPath, relPath));
        }),
      write: (target, relPath, content) =>
        Effect.gen(function* () {
          yield* Ref.update(writeCallsRef, (list) => [...list, { target, relPath, content }]);
          const handler = yield* Ref.get(writeHandlerRef);
          return yield* handler(target, relPath, content);
        }),
      list: (target, query, limit) =>
        Effect.gen(function* () {
          const files = yield* Ref.get(filesRef);
          const prefix = `${target.rootPath}::`;
          let matched = [...files.keys()]
            .filter((k) => k.startsWith(prefix))
            .map((k) => k.slice(prefix.length));
          if (query !== undefined) {
            matched = matched.filter((p) => p.includes(query));
          }
          return limit !== undefined ? matched.slice(0, limit) : matched;
        }),
      grep: (target, pattern, _glob, limit) =>
        Effect.gen(function* () {
          const matches = grepFiles(yield* Ref.get(filesRef), target.rootPath, pattern);
          const cap = limit ?? 100;
          return { matches: matches.slice(0, cap), truncated: matches.length > cap };
        }),
      exec: (target, cmd, opts) =>
        Effect.gen(function* () {
          yield* Ref.update(execCallsRef, (list) => [
            ...list,
            ...(opts !== undefined ? [{ target, cmd, opts }] : [{ target, cmd }]),
          ]);
          const handler = yield* Ref.get(execHandlerRef);
          return yield* handler(target, cmd);
        }),
      diff: (target, onlyPath) =>
        Effect.gen(function* () {
          yield* Ref.update(diffCallsRef, (list) => [...list, target]);
          yield* Effect.flatten(Ref.get(diffGateRef));
          const diffs = yield* Ref.get(diffsRef);
          return (
            diffs.get(fileKey(target.rootPath, onlyPath ?? '')) ?? {
              files: [{ path: 'src/patched.ts', status: 'M' }],
              patch: `diff --git a/src/patched.ts b/src/patched.ts (${target.rootPath})`,
            }
          );
        }),
      acquireWorktree: ({ hostId, label }) =>
        Effect.gen(function* () {
          const lease = yield* Effect.acquireRelease(
            createWorktreeLease(book, wtSeqRef, { hostId, label }),
            (created) => releaseWorktreeLease(book, created),
          );
          yield* Effect.flatten(Ref.get(readyGateRef));
          return lease;
        }),
      spillToThreadStorage: ({ originThreadId, runId, content }) =>
        Effect.gen(function* () {
          const spillPath = `/thread-storage/${originThreadId}/${runId}-result.json`;
          yield* Ref.update(spilledRef, (map) => new Map(map).set(spillPath, content));
          return spillPath;
        }),
      setFile: (rootPath, relPath, content) =>
        Ref.update(filesRef, (map) => new Map(map).set(fileKey(rootPath, relPath), content)),
      setDiff: (rootPath, diff) =>
        Ref.update(diffsRef, (map) => new Map(map).set(fileKey(rootPath, diff.onlyPath ?? ''), diff)),
      setWriteHandler: (handler) => Ref.set(writeHandlerRef, handler),
      setExecHandler: (handler) => Ref.set(execHandlerRef, handler),
      setDiffGate: (gate) => Ref.set(diffGateRef, gate),
      setReadyGate: (gate) => Ref.set(readyGateRef, gate),
      readCalls: () => Ref.get(readCallsRef),
      writeCalls: () => Ref.get(writeCallsRef),
      execCalls: () => Ref.get(execCallsRef),
      diffCalls: () => Ref.get(diffCallsRef),
      activeWorktrees: () => Ref.get(book.activeWtRef),
      acquiredWorktrees: () => Ref.get(book.acquiredWtRef),
      deletedWorktrees: () => Ref.get(book.deletedWtRef),
      spilledFiles: () => Ref.get(spilledRef),
    });

    return Context.empty().pipe(
      Context.add(WorkspaceHost, service),
      Context.add(WorkspaceHostTest, service),
    );
  }),
);

// ---------------------------------------------------------------------------
// Synth fake
// ---------------------------------------------------------------------------

type SynthHandler = (
  request: SynthRequest,
) => Effect.Effect<JsonValue | string, SynthToolUse | SchemaInvalid | WorkerFailed>;

interface SynthTestInterface extends SynthInterface {
  readonly setHandler: (handler: SynthHandler) => Effect.Effect<void>;
  readonly calls: () => Effect.Effect<ReadonlyArray<SynthRequest>>;
}

class SynthTest extends Context.Service<SynthTest, SynthTestInterface>()(
  '@bb-codemode/Synth/Test',
) {}

const defaultSynthReply = (req: SynthRequest): JsonValue => {
  if (req.schema === null) return `synth:${req.prompt}`;
  return { summary: `synth:${req.prompt}`, count: 1 };
};

const synthTestLayer = Layer.effectContext(
  Effect.gen(function* () {
    const callsRef = yield* Ref.make<ReadonlyArray<SynthRequest>>([]);
    const handlerRef = yield* Ref.make<SynthHandler>((req) => Effect.succeed(defaultSynthReply(req)));

    const service = SynthTest.of({
      complete: (req) =>
        Effect.gen(function* () {
          yield* Ref.update(callsRef, (list) => [...list, req]);
          const handler = yield* Ref.get(handlerRef);
          return yield* handler(req);
        }),
      setHandler: (handler) => Ref.set(handlerRef, handler),
      calls: () => Ref.get(callsRef),
    });

    return Context.empty().pipe(Context.add(Synth, service), Context.add(SynthTest, service));
  }),
);

// ---------------------------------------------------------------------------
// McpBridge fake
// ---------------------------------------------------------------------------

interface McpBridgeTestInterface extends McpBridgeInterface {
  readonly setCallHandler: (
    handler: (path: string, input: JsonValue) => Effect.Effect<JsonValue, ExecutorBridgeError>,
  ) => Effect.Effect<void>;
  readonly recordedCalls: () => Effect.Effect<
    ReadonlyArray<{ readonly path: string; readonly input: JsonValue }>
  >;
}

class McpBridgeTest extends Context.Service<McpBridgeTest, McpBridgeTestInterface>()(
  '@bb-codemode/McpBridge/Test',
) {}

const mcpBridgeTestLayer = Layer.effectContext(
  Effect.gen(function* () {
    const callsRef = yield* Ref.make<
      ReadonlyArray<{ readonly path: string; readonly input: JsonValue }>
    >([]);
    const handlerRef = yield* Ref.make<
      (path: string, input: JsonValue) => Effect.Effect<JsonValue, ExecutorBridgeError>
    >((path, input) => Effect.succeed({ ok: true, path, input }));

    const service = McpBridgeTest.of({
      search: (args) => Effect.succeed([{ path: 'tools.github.listIssues', query: args.query ?? '' }]),
      describe: (args) => Effect.succeed({ paths: [...args.paths] }),
      call: (args) =>
        Effect.gen(function* () {
          yield* Ref.update(callsRef, (list) => [...list, { path: args.path, input: args.input }]);
          const handler = yield* Ref.get(handlerRef);
          return yield* handler(args.path, args.input);
        }),
      execute: (args) => Effect.succeed({ executed: args.code }),
      setCallHandler: (handler) => Ref.set(handlerRef, handler),
      recordedCalls: () => Ref.get(callsRef),
    });

    return Context.empty().pipe(
      Context.add(McpBridge, service),
      Context.add(McpBridgeTest, service),
    );
  }),
);

// ---------------------------------------------------------------------------
// Composed test harness layer
// ---------------------------------------------------------------------------

function makeTestEnv(configOverrides?: EngineConfigValue) {
  const infra = Layer.mergeAll(lifecycleTraceLayer, ledgerTestLayer, gatesLayer);
  const ports = Layer.mergeAll(
    workersTestLayer,
    workspaceHostTestLayer,
    synthTestLayer,
    mcpBridgeTestLayer,
    Layer.succeed(EngineConfig, {
      aliases: { fast: 'codex/gpt-5.4-mini#low' },
      maxConcurrency: 6,
      returnBudgetBytes: 8192,
      depthLimit: 2,
      defaultWaitMs: 60_000,
      maxWaitMs: 120_000,
      ...configOverrides,
    }),
  ).pipe(Layer.provideMerge(infra));

  return CodemodeEngine.layer.pipe(Layer.provideMerge(ports));
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const testFullComposition = () =>
  Effect.gen(function* () {
        const engine = yield* CodemodeEngine.Service;
        const workspaceTest = yield* WorkspaceHostTest;
        const mcpTest = yield* McpBridgeTest;
        const synthTest = yield* SynthTest;
        const workersTest = yield* WorkersTest;
        const ledgerTest = yield* LedgerTest;

        yield* synthTest.setHandler((req) =>
          Effect.succeed({
            digest: `merged:${req.label}`,
            items: 2,
          }),
        );

        const code = `
// @input: rubric <<'END'
Check invariants and diff cleanly.
END
phase('gather');
const readme: string = await workspace.read('README.md');
const issues = await mcp.call('tools.github.listIssues', { state: 'open' });

phase('fan-out');
const reviews = await parallel([
  () => agent('review A', { label: 'rev-a', model: 'fast' }),
  () => agent('review B', { label: 'rev-b', model: 'claude-code/claude-sonnet-4-6#medium' }),
]);

phase('worktree-session');
const s = await session({ label: 'patch-fix', isolation: 'worktree', model: 'codex/gpt-5.4#high' });
const threadIdDesc = Object.getOwnPropertyDescriptor(s, 'threadId');
const worktreeDesc = Object.getOwnPropertyDescriptor(s, 'worktree');
const sessionThreadId = s.threadId;
const sessionBranch = s.worktree ? s.worktree.branchName : null;
const turn = await s.send('apply fix');
const execOut = await s.exec('pnpm test');
const diffOut = await s.diff();
await s.close();

phase('synthesise');
const synthOut = await llm({
  label: 'final-digest',
  prompt: 'Summarise',
  input: { readme, issues, reviews, turn, rubric: inputs.rubric, tag: args.tag },
  schema: {
    type: 'object',
    properties: {
      digest: { type: 'string' },
      items: { type: 'number' },
    },
    required: ['digest', 'items'],
  },
});

log('completed', synthOut.digest);
return {
  readmeHead: readme.split('\\n')[0],
  mcpPath: issues.path,
  reviewCount: reviews.length,
  sessionThreadId,
  sessionBranch,
  threadIdReadonly: threadIdDesc?.writable === false,
  worktreeReadonly: worktreeDesc?.writable === false,
  execStdout: execOut.stdout,
  diffPatch: diffOut.patch,
  synthOut,
  rubric: inputs.rubric,
};
`;

        const outcome = yield* engine.startRun({
         depth: 0,
          originThreadId: 'thr_origin_1',
          label: 'full-composition',
          code,
          args: { tag: 'v1' },
        });

        expect(outcome.mode).toBe('inline');
        if (outcome.mode !== 'inline') return;

        expect(outcome.spilledPath).toBeNull();
        expect(outcome.directive).toBe(`::bb-codemode-run{id="${outcome.runId}"}`);
        expect(outcome.value).toMatchObject({
          readmeHead: '# Origin Readme',
          mcpPath: 'tools.github.listIssues',
          reviewCount: 2,
          threadIdReadonly: true,
          worktreeReadonly: true,
          synthOut: { digest: 'merged:final-digest', items: 2 },
          rubric: 'Check invariants and diff cleanly.',
        });

        // Verify session.exec and session.diff targeted the session's OWN worktree, NOT origin!
        const execCalls = yield* workspaceTest.execCalls();
        expect(execCalls).toHaveLength(1);
        expect(execCalls[0]!.target.rootPath).toContain('/workspace/worktrees/patch-fix_');
        expect(execCalls[0]!.target.environmentId).not.toBe('env_origin');

        const diffCalls = yield* workspaceTest.diffCalls();
        expect(diffCalls.some((t) => t.rootPath.includes('/workspace/worktrees/patch-fix_'))).toBe(
          true,
        );

        // Verify alias expanded for rev-a and MCP/Synth recorded
        const spawns = yield* workersTest.spawnedRequests();
        const revA = spawns.find((r) => r.label === 'rev-a');
        expect(revA?.providerId).toBe('codex');
        expect(revA?.model).toBe('gpt-5.4-mini');
        expect(revA?.reasoningLevel).toBe('low');

        const mcpCalls = yield* mcpTest.recordedCalls();
        expect(mcpCalls).toHaveLength(1);
        expect(mcpCalls[0]!.path).toBe('tools.github.listIssues');

        // Zero leaked sessions or worktrees after completion
        expect((yield* workersTest.activeThreads()).size).toBe(0);
        expect((yield* workspaceTest.activeWorktrees()).size).toBe(0);

        // Ledger persisted logs, phase, calls, and succeeded status
        const runView = yield* ledgerTest.getRun(outcome.runId);
        expect(runView?.status).toBe('succeeded');
        expect(runView?.phase).toBe('synthesise');
        expect(runView?.logs).toContain('completed merged:final-digest');
      }).pipe(Effect.provide(makeTestEnv()));

const testInlineVsBackground = () =>
  Effect.gen(function* () {
        const engine = yield* CodemodeEngine.Service;
        const workersTest = yield* WorkersTest;
        const ledgerTest = yield* LedgerTest;

        // Part A: Fast inline completion (no notifyOrigin)
        const fastOutcome = yield* engine.startRun({
         depth: 0,
          originThreadId: 'thr_origin_fast',
          label: 'fast-run',
          code: 'const r = await agent("quick"); return { text: r.text };',
          waitMs: 60_000,
        });
        expect(fastOutcome.mode).toBe('inline');
        expect(yield* workersTest.notifications()).toHaveLength(0);

        // Part B: Slow run auto-backgrounds after 60s on TestClock and notifies ONCE on completion at 90s
        const finishedLatch = yield* Latch.make();
        yield* workersTest.setSpawnHandler((req, threadId) =>
          Effect.gen(function* () {
            yield* Effect.sleep(Duration.seconds(90));
            return { threadId, text: `slow:${req.prompt}` };
          }),
        );

        const startFiber = yield* Effect.forkScoped(
          engine.startRun({
           depth: 0,
            originThreadId: 'thr_origin_bg',
            label: 'slow-run',
            code: 'const r = await agent("take-90s"); return { text: r.text };',
            waitMs: 60_000,
          }),
        );

        // Deterministically wait until the slow worker is spawned (2nd spawn overall)
        yield* workersTest.awaitSpawnCount(2);

        // Advance TestClock by 60s -> startRun auto-backgrounds!
        yield* TestClock.adjust(Duration.seconds(60));
        const bgOutcome = yield* Fiber.join(startFiber);

        expect(bgOutcome.mode).toBe('background');
        const midRun = yield* ledgerTest.getRun(bgOutcome.runId);
        expect(midRun?.backgrounded).toBe(true);
        expect(midRun?.status).toBe('running');
        expect(yield* workersTest.notifications()).toHaveLength(0);

        // Advance remaining 30s -> background fiber completes and notifies ONCE
        yield* TestClock.adjust(Duration.seconds(30));

        // Poll until ledger marks succeeded (deterministic yield loop over microtasks)
        for (let i = 0; i < 50; i += 1) {
          const cur = yield* ledgerTest.getRun(bgOutcome.runId);
          if (cur?.status === 'succeeded') {
            yield* finishedLatch.open;
            break;
          }
          yield* Effect.yieldNow;
        }

        const doneRun = yield* ledgerTest.getRun(bgOutcome.runId);
        expect(doneRun?.status).toBe('succeeded');
        const notes = yield* workersTest.notifications();
        expect(notes).toHaveLength(1);
        expect(notes[0]!.threadId).toBe('thr_origin_bg');
        expect(notes[0]!.message).toContain(bgOutcome.runId);
        expect(notes[0]!.message).toContain(bgOutcome.directive);
      }).pipe(Effect.provide(makeTestEnv()));

const testStopRunTeardownOrder = () =>
  Effect.gen(function* () {
        const engine = yield* CodemodeEngine.Service;
        const workersTest = yield* WorkersTest;
        const workspaceTest = yield* WorkspaceHostTest;
        const ledgerTest = yield* LedgerTest;
        const trace = yield* LifecycleTrace;

        const blockLatch = yield* Latch.make();
        yield* workersTest.setSendHandler(() =>
          Effect.gen(function* () {
            yield* blockLatch.open;
            return yield* Effect.never;
          }),
        );

        const outcome = yield* engine.startRun({
         depth: 0,
          originThreadId: 'thr_stop_test',
          label: 'multi-session-stop',
          background: true,
          code: `
            const s1 = await session({ label: 'wt-a', isolation: 'worktree' });
            const s2 = await session({ label: 'wt-b', isolation: 'worktree' });
            await s1.send('block-forever');
            return { ok: true };
          `,
        });
        expect(outcome.mode).toBe('background');

        // Wait until both sessions are open and s1.send is blocked
        yield* blockLatch.await;
        expect((yield* workersTest.activeThreads()).size).toBe(2);
        expect((yield* workspaceTest.activeWorktrees()).size).toBe(2);

        const stopped = yield* engine.stopRun(outcome.runId);
        expect(stopped).toBe(true);
        // Second stopRun returns false (already gone)
        expect(yield* engine.stopRun(outcome.runId)).toBe(false);

        // Zero leaks!
        expect((yield* workersTest.activeThreads()).size).toBe(0);
        expect((yield* workspaceTest.activeWorktrees()).size).toBe(0);

        // Exact teardown order: ALL archive_thread events happen strictly BEFORE ANY delete_worktree event!
        const events = yield* trace.events();
        const archiveIndices = events
          .map((e, idx) => (e.kind === 'archive_thread' ? idx : -1))
          .filter((i) => i >= 0);
        const deleteIndices = events
          .map((e, idx) => (e.kind === 'delete_worktree' ? idx : -1))
          .filter((i) => i >= 0);

        expect(archiveIndices).toHaveLength(2);
        expect(deleteIndices).toHaveLength(2);
        expect(Math.max(...archiveIndices)).toBeLessThan(Math.min(...deleteIndices));

        const runView = yield* ledgerTest.getRun(outcome.runId);
        expect(runView?.status).toBe('stopped');
      }).pipe(Effect.provide(makeTestEnv()));

const testErrorAndTimeoutTeardownOrder = () =>
  Effect.gen(function* () {
        const engine = yield* CodemodeEngine.Service;
        const workersTest = yield* WorkersTest;
        const workspaceTest = yield* WorkspaceHostTest;
        const trace = yield* LifecycleTrace;

        // Error case: opens two sessions then throws without closing them
        const errExit = yield* engine
          .startRun({
            depth: 0,
            originThreadId: 'thr_err_teardown',
            label: 'throw-with-open-sessions',
            code: `
              const s1 = await session({ label: 'err-a', isolation: 'worktree' });
              const s2 = await session({ label: 'err-b', isolation: 'worktree' });
              throw new Error('boom after opening sessions');
            `,
          })
          .pipe(Effect.exit);

        expect(Exit.isFailure(errExit)).toBe(true);
        expect((yield* workersTest.activeThreads()).size).toBe(0);
        expect((yield* workspaceTest.activeWorktrees()).size).toBe(0);

        const errEvents = yield* trace.events();
        const errArchiveIdx = errEvents
          .map((e, idx) => (e.kind === 'archive_thread' ? idx : -1))
          .filter((i) => i >= 0);
        const errDeleteIdx = errEvents
          .map((e, idx) => (e.kind === 'delete_worktree' ? idx : -1))
          .filter((i) => i >= 0);
        expect(errArchiveIdx).toHaveLength(2);
        expect(errDeleteIdx).toHaveLength(2);
        expect(Math.max(...errArchiveIdx)).toBeLessThan(Math.min(...errDeleteIdx));

        // Timeout case: opens session then hangs until timeoutMs expires on TestClock
        const hangLatch = yield* Latch.make();
        yield* workersTest.setSendHandler(() =>
          Effect.gen(function* () {
            yield* hangLatch.open;
            return yield* Effect.never;
          }),
        );

        const beforeTimeoutEventCount = errEvents.length;
        const timeoutFiber = yield* Effect.forkScoped(
          engine
            .startRun({
              depth: 0,
              originThreadId: 'thr_timeout_teardown',
              label: 'timeout-with-session',
              timeoutMs: 10_000,
              code: `
                const s = await session({ label: 'to-a', isolation: 'worktree' });
                await s.send('hang');
                return 'never';
              `,
            })
            .pipe(Effect.exit),
        );

        yield* hangLatch.await;
        yield* TestClock.adjust(Duration.seconds(10));
        const timeoutExit = yield* Fiber.join(timeoutFiber);

        expect(Exit.isFailure(timeoutExit)).toBe(true);
        expect((yield* workersTest.activeThreads()).size).toBe(0);
        expect((yield* workspaceTest.activeWorktrees()).size).toBe(0);

        const timeoutEvents = (yield* trace.events()).slice(beforeTimeoutEventCount);
        const toArchive = timeoutEvents.findIndex((e) => e.kind === 'archive_thread');
        const toDelete = timeoutEvents.findIndex((e) => e.kind === 'delete_worktree');
        expect(toArchive).toBeGreaterThanOrEqual(0);
        expect(toDelete).toBeGreaterThan(toArchive);
      }).pipe(Effect.provide(makeTestEnv()));

const testCircuitBreakerIsolation = () =>
  Effect.gen(function* () {
        const engine = yield* CodemodeEngine.Service;
        const workersTest = yield* WorkersTest;
        const ledgerTest = yield* LedgerTest;

        yield* TestClock.setTime(1_000_000);

        let providerACalls = 0;
        yield* workersTest.setSpawnHandler((req, threadId) =>
          Effect.gen(function* () {
            if (req.providerId === 'providerA' && req.model === 'model1') {
              providerACalls += 1;
              if (providerACalls === 1) {
                // First call: provider-retry says 'retrying' -> must NOT trip breaker!
                yield* workersTest.setRetryDecision(threadId, {
                  status: 'retrying',
                  isRateLimit: true,
                  resetAtMs: 1_060_000,
                  reason: 'provider-retry backoff active',
                });
                return yield* new WorkerFailed({
                  threadId,
                  providerId: req.providerId,
                  model: req.model,
                  reason: '429 rate limited (retrying)',
                  isRateLimit: true,
                  resetAtMs: 1_060_000,
                });
              }
              if (providerACalls === 2) {
                // Second call: provider-retry says 'declined' -> MUST trip breaker!
                yield* workersTest.setRetryDecision(threadId, {
                  status: 'declined',
                  isRateLimit: true,
                  resetAtMs: 1_060_000,
                  reason: 'quota exhausted',
                });
                return yield* new WorkerFailed({
                  threadId,
                  providerId: req.providerId,
                  model: req.model,
                  reason: '429 rate limited (declined)',
                  isRateLimit: true,
                  resetAtMs: 1_060_000,
                });
              }
            }
            return { threadId, text: `ok:${req.providerId}/${req.model}` };
          }),
        );

        const outcome = yield* engine.startRun({
         depth: 0,
          originThreadId: 'thr_breaker_test',
          label: 'breaker-isolation',
          code: `
            const results = {};

            // 1. Retrying rate-limit: must NOT trip breaker
            try {
              await agent('call-1', { label: 'a1', model: 'providerA/model1' });
            } catch (err) {
              results.firstErrTag = err._tag;
            }

            // 2. Subsequent call still reaches providerA/model1 (not BreakerOpen!), gets declined -> trips breaker!
            try {
              await agent('call-2', { label: 'a2', model: 'providerA/model1' });
            } catch (err) {
              results.secondErrTag = err._tag;
            }

            // 3. Third call to providerA/model1 is rejected locally with BreakerOpen (no worker spawn!)
            try {
              await agent('call-3', { label: 'a3', model: 'providerA/model1' });
            } catch (err) {
              results.thirdErrTag = err._tag;
            }

            // 4. Independent (providerB, model2) succeeds!
            const b = await agent('call-b', { label: 'b1', model: 'providerB/model2' });
            results.bText = b.text;

            return results;
          `,
        });

        expect(outcome.mode).toBe('inline');
        if (outcome.mode !== 'inline') return;

        expect(outcome.value).toEqual({
          firstErrTag: 'Codemode.WorkerFailed',
          secondErrTag: 'Codemode.WorkerFailed',
          thirdErrTag: 'Codemode.BreakerOpen',
          bText: 'ok:providerB/model2',
        });

        // providerA/model1 was only spawned TWICE (never double-retried, and 3rd call blocked by breaker)
        expect(providerACalls).toBe(2);

        const runView = yield* ledgerTest.getRun(outcome.runId);
        const call1 = runView?.calls.find((c) => c.label === 'a1');
        const call2 = runView?.calls.find((c) => c.label === 'a2');
        const call3 = runView?.calls.find((c) => c.label === 'a3');
        expect(call1?.breakerTripped).toBe(false);
        expect(call2?.breakerTripped).toBe(true);
        expect(call3?.breakerTripped).toBe(true);

        // Advance past resetAtMs (60s) -> breaker closes and providerA/model1 succeeds again!
        yield* TestClock.adjust(Duration.seconds(65));
        const afterReset = yield* engine.startRun({
         depth: 0,
          originThreadId: 'thr_breaker_test',
          label: 'breaker-recovered',
          code: 'const r = await agent("after-reset", { model: "providerA/model1" }); return r.text;',
        });
        expect(afterReset.mode).toBe('inline');
        if (afterReset.mode === 'inline') {
          expect(afterReset.value).toBe('ok:providerA/model1');
        }
      }).pipe(Effect.provide(makeTestEnv()));

const testPermissionEscalationAndClamp = () =>
  Effect.gen(function* () {
        const engine = yield* CodemodeEngine.Service;
        const workersTest = yield* WorkersTest;
        const ledgerTest = yield* LedgerTest;

        yield* workersTest.setDefaults({ permissionMode: 'auto' });

        // Part A: Escalation (auto -> full on codex) rejected with Codemode.PermissionEscalation
        const caughtOutcome = yield* engine.startRun({
         depth: 0,
          originThreadId: 'thr_perm_test',
          label: 'perm-check',
          code: `
            let escalatedTag = null;
            let escalatedMsg = null;
            try {
              await agent('escalate', { label: 'bad-perm', model: 'codex/gpt-5.4', permissionMode: 'full' });
            } catch (err) {
              escalatedTag = err._tag;
              escalatedMsg = err.message;
            }

            // ACP provider lacks 'auto', so origin 'auto' clamps to 'full' with clampedFull: true
            const acp = await agent('acp-task', { label: 'acp-ok', model: 'acp-antigravity/gemini-3-pro' });
            return {
              escalatedTag,
              escalatedMsg,
              acpClampedFull: acp.clampedFull,
              acpProvider: acp.provider,
            };
          `,
        });

        expect(caughtOutcome.mode).toBe('inline');
        if (caughtOutcome.mode !== 'inline') return;

        expect(caughtOutcome.value).toMatchObject({
          escalatedTag: 'Codemode.PermissionEscalation',
          acpClampedFull: true,
          acpProvider: 'acp-antigravity',
        });

        const spawns = yield* workersTest.spawnedRequests();
        // bad-perm was NEVER spawned!
        expect(spawns.some((s) => s.label === 'bad-perm')).toBe(false);
        const acpSpawn = spawns.find((s) => s.label === 'acp-ok');
        expect(acpSpawn?.permissionMode).toBe('full');

        // Ledger records clampedFull: true on ACP call row
        const runView = yield* ledgerTest.getRun(caughtOutcome.runId);
        const acpCall = runView?.calls.find((c) => c.label === 'acp-ok');
        expect(acpCall?.clampedFull).toBe(true);
        const badCall = runView?.calls.find((c) => c.label === 'bad-perm');
        expect(badCall?.status).toBe('failed');
        expect(badCall?.error).toContain('Codemode.PermissionEscalation');
      }).pipe(Effect.provide(makeTestEnv()));

const testReturnCapSpill = () =>
  Effect.gen(function* () {
        const engine = yield* CodemodeEngine.Service;
        const workspaceTest = yield* WorkspaceHostTest;
        const ledgerTest = yield* LedgerTest;

        const outcome = yield* engine.startRun({
         depth: 0,
          originThreadId: 'thr_spill_test',
          label: 'oversized-return',
          code: `
            const big = 'x'.repeat(20000);
            return { payload: big, count: 123 };
          `,
        });

        expect(outcome.mode).toBe('inline');
        if (outcome.mode !== 'inline') return;

        expect(outcome.bytes).toBeGreaterThan(8192);
        expect(outcome.spilledPath).toBe(
          `/thread-storage/thr_spill_test/${outcome.runId}-result.json`,
        );
        expect(outcome.preview).toBeDefined();
        expect(new TextEncoder().encode(outcome.preview!).byteLength).toBeLessThanOrEqual(2048);
        expect(outcome.hint).toContain('over the 8192-byte inline budget');

        // Inline value returned to caller is compact & bounded under 8 KiB
        expect(new TextEncoder().encode(JSON.stringify(outcome.value)).byteLength).toBeLessThan(
          8192,
        );

        // Full JSON was written verbatim to thread storage
        const spilled = yield* workspaceTest.spilledFiles();
        const stored = spilled.get(outcome.spilledPath!);
        expect(stored).toBeDefined();
        expect(JSON.parse(stored!)).toEqual({ payload: 'x'.repeat(20000), count: 123 });

        const runView = yield* ledgerTest.getRun(outcome.runId);
        expect(runView?.status).toBe('succeeded');
        expect(runView?.returnBytes).toBe(outcome.bytes);
        expect(runView?.spilledPath).toBe(outcome.spilledPath);
      }).pipe(Effect.provide(makeTestEnv()));

const testReconcileOnBoot = () =>
  Effect.gen(function* () {
        const engine = yield* CodemodeEngine.Service;
        const ledgerTest = yield* LedgerTest;
        const workersTest = yield* WorkersTest;

        yield* TestClock.setTime(500_000);

        const crashedRun: RunView = {
          id: 'cm_crashed_1',
          originThreadId: 'thr_origin_crash',
          projectId: 'proj_1',
          environmentId: 'env_origin',
          label: 'crashed-run',
          status: 'running',
          phase: 'apply',
          backgrounded: true,
          startedAt: 400_000,
          updatedAt: 450_000,
          finishedAt: null,
          returnBytes: null,
          spilledPath: null,
          error: null,
          logs: ['started'],
          calls: [
            {
              id: 'cm_crashed_1_c1',
              seq: 1,
              kind: 'workspace',
              durability: 'read',
              label: 'workspace.read',
              phase: 'gather',
              status: 'succeeded',
              providerId: null,
              model: null,
              reasoningLevel: null,
              threadId: null,
              worktreeBranch: null,
              clampedFull: false,
              breakerTripped: false,
              startedAt: 400_100,
              finishedAt: 400_200,
              error: null,
            },
            {
              id: 'cm_crashed_1_c2',
              seq: 2,
              kind: 'agent',
              durability: 'agent',
              label: 'orphan-worker',
              phase: 'apply',
              status: 'running',
              providerId: 'codex',
              model: 'gpt-5.4',
              reasoningLevel: 'medium',
              threadId: 'thr_orphan_1',
              worktreeBranch: null,
              clampedFull: false,
              breakerTripped: false,
              startedAt: 410_000,
              finishedAt: null,
              error: null,
            },
            {
              id: 'cm_crashed_1_c3',
              seq: 3,
              kind: 'mcp',
              durability: 'mutation',
              label: 'mcp.call:tools.github.createIssue',
              phase: 'apply',
              status: 'running',
              providerId: null,
              model: null,
              reasoningLevel: null,
              threadId: null,
              worktreeBranch: null,
              clampedFull: false,
              breakerTripped: false,
              startedAt: 420_000,
              finishedAt: null,
              error: null,
            },
            {
              id: 'cm_crashed_1_c4',
              seq: 4,
              kind: 'session',
              durability: 'agent',
              label: 'orphan-session',
              phase: 'apply',
              status: 'succeeded',
              providerId: 'codex',
              model: 'gpt-5.4',
              reasoningLevel: 'high',
              threadId: 'thr_orphan_session_2',
              worktreeBranch: 'codemode/fix-1',
              clampedFull: false,
              breakerTripped: false,
              startedAt: 405_000,
              finishedAt: 406_000,
              error: null,
            },
          ],
        };

        yield* ledgerTest.createRun(crashedRun);

        const reconciled = yield* engine.reconcileOnBoot();
        expect(reconciled).toBe(1);

        const after = yield* ledgerTest.getRun('cm_crashed_1');
        expect(after?.status).toBe('interrupted');
        expect(after?.finishedAt).toBe(500_000);

        const callBySeq = (seq: number): CallView | undefined =>
          after?.calls.find((c) => c.seq === seq);
        expect(callBySeq(1)?.status).toBe('succeeded');
        expect(callBySeq(2)?.status).toBe('cancelled');
        expect(callBySeq(3)?.status).toBe('unknown');
        expect(callBySeq(4)?.status).toBe('succeeded');

        // Both recorded child threads were stopped & archived
        const archived = yield* workersTest.archivedThreads();
        expect(archived).toContain('thr_orphan_1');
        expect(archived).toContain('thr_orphan_session_2');

        // Second reconcileOnBoot finds 0 running runs
        expect(yield* engine.reconcileOnBoot()).toBe(0);
      }).pipe(Effect.provide(makeTestEnv()));

const testOwnsConcurrencyAndPipeline = () =>
  Effect.gen(function* () {
        const engine = yield* CodemodeEngine.Service;
        const workersTest = yield* WorkersTest;
        const workspaceTest = yield* WorkspaceHostTest;

        // 1. Concurrency semaphore (maxConcurrency = 2) + pipeline + llm.map
        yield* workersTest.setSpawnHandler((req, threadId) =>
          Effect.gen(function* () {
            yield* Effect.yieldNow;
            return { threadId, text: `done:${req.label}` };
          }),
        );

        const pipeRes = yield* engine.startRun({
         depth: 0,
          originThreadId: 'thr_sem_test',
          label: 'sem-and-pipeline',
          code: `
            const fanned = await parallel(
              [1, 2, 3, 4, 5, 6].map((n) => () => agent('task ' + n, { label: 't' + n })),
              { limit: 6 },
            );
            const piped = await pipeline(
              [1, 2, 3],
              async (x) => x * 10,
              async (x) => x + 1,
            );
            const mapped = await llm.map(['a', 'b'], 'tag this');
            return { fannedCount: fanned.length, piped, mapped };
          `,
        });

        expect(pipeRes.mode).toBe('inline');
        if (pipeRes.mode === 'inline') {
          expect(pipeRes.value).toEqual({
            fannedCount: 6,
            piped: [11, 21, 31],
            mapped: ['synth:tag this', 'synth:tag this'],
          });
        }
        expect(yield* workersTest.maxObservedConcurrency()).toBeLessThanOrEqual(2);

        // 2. Ownership preflight conflict on overlapping owns + prompt scope forwarding + no post-turn diff failure
        yield* workspaceTest.setDiff('/workspace/origin', { files: [], patch: '' });

        const seenSendOwns: Array<ReadonlyArray<string> | undefined> = [];
        yield* workersTest.setSpawnHandler((req, threadId) =>
          Effect.gen(function* () {
            if (req.label === 'writer-a') {
              yield* workspaceTest.setDiff('/workspace/origin', {
                files: [
                  { path: 'src/billing.ts', status: 'M' },
                  { path: '.pnpm-store/v10/files/cache', status: '??' },
                ],
                patch: 'sibling and cache edits',
              });
            }
            return { threadId, text: 'ok' };
          }),
        );
        yield* workersTest.setSendHandler((args) =>
          Effect.sync(() => {
            seenSendOwns.push(args.owns);
            return { threadId: args.threadId, text: 'sent' };
          }),
        );

        const ownsOutcome = yield* engine.startRun({
          depth: 0,
          originThreadId: 'thr_owns_test',
          label: 'owns-lock',
          code: `
            let preflightTag = null;
            let preflightMessage = null;
            const s = await session({ label: 'holder', owns: ['src/auth/**'] });
            await s.send('follow-up');
            try {
              await agent('overlap', { label: 'intruder', owns: ['src/auth/login.ts'] });
            } catch (err) {
              preflightTag = err._tag;
              preflightMessage = err.message;
            }
            await s.close();

            const afterClose = await agent('disjoint edit', { label: 'writer-a', owns: ['src/auth/**'] });
            const wt = await session({ label: 'wt-holder', isolation: 'worktree', owns: ['src/auth/**'] });
            await wt.close();
            return { preflightTag, preflightMessage, afterCloseText: afterClose.text };
          `,
        });

        expect(ownsOutcome.mode).toBe('inline');
        if (ownsOutcome.mode === 'inline') {
          expect(ownsOutcome.value).toMatchObject({
            preflightTag: 'Codemode.OwnershipConflict',
            afterCloseText: 'ok',
          });
          expect(asRecord(ownsOutcome.value)['preflightMessage']).toContain('holder');
        }
        const spawned = yield* workersTest.spawnedRequests();
        const holderReq = spawned.find((r) => r.label === 'holder');
        const writerReq = spawned.find((r) => r.label === 'writer-a');
        const wtReq = spawned.find((r) => r.label === 'wt-holder');
        expect(holderReq?.owns).toEqual(['src/auth/**']);
        expect(writerReq?.owns).toEqual(['src/auth/**']);
        expect(wtReq?.owns).toEqual(['src/auth/**']);
        expect(spawned.some((r) => r.label === 'intruder')).toBe(false);
        expect(seenSendOwns).toEqual([['src/auth/**']]);
      }).pipe(Effect.provide(makeTestEnv({ maxConcurrency: 2 })));

const testCpuLoopAndDepthLimit = () =>
  Effect.gen(function* () {
      const engine = yield* CodemodeEngine.Service;
      const cpuExit = yield* engine
        .startRun({
          depth: 0,
          originThreadId: 'thr_cpu_test',
          label: 'infinite-loop',
          code: 'while (true) {}',
        })
        .pipe(Effect.exit);

      expect(Exit.isFailure(cpuExit)).toBe(true);

      const depthExit = yield* engine
        .startRun({
          originThreadId: 'thr_depth_test',
          label: 'too-deep',
          depth: 2,
          code: 'return 1;',
        })
        .pipe(Effect.exit);

      expect(Exit.isFailure(depthExit)).toBe(true);
    }).pipe(Effect.provide(makeTestEnv({ maxTurnCpuMs: 50, depthLimit: 2 })));

type DstWorkerOutcome = 'ok' | 'fail' | 'rate_limit_declined' | 'rate_limit_retrying';
type DstTerminationMode = 'complete' | 'throw_after_open' | 'stop_midway' | 'timeout';

interface DstScenario {
  readonly sessionOutcomes: ReadonlyArray<DstWorkerOutcome>;
  readonly agentOutcomes: ReadonlyArray<DstWorkerOutcome>;
  readonly termination: DstTerminationMode;
  readonly explicitCloseFirst: boolean;
}

const dstScenarioArb = fc.record({
  sessionOutcomes: fc.array(
    fc.constantFrom<DstWorkerOutcome>('ok', 'fail', 'rate_limit_declined', 'rate_limit_retrying'),
    { minLength: 1, maxLength: 3 },
  ),
  agentOutcomes: fc.array(
    fc.constantFrom<DstWorkerOutcome>('ok', 'fail', 'rate_limit_declined', 'rate_limit_retrying'),
    { minLength: 0, maxLength: 3 },
  ),
  termination: fc.constantFrom<DstTerminationMode>(
    'complete',
    'throw_after_open',
    'stop_midway',
    'timeout',
  ),
  explicitCloseFirst: fc.boolean(),
});

async function runDstScenario(scenario: DstScenario): Promise<void> {
  const program = Effect.gen(function* () {
          const engine = yield* CodemodeEngine.Service;
          const workersTest = yield* WorkersTest;
          const workspaceTest = yield* WorkspaceHostTest;
          const ledgerTest = yield* LedgerTest;
          const trace = yield* LifecycleTrace;

          const schedule = [...scenario.sessionOutcomes, ...scenario.agentOutcomes];
          let callIdx = 0;

          yield* workersTest.setSpawnHandler((req, threadId) =>
            Effect.gen(function* () {
              const mode = schedule[callIdx] ?? 'ok';
              callIdx += 1;
              if (mode === 'fail') {
                return yield* new WorkerFailed({
                  threadId,
                  providerId: req.providerId,
                  model: req.model,
                  reason: 'synthetic worker crash',
                  isRateLimit: false,
                  resetAtMs: null,
                });
              }
              if (mode === 'rate_limit_declined') {
                yield* workersTest.setRetryDecision(threadId, {
                  status: 'declined',
                  isRateLimit: true,
                  resetAtMs: null,
                  reason: 'synthetic 429 declined',
                });
                return yield* new WorkerFailed({
                  threadId,
                  providerId: req.providerId,
                  model: req.model,
                  reason: 'synthetic 429 declined',
                  isRateLimit: true,
                  resetAtMs: null,
                });
              }
              if (mode === 'rate_limit_retrying') {
                yield* workersTest.setRetryDecision(threadId, {
                  status: 'retrying',
                  isRateLimit: true,
                  resetAtMs: null,
                  reason: 'synthetic 429 retrying',
                });
                return yield* new WorkerFailed({
                  threadId,
                  providerId: req.providerId,
                  model: req.model,
                  reason: 'synthetic 429 retrying',
                  isRateLimit: true,
                  resetAtMs: null,
                });
              }
              return { threadId, text: `ok:${req.label}` };
            }),
          );

          const blockedRef = yield* Ref.make(false);
          yield* workersTest.setSendHandler(() =>
            Effect.gen(function* () {
              yield* Ref.set(blockedRef, true);
              return yield* Effect.never;
            }),
          );

          const script = `
            const sessions = [];
            for (let i = 0; i < ${scenario.sessionOutcomes.length}; i++) {
              try {
                const s = await session({
                  label: 'dst-s-' + i,
                  isolation: 'worktree',
                  model: i % 2 === 0 ? 'providerA/model1' : 'providerB/model2',
                });
                sessions.push(s);
              } catch (_err) {
                // swallow open failure and continue schedule
              }
            }

            await parallel(
              Array.from({ length: ${scenario.agentOutcomes.length} }, (_, i) => () =>
                agent('dst-a-' + i, {
                  label: 'dst-a-' + i,
                  model: i % 2 === 0 ? 'providerA/model1' : 'providerB/model2',
                })
              ),
              { limit: 3 },
            );

            if (${JSON.stringify(scenario.explicitCloseFirst)} && sessions.length > 0) {
              await sessions[0].close();
            }

            if (${JSON.stringify(scenario.termination === 'throw_after_open')}) {
              throw new Error('dst-scheduled-throw');
            }

            if (${JSON.stringify(
              scenario.termination === 'stop_midway' || scenario.termination === 'timeout',
            )} && sessions.length > 0) {
              const alive = sessions.find((_, idx) => !(idx === 0 && ${JSON.stringify(scenario.explicitCloseFirst)}));
              if (alive) {
                await alive.send('block-dst');
              }
            }

            return { opened: sessions.length };
          `;

          if (scenario.termination === 'stop_midway') {
            const bg = yield* engine.startRun({
             depth: 0,
              originThreadId: 'thr_dst',
              label: 'dst-stop',
              background: true,
              code: script,
            });
            for (let i = 0; i < 40; i += 1) {
              const r = yield* ledgerTest.getRun(bg.runId);
              if (r !== null && r.status !== 'running') break;
              if (yield* Ref.get(blockedRef)) break;
              yield* Effect.yieldNow;
            }
            yield* engine.stopRun(bg.runId);
          } else if (scenario.termination === 'timeout') {
            const fib = yield* Effect.forkScoped(
              engine
                .startRun({
                  depth: 0,
                  originThreadId: 'thr_dst',
                  label: 'dst-timeout',
                  timeoutMs: 5_000,
                  code: script,
                })
                .pipe(Effect.exit),
            );
            for (let i = 0; i < 40; i += 1) {
              if (yield* Ref.get(blockedRef)) break;
              yield* Effect.yieldNow;
            }
            yield* TestClock.adjust(Duration.seconds(6));
            yield* Fiber.join(fib);
          } else {
            yield* engine
              .startRun({
                depth: 0,
                originThreadId: 'thr_dst',
                label: 'dst-run',
                code: script,
              })
              .pipe(Effect.exit);
          }

          // INVARIANT 1: Zero leaked sessions/threads
          expect((yield* workersTest.activeThreads()).size).toBe(0);
          // INVARIANT 2: Zero leaked worktrees
          expect((yield* workspaceTest.activeWorktrees()).size).toBe(0);

          // INVARIANT 3: No run left in 'running' state after termination
          const runs = yield* ledgerTest.allRuns();
          expect(runs.every((r) => r.status !== 'running')).toBe(true);

          // INVARIANT 4: Every acquired worktree was deleted, and if not explicitly closed early,
          // no thread archive occurred after the final worktree deletion!
          const events = yield* trace.events();
          const acquiredCount = events.filter((e) => e.kind === 'acquire_worktree').length;
          const deletedCount = events.filter((e) => e.kind === 'delete_worktree').length;
          expect(deletedCount).toBe(acquiredCount);

          const spawnedCount = events.filter((e) => e.kind === 'spawn_thread').length;
          const archivedCount = events.filter((e) => e.kind === 'archive_thread').length;
          expect(archivedCount).toBe(spawnedCount);
        }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(makeTestEnv(), TestClock.layer())));

  await Effect.runPromise(program);
}

const testInterruptedMutationMarkedUnknown = () =>
  Effect.gen(function* () {
    const engine = yield* CodemodeEngine.Service;
    const workspaceTest = yield* WorkspaceHostTest;
    const ledgerTest = yield* LedgerTest;

    // Part A: In-flight workspace.write interrupted by stopRun records journal status 'unknown'.
    const writeStarted = yield* Latch.make();
    yield* workspaceTest.setWriteHandler(() =>
      Effect.gen(function* () {
        yield* writeStarted.open;
        return yield* Effect.never;
      }),
    );

    const bg = yield* engine.startRun({
      depth: 0,
      runId: 'cm_unknown_write',
      originThreadId: 'thr_unknown',
      label: 'interrupted-write',
      background: true,
      code: `
        await workspace.read('README.md');
        await workspace.write('out.txt', 'hello');
        return { done: true };
      `,
    });
    expect(bg.mode).toBe('background');

    yield* writeStarted.await;
    expect(yield* engine.stopRun('cm_unknown_write')).toBe(true);

    const journalWrite = yield* ledgerTest.listJournalEntries('cm_unknown_write');
    const writeEntry = journalWrite.find((e) => e.label === 'workspace.write:out.txt');
    expect(writeEntry?.durability).toBe('mutation');
    expect(writeEntry?.status).toBe('unknown');

    // Part B: In-flight workspace.exec interrupted by timeoutMs records journal status 'unknown'.
    const execStarted = yield* Latch.make();
    yield* workspaceTest.setExecHandler(() =>
      Effect.gen(function* () {
        yield* execStarted.open;
        return yield* Effect.never;
      }),
    );

    const execFiber = yield* Effect.forkScoped(
      engine
        .startRun({
          depth: 0,
          runId: 'cm_unknown_exec',
          originThreadId: 'thr_unknown',
          label: 'timeout-exec',
          timeoutMs: 5_000,
          code: `
            await workspace.exec('npm run deploy');
            return { ok: true };
          `,
        })
        .pipe(Effect.exit),
    );

    yield* execStarted.await;
    yield* TestClock.adjust(Duration.seconds(6));
    const execRunExit = yield* Fiber.join(execFiber);
    expect(Exit.isFailure(execRunExit)).toBe(true);

    const journalExec = yield* ledgerTest.listJournalEntries('cm_unknown_exec');
    expect(journalExec[0]?.durability).toBe('mutation');
    expect(journalExec[0]?.status).toBe('unknown');
  }).pipe(Effect.provide(makeTestEnv()));

const testSavedScriptMetaAndValidateScript = () =>
  Effect.gen(function* () {
    const engine = yield* CodemodeEngine.Service;
    const workspaceTest = yield* WorkspaceHostTest;
    const ledgerTest = yield* LedgerTest;

    expect(engine.validateScript).toBeDefined();

    const reviewScript = `
export const meta = {
  name: 'code-review',
  description: 'Reviews the target file',
  phases: [{ title: 'Inspect', detail: 'Read target file' }],
};

phase('Inspect');
const text = await workspace.read(args.file);
return { lines: text.split('\\n').length, head: text.split('\\n')[0] };
`;

    yield* workspaceTest.setFile('/workspace/origin', '.bb/workflows/review.js', reviewScript);

    // Run by name -> resolves .bb/workflows/review.js, strips export const meta, defaults label to meta.name
    const outcome = yield* engine.startRun({
     depth: 0,
      originThreadId: 'thr_scripts',
      name: 'review',
      args: { file: 'README.md' },
    });

    expect(outcome.mode).toBe('inline');
    if (outcome.mode !== 'inline') return;
    expect(outcome.value).toEqual({ lines: 2, head: '# Origin Readme' });

    const runView = yield* ledgerTest.getRun(outcome.runId);
    expect(runView?.label).toBe('code-review');

    // validateScript on saved workflow by name
    const validSaved = yield* engine.validateScript!({
      originThreadId: 'thr_scripts',
      name: 'review',
    });
    expect(validSaved.valid).toBe(true);
    expect(validSaved.errors).toEqual([]);
    expect(validSaved.resolvedPath).toBe('.bb/workflows/review.js');
    expect(validSaved.meta).toEqual({
      name: 'code-review',
      description: 'Reviews the target file',
      phases: [{ title: 'Inspect', detail: 'Read target file' }],
    });

    // validateScript on invalid syntax inline code
    const invalidSyntax = yield* engine.validateScript!({
      code: 'const broken = ;',
    });
    expect(invalidSyntax.valid).toBe(false);
    expect(invalidSyntax.resolvedPath).toBeNull();
    expect(invalidSyntax.errors.length).toBeGreaterThan(0);

    // validateScript on invalid non-literal meta
    const invalidMeta = yield* engine.validateScript!({
      code: 'export const meta = { name: computeName() };\nreturn 1;',
    });
    expect(invalidMeta.valid).toBe(false);
    expect(invalidMeta.errors.some((e) => e.includes('export const meta'))).toBe(true);

    // .bb/codemode/<name>.js takes precedence over .bb/workflows/<name>.js
    yield* workspaceTest.setFile(
      '/workspace/origin',
      '.bb/codemode/review.js',
      'export const meta = { name: "codemode-override" };\nreturn { from: "codemode" };',
    );
    const overrideRes = yield* engine.startRun({
     depth: 0,
      originThreadId: 'thr_scripts',
      name: 'review',
    });
    expect(overrideRes.mode).toBe('inline');
    if (overrideRes.mode === 'inline') {
      expect(overrideRes.value).toEqual({ from: 'codemode' });
    }
  }).pipe(Effect.provide(makeTestEnv()));

const testNestedWorkflowAndDepthLimit = () =>
  Effect.gen(function* () {
    const engine = yield* CodemodeEngine.Service;
    const workspaceTest = yield* WorkspaceHostTest;
    const ledgerTest = yield* LedgerTest;

    yield* workspaceTest.setFile(
      '/workspace/origin',
      '.bb/workflows/helper.js',
      `
export const meta = { name: 'helper' };
const readme = await workspace.read('README.md');
return { doubled: args.x * 2, head: readme.split('\\n')[0] };
`,
    );

    yield* workspaceTest.setFile(
      '/workspace/origin',
      '.bb/workflows/outer.js',
      `
return await workflow('helper', { x: 99 });
`,
    );

    const outcome = yield* engine.startRun({
     depth: 0,
      originThreadId: 'thr_workflow',
      label: 'parent-workflow',
      code: `
        const fromName = await workflow('helper', { x: 2 });
        const fromInline = await workflow({ code: 'return args.v + 5;' }, { v: 7 });
        let depth2Error = null;
        try {
          await workflow('outer');
        } catch (err) {
          depth2Error = err.message;
        }
        return { fromName, fromInline, depth2Error };
      `,
    });

    expect(outcome.mode).toBe('inline');
    if (outcome.mode !== 'inline') return;

    expect(outcome.value).toMatchObject({
      fromName: { doubled: 4, head: '# Origin Readme' },
      fromInline: 12,
    });
    const record = asRecord(outcome.value);
    expect(typeof record['depth2Error']).toBe('string');
    expect(record['depth2Error']).toContain('Max workflow nesting depth (1)');

    // Child workflow's workspace.read call shared the parent run's call sequence & journal!
    const runView = yield* ledgerTest.getRun(outcome.runId);
    expect(runView?.calls.some((c) => c.label === 'workspace.read:README.md')).toBe(true);
    const journal = yield* ledgerTest.listJournalEntries(outcome.runId);
    expect(journal.some((e) => e.label === 'workspace.read:README.md' && e.status === 'succeeded')).toBe(
      true,
    );
  }).pipe(Effect.provide(makeTestEnv()));

const testPagedGetHistory = () =>
  Effect.gen(function* () {
    const engine = yield* CodemodeEngine.Service;
    expect(engine.getHistory).toBeDefined();

    const outcome = yield* engine.startRun({
     depth: 0,
      runId: 'cm_history_1',
      originThreadId: 'thr_history',
      label: 'history-run',
      code: `
        const a = await workspace.read('README.md');
        const b = await agent('inspect', { label: 'hist-agent' });
        const c = await llm('summarise', { label: 'hist-llm' });
        return { len: a.length, agent: b.text, llm: c };
      `,
    });
    expect(outcome.mode).toBe('inline');

    const page1 = yield* engine.getHistory!({ runId: 'cm_history_1', cursor: 0, limit: 2 });
    expect(page1).not.toBeNull();
    if (page1 === null) return;

    expect(page1.total).toBe(3);
    expect(page1.nextCursor).toBe(2);
    expect(page1.lines).toHaveLength(4);

    const parsed1 = page1.lines.map((line) => parseRecord(line));
    expect(parsed1[0]).toMatchObject({
      type: 'run',
      runId: 'cm_history_1',
      label: 'history-run',
      status: 'succeeded',
    });
    expect(parsed1[1]).toMatchObject({ type: 'call', seq: 1, kind: 'workspace', status: 'succeeded' });
    expect(parsed1[2]).toMatchObject({ type: 'call', seq: 2, kind: 'agent', status: 'succeeded' });
    expect(parsed1[3]).toMatchObject({
      type: 'page',
      cursor: 0,
      limit: 2,
      returned: 2,
      total: 3,
      nextCursor: 2,
    });

    const page2 = yield* engine.getHistory!({ runId: 'cm_history_1', cursor: 2, limit: 2 });
    expect(page2).not.toBeNull();
    if (page2 === null) return;

    expect(page2.total).toBe(3);
    expect(page2.nextCursor).toBeNull();
    expect(page2.lines).toHaveLength(2);

    const parsed2 = page2.lines.map((line) => parseRecord(line));
    expect(parsed2[0]).toMatchObject({ type: 'call', seq: 3, kind: 'llm', status: 'succeeded' });
    expect(parsed2[1]).toMatchObject({
      type: 'page',
      cursor: 2,
      limit: 2,
      returned: 1,
      total: 3,
      nextCursor: null,
    });

    const missing = yield* engine.getHistory!({ runId: 'cm_does_not_exist' });
    expect(missing).toBeNull();
  }).pipe(Effect.provide(makeTestEnv()));

const testPhaseAttributionAndParallelFailFast = () =>
  Effect.gen(function* () {
    const engine = yield* CodemodeEngine.Service;
    const ledgerTest = yield* LedgerTest;
    const workspaceTest = yield* WorkspaceHostTest;
    yield* workspaceTest.setFile('/workspace/origin', 'a.txt', 'A');
    yield* workspaceTest.setFile('/workspace/origin', 'b.txt', 'B');

    const outcome = yield* engine.startRun({
     depth: 0,
      originThreadId: 'thr_origin',
      label: 'phase-and-failfast',
      code: `
        phase('discover');
        await workspace.read('a.txt');
        phase('fan-out');
        const reads = await parallel([
          () => workspace.read('a.txt'),
          () => workspace.read('b.txt'),
        ], { concurrency: 2 });

        const events = [];
        try {
          await parallel([
            async () => { throw new Error('first-boom'); },
            async () => { await workspace.read('a.txt'); events.push('second'); },
            async () => { events.push('queued'); },
          ], { concurrency: 2, settle: false });
        } catch (err) {
          events.push('caught');
        }
        return { reads, events };
      `,
    });

    expect(outcome.mode).toBe('inline');
    if (outcome.mode !== 'inline') return;
    const val = asRecord(outcome.value);
    expect(val['reads']).toEqual(['A', 'B']);
    expect(val['events']).not.toContain('queued');

    const runView = yield* ledgerTest.getRun(outcome.runId);
    expect(runView?.resultJson).toBe(JSON.stringify(outcome.value));
    const fanOutCalls = runView?.calls.filter((c) => c.seq === 2 || c.seq === 3) ?? [];
    expect(fanOutCalls.map((c) => c.phase)).toEqual(['fan-out', 'fan-out']);
  }).pipe(Effect.provide(makeTestEnv()));

const testVmErrorFormattingAndFailedRunId = () =>
  Effect.gen(function* () {
    const engine = yield* CodemodeEngine.Service;
    const workspaceTest = yield* WorkspaceHostTest;
    yield* workspaceTest.setFile('/workspace/origin', 'ok.txt', 'ok');

    const errOutcome = yield* engine.startRun({
     depth: 0,
      originThreadId: 'thr_origin',
      label: 'vm-err-format',
      code: `
        try {
          await workspace.read('missing.txt');
          return { unexpected: true };
        } catch (e) {
          return {
            name: e.name,
            code: e.code,
            tag: e._tag,
            str: String(e),
          };
        }
      `,
    });
    expect(errOutcome.mode).toBe('inline');
    if (errOutcome.mode !== 'inline') return;
    const info = asRecord(errOutcome.value);
    expect(info['name']).toBe('Codemode.HostExecFailed');
    expect(info['code']).toBe('HostExecFailed');
    expect(info['tag']).toBe('Codemode.HostExecFailed');
    expect(String(info['str']).startsWith('Codemode.HostExecFailed: Codemode.HostExecFailed:')).toBe(false);

    const failedErr = yield* Effect.flip(
      engine.startRun({
       depth: 0,
        originThreadId: 'thr_origin',
        label: 'fail-with-runid',
        code: `throw new Error('explicit-boom');`,
      }),
    );
    expect(failedErr._tag).toBe('Codemode.ScriptExecutionError');
    expect(failedErr.runId).toMatch(/^cm_/);
    expect(failedErr.reason).toContain('explicit-boom');
  }).pipe(Effect.provide(makeTestEnv()));

const testBackgroundResultPersistedAndNotified = () =>
  Effect.gen(function* () {
    const engine = yield* CodemodeEngine.Service;
    const ledgerTest = yield* LedgerTest;
    const workersTest = yield* WorkersTest;

    const outcome = yield* engine.startRun({
     depth: 0,
      originThreadId: 'thr_bg_res',
      label: 'bg-result',
      background: true,
      code: `return { answer: 42, ok: true };`,
    });
    expect(outcome.mode).toBe('background');
    yield* TestClock.adjust('50 millis');

    const runView = yield* ledgerTest.getRun(outcome.runId);
    expect(runView?.status).toBe('succeeded');
    expect(runView?.resultJson).toBe('{"answer":42,"ok":true}');

    const notices = yield* workersTest.notifications();
    const notice = notices.find((n) => n.threadId === 'thr_bg_res');
    expect(notice?.message).toContain('{"answer":42,"ok":true}');
  }).pipe(Effect.provide(makeTestEnv()));

const testStreamedThreadIdWhileRunningAndOnFailure = () =>
  Effect.gen(function* () {
    const engine = yield* CodemodeEngine.Service;
    const workersTest = yield* WorkersTest;
    const ledgerTest = yield* LedgerTest;

    const releaseLatch = yield* Latch.make();
    yield* workersTest.setSpawnHandler((req, threadId) =>
      Effect.gen(function* () {
        yield* releaseLatch.await;
        return yield* new WorkerFailed({
          threadId,
          providerId: req.providerId,
          model: req.model,
          reason: 'Timed out after 420000 ms.',
          isRateLimit: false,
          resetAtMs: null,
        });
      }),
    );

    const outcome = yield* engine.startRun({
     depth: 0,
      originThreadId: 'thr_origin_stream_tid',
      label: 'live-thread-id',
      background: true,
      code: `
        try {
          await agent({ label: 'validate-claims', prompt: 'check claims', timeoutMs: 420000 });
          return { ok: true };
        } catch (err) {
          return { ok: false, err: String(err) };
        }
      `,
    });

    yield* Effect.gen(function* () {
      yield* workersTest.awaitFirstSpawn();
      const midRun = yield* ledgerTest.getRun(outcome.runId);
      expect(midRun?.calls[0]).toMatchObject({
        label: 'validate-claims',
        status: 'running',
        threadId: 'thr_worker_1',
      });
    }).pipe(Effect.ensuring(releaseLatch.open));
    for (let i = 0; i < 60; i += 1) {
      const cur = yield* ledgerTest.getRun(outcome.runId);
      if (cur?.status === 'succeeded') break;
      yield* Effect.yieldNow;
    }

    const doneRun = yield* ledgerTest.getRun(outcome.runId);
    expect(doneRun?.status).toBe('succeeded');
    expect(doneRun?.calls[0]).toMatchObject({
      label: 'validate-claims',
      status: 'failed',
      threadId: 'thr_worker_1',
    });
    const entries = yield* ledgerTest.listJournalEntries(outcome.runId);
    expect(entries[0]).toMatchObject({
      label: 'validate-claims',
      status: 'failed',
      threadId: 'thr_worker_1',
    });
  }).pipe(Effect.provide(makeTestEnv()));

const testDescriptiveLabelsAndJournalInputs = () =>
  Effect.gen(function* () {
    const engine = yield* CodemodeEngine.Service;
    const ledgerTest = yield* LedgerTest;

    const outcome = yield* engine.startRun({
     depth: 0,
      originThreadId: 'thr_origin_inspect',
      label: 'inspectable-calls',
      code: `
        const ex = await workspace.exec('gh pr view 19 --repo acme/ci', { cwd: 'ci' });
        const gr = await workspace.grep('gitleaks', '*.yml');
        const ls = await workspace.list('src/audit');
        const big = 'x'.repeat(12000);
        const s = await llm({ label: 'summarise-ci', prompt: 'Summarise CI', input: big });
        return { exitCode: ex.exitCode, grepCount: gr.matches.length, listCount: ls.length, s };
      `,
    });

    expect(outcome.mode).toBe('inline');
    const run = yield* ledgerTest.getRun(outcome.runId);
    expect(run?.calls.map((c) => c.label)).toEqual([
      'workspace.exec: gh pr view 19 --repo acme/ci',
      'workspace.grep: gitleaks (*.yml)',
      'workspace.list: src/audit',
      'summarise-ci',
    ]);

    const entries = yield* ledgerTest.listJournalEntries(outcome.runId);
    expect(entries).toHaveLength(4);
    expect(JSON.parse(entries[0]!.inputJson!)).toMatchObject({
      op: 'exec',
      cmd: 'gh pr view 19 --repo acme/ci',
      opts: { cwd: 'ci' },
    });
    expect(JSON.parse(entries[0]!.resultJson!)).toMatchObject({ exitCode: 0 });
    expect(JSON.parse(entries[1]!.inputJson!)).toMatchObject({
      op: 'grep',
      pattern: 'gitleaks',
      glob: '*.yml',
    });
    expect(JSON.parse(entries[2]!.inputJson!)).toMatchObject({
      op: 'list',
      query: 'src/audit',
    });
    const llmInput = parseRecord(entries[3]?.inputJson);
    expect(llmInput['_truncated']).toBe(true);
    expect(typeof llmInput['preview']).toBe('string');
  }).pipe(Effect.provide(makeTestEnv()));

const testAcknowledgeCancelsStaleQueuedNotification = () =>
  Effect.gen(function* () {
    const engine = yield* CodemodeEngine.Service;
    const workersTest = yield* WorkersTest;
    const ledgerTest = yield* LedgerTest;

    yield* workersTest.setQueueNextNotifications(true);
    const gate = yield* Latch.make();
    yield* workersTest.setSpawnHandler((req, threadId) =>
      Effect.gen(function* () {
        yield* gate.await;
        return { threadId, text: `done:${req.label}` };
      }),
    );

    const outcome = yield* engine.startRun({
     depth: 0,
      originThreadId: 'thr_origin_ack',
      label: 'bg-extract',
      background: true,
      code: 'const r = await agent({ label: "extract", prompt: "go" }); return { text: r.text };',
    });

    // Polling status while still running must NOT suppress the later completion notification.
    yield* engine.acknowledgeRun!({ runId: outcome.runId, readerThreadId: 'thr_origin_ack' });
    yield* gate.open;

    for (let i = 0; i < 60; i += 1) {
      const cur = yield* ledgerTest.getRun(outcome.runId);
      if (cur?.status === 'succeeded') break;
      yield* Effect.yieldNow;
    }

    expect(yield* workersTest.notifications()).toHaveLength(1);
    expect(yield* workersTest.cancelledNotifications()).toEqual([]);

    // Another thread inspecting the run must NOT cancel the origin thread's queued notice.
    yield* engine.acknowledgeRun!({ runId: outcome.runId, readerThreadId: 'thr_other' });
    expect(yield* workersTest.cancelledNotifications()).toEqual([]);

    // Origin thread reading the finished run cancels the stale queued notification once.
    yield* engine.acknowledgeRun!({ runId: outcome.runId, readerThreadId: 'thr_origin_ack' });
    yield* engine.acknowledgeRun!({ runId: outcome.runId, readerThreadId: 'thr_origin_ack' });
    expect(yield* workersTest.cancelledNotifications()).toEqual([
      { threadId: 'thr_origin_ack', queuedMessageId: 'qm_1' },
    ]);
  }).pipe(Effect.provide(makeTestEnv()));

describe('CodemodeEngine + QuickJS Sandbox', () => {
  it.effect(
    '1. composes workspace.read, mcp.call, parallel([agent, agent]), llm() synthesis, and worktree session.exec/diff',
    testFullComposition,
  );

  it.effect(
    '2. inline fast completion vs TestClock.adjust auto-backgrounding + single quiet notifyOrigin delivery',
    testInlineVsBackground,
  );

  it.effect(
    '3a. stopRun interrupts fiber and archives ALL spawned sessions strictly BEFORE deleting ANY worktree',
    testStopRunTeardownOrder,
  );

  it.effect(
    '3b. script error and timeout archive ALL sessions strictly BEFORE deleting worktrees',
    testErrorAndTimeoutTeardownOrder,
  );

  it.effect(
    '4. circuit breaker isolates (providerA, model1) from (providerB, model2), and provider-retry retrying prevents premature trip',
    testCircuitBreakerIsolation,
  );

  it.effect(
    '5. rejects permission escalation with PermissionEscalation and clamps ACP auto -> full with clampedFull=true',
    testPermissionEscalationAndClamp,
  );

  it.effect(
    '6. 8 KiB return cap spills oversized payloads to thread storage and returns bounded preview + hint',
    testReturnCapSpill,
  );

  it.effect(
    '7. reconcileOnBoot marks crashed runs interrupted, stops orphaned threads, and marks in-flight mutations unknown',
    testReconcileOnBoot,
  );

  it.effect(
    'enforces owns preflight lock, forwards owns prompt scope, concurrency semaphore, and pipeline/llm.map',
    testOwnsConcurrencyAndPipeline,
  );

  it.effect(
    'interrupts runaway synchronous CPU loops cleanly inside QuickJS and enforces depthLimit',
    testCpuLoopAndDepthLimit,
  );

  it('8. seeded fast-check DST over randomized failure/cancel/rate-limit schedules leaks zero sessions or worktrees', async () => {
    await fc.assert(fc.asyncProperty(dstScenarioArb, runDstScenario), {
      seed: 20261216,
      numRuns: 24,
    });
  });

  it.effect(
    '9. interrupted in-flight mutation records unknown status on stop and timeout',
    testInterruptedMutationMarkedUnknown,
  );

  it.effect(
    '12. resolves saved scripts by name, strips export const meta, and validates valid and invalid scripts',
    testSavedScriptMetaAndValidateScript,
  );

  it.effect(
    '13. nested workflow() executes child script in same run scope and rejects depth-2 nesting',
    testNestedWorkflowAndDepthLimit,
  );

  it.effect(
    '14. paged getHistory returns JSONL run, call, and page cursor records',
    testPagedGetHistory,
  );

  it.effect(
    '15. attributes phase synchronously to immediate parallel calls and stops parallel({ settle: false }) dequeuing on failure',
    testPhaseAttributionAndParallelFailFast,
  );

  it.effect(
    '16. formats VM errors without doubled prefixes, exposes err.code, and attaches runId to ScriptExecutionError',
    testVmErrorFormattingAndFailedRunId,
  );

  it.effect(
    '17. persists inline resultJson on background runs and includes it in the origin completion notification',
    testBackgroundResultPersistedAndNotified,
  );

  it.effect(
    '18. persists child threadId immediately on spawn while running and retains it on worker failure/timeout',
    testStreamedThreadIdWhileRunningAndOnFailure,
  );

  it.effect(
    '19. records descriptive workspace/mcp labels and bounded inputJson alongside resultJson in journal',
    testDescriptiveLabelsAndJournalInputs,
  );

  it.effect(
    '20. cancels stale queued background notification once origin thread reads finished run status',
    testAcknowledgeCancelsStaleQueuedNotification,
  );
});

// ---------------------------------------------------------------------------
// Hardening regressions
// ---------------------------------------------------------------------------

interface Probe {
  readonly engine: CodemodeEngine.Interface;
  readonly workers: WorkersTestInterface;
  readonly workspace: WorkspaceHostTestInterface;
  readonly synth: SynthTestInterface;
  readonly ledger: LedgerTestInterface;
  readonly gates: GatesInterface;
}

const probe = Effect.gen(function* () {
  const result: Probe = {
    engine: yield* CodemodeEngine.Service,
    workers: yield* WorkersTest,
    workspace: yield* WorkspaceHostTest,
    synth: yield* SynthTest,
    ledger: yield* LedgerTest,
    gates: yield* Gates,
  };
  return result;
});

/** Polls the ledger in real time until the run leaves `running`. */
const awaitTerminal = (ledger: LedgerInterface, runId: string) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const run = yield* ledger.getRun(runId);
      if (run !== null && run.status !== 'running') return run;
      yield* Effect.sleep('5 millis');
    }
    return yield* Effect.die(new Error(`Run ${runId} never finished`));
  });

const sorted = (list: ReadonlyArray<string>): string[] => [...list].sort();

/** Every spawned thread archived once, every acquired worktree deleted once, no leaked worktree rows. */
const conservation = (p: Probe) =>
  Effect.gen(function* () {
    return {
      spawned: sorted(yield* p.workers.spawnedThreads()),
      archived: sorted(yield* p.workers.archivedThreads()),
      activeThreads: [...(yield* p.workers.activeThreads())],
      acquired: sorted(yield* p.workspace.acquiredWorktrees()),
      deleted: sorted(yield* p.workspace.deletedWorktrees()),
      worktreeRows: (yield* p.ledger.listAllWorktrees()).length,
    };
  });

interface BlockingPort {
  readonly name: string;
  readonly code: string;
  readonly arm: (p: Probe) => Effect.Effect<void>;
  /** Threads spawned and worktrees acquired before the port blocks. */
  readonly holds: { readonly threads: number; readonly worktrees: number };
}

const BLOCKING_PORTS: ReadonlyArray<BlockingPort> = [
  {
    name: 'spawnThread/waitForTurn',
    code: `await session({ prompt: 'work', label: 'blocked-agent', isolation: 'worktree' }); return 1;`,
    arm: (p) => p.workers.setSpawnHandler(() => p.gates.block('spawnThread/waitForTurn')),
    holds: { threads: 1, worktrees: 1 },
  },
  {
    name: 'sendAndWait',
    code: `const s = await session({ label: 'blocked-session', isolation: 'worktree' }); await s.send('go'); return 1;`,
    arm: (p) => p.workers.setSendHandler(() => p.gates.block('sendAndWait')),
    holds: { threads: 1, worktrees: 1 },
  },
  {
    name: 'synth.complete',
    code: `await agent('warm-up', { label: 'warm' }); await llm('summarise'); return 1;`,
    arm: (p) => p.synth.setHandler(() => p.gates.block('synth.complete')),
    holds: { threads: 1, worktrees: 0 },
  },
  {
    name: 'workspace.exec',
    code: `await workspace.exec('sleep 3600'); return 1;`,
    arm: (p) => p.workspace.setExecHandler(() => p.gates.block('workspace.exec')),
    holds: { threads: 0, worktrees: 0 },
  },
  {
    name: 'acquireWorktree',
    code: `await session({ prompt: 'work', label: 'blocked-worktree', isolation: 'worktree' }); return 1;`,
    arm: (p) => p.workspace.setReadyGate(p.gates.block('acquireWorktree')),
    holds: { threads: 0, worktrees: 1 },
  },
];

type Trigger = 'stopRun' | 'timeoutMs' | 'dispose';

const EXPECTED_STATUS: Record<Trigger, RunView['status']> = {
  stopRun: 'stopped',
  timeoutMs: 'failed',
  dispose: 'interrupted',
};

type TestRuntime = ManagedRuntime.ManagedRuntime<Layer.Success<ReturnType<typeof makeTestEnv>>, never>;

const fireTrigger = async (
  runtime: TestRuntime,
  p: Probe,
  args: { readonly trigger: Trigger; readonly runId: string },
): Promise<void> => {
  if (args.trigger === 'stopRun') expect(await runtime.runPromise(p.engine.stopRun(args.runId))).toBe(true);
  if (args.trigger === 'dispose') await runtime.dispose();
};

const runInterruptCase = async (port: BlockingPort, trigger: Trigger): Promise<void> => {
  const runtime = ManagedRuntime.make(makeTestEnv());
  const p = await runtime.runPromise(probe);
  await runtime.runPromise(port.arm(p));
  const started = await runtime.runPromise(
    p.engine.startRun({
      depth: 0,
      originThreadId: 'thr_matrix',
      label: `${port.name}/${trigger}`,
      background: true,
      code: port.code,
      ...(trigger === 'timeoutMs' ? { timeoutMs: 150 } : {}),
    }),
  );
  await runtime.runPromise(p.gates.entered(port.name));
  const blockedAt = Date.now();
  await fireTrigger(runtime, p, { trigger, runId: started.runId });
  const run = await Effect.runPromise(awaitTerminal(p.ledger, started.runId));
  const settledMs = Date.now() - blockedAt;
  const ledgerState = await Effect.runPromise(conservation(p));
  if (trigger !== 'dispose') await runtime.dispose();

  expect(run.status).toBe(EXPECTED_STATUS[trigger]);
  if (trigger === 'timeoutMs') expect(run.error).toContain('timed out');
  expect(settledMs).toBeLessThan(1_000);
  expect(ledgerState.spawned).toHaveLength(port.holds.threads);
  expect(ledgerState.acquired).toHaveLength(port.holds.worktrees);
  expect(ledgerState.archived).toEqual(ledgerState.spawned);
  expect(ledgerState.activeThreads).toEqual([]);
  expect(ledgerState.deleted).toEqual(ledgerState.acquired);
  expect(ledgerState.worktreeRows).toBe(0);
};

const cleanExec = (stdout: string): ExecResult => ({ exitCode: 0, stdout, stderr: '', timedOut: false, truncated: false });

const crashedRunWithMutation = (runId: string): RunView => ({
  id: runId,
  originThreadId: 'thr_origin',
  projectId: 'proj_1',
  environmentId: 'env_origin',
  label: 'crashed',
  status: 'running',
  phase: null,
  backgrounded: true,
  startedAt: 1_000,
  updatedAt: 1_000,
  finishedAt: null,
  returnBytes: null,
  spilledPath: null,
  error: null,
  logs: [],
  calls: [
    {
      id: `${runId}_call_1`,
      seq: 1,
      kind: 'workspace',
      durability: 'mutation',
      label: 'workspace.write:a.txt',
      phase: null,
      status: 'succeeded',
      providerId: null,
      model: null,
      reasoningLevel: null,
      threadId: null,
      worktreeBranch: null,
      clampedFull: false,
      breakerTripped: false,
      startedAt: 1_000,
      finishedAt: 1_100,
      error: null,
    },
  ],
});

const testCorruptedMutationDemotedToUnknownOnReconcile = () =>
  Effect.gen(function* () {
    const p = yield* probe;
    yield* p.ledger.createRun(crashedRunWithMutation('cm_corrupt'));
    yield* p.ledger.recordJournalEntry({
      runId: 'cm_corrupt',
      seq: 1,
      kind: 'workspace',
      durability: 'mutation',
      label: 'workspace.write:a.txt',
      argsHash: 'hash-a',
      status: 'succeeded',
      inputJson: null,
      resultJson: null,
      error: null,
      threadId: null,
      createdAt: 1_000,
      updatedAt: 1_100,
    });

    expect(yield* p.engine.reconcileOnBoot()).toBe(1);
    const journal = yield* p.ledger.listJournalEntries('cm_corrupt');
    expect(journal.map((e) => e.status)).toEqual(['unknown']);
    const run = yield* p.ledger.getRun('cm_corrupt');
    expect(run?.status).toBe('interrupted');
    expect(run?.calls[0]?.status).toBe('unknown');
  }).pipe(Effect.provide(makeTestEnv()));

const testReconcileSkipsActiveRuns = () =>
  Effect.gen(function* () {
    const p = yield* probe;
    yield* p.workers.setSpawnHandler(() => p.gates.block('active-agent'));
    const started = yield* p.engine.startRun({
      depth: 0,
      originThreadId: 'thr_active',
      background: true,
      code: `await session({ prompt: 'hold', label: 'holder', isolation: 'worktree' }); return 1;`,
    });
    yield* p.gates.entered('active-agent');
    expect(yield* p.ledger.listWorktreesForRun(started.runId)).toHaveLength(1);

    expect(yield* p.engine.reconcileOnBoot()).toBe(0);
    expect((yield* p.ledger.getRun(started.runId))?.status).toBe('running');
    expect(yield* p.workers.archivedThreads()).toEqual([]);

    expect(yield* p.engine.stopRun(started.runId)).toBe(true);
    const finished = yield* awaitTerminal(p.ledger, started.runId);
    expect(finished.status).toBe('stopped');
    expect(yield* p.ledger.listWorktreesForRun(started.runId)).toEqual([]);
  }).pipe(Effect.provide(makeTestEnv()));

const baseRun = (runId: string): RunView => ({ ...crashedRunWithMutation(runId), calls: [] });

const failingResultSql = (db: DatabaseSync, failing: { on: boolean }): LedgerSql => ({
  exec: (text) => db.exec(text),
  prepare: (text) => {
    const statement = db.prepare(text);
    const failsHere = text.includes('INSERT INTO cm_run_result');
    return {
      run: (...params) => {
        if (failsHere && failing.on) throw new Error('disk full');
        return statement.run(...params);
      },
      get: (...params) => statement.get(...params),
      all: (...params) => statement.all(...params),
    };
  },
});

const testFinishRunIsAtomic = () =>
  Effect.sync(() => {
    const failing = { on: false };
    const ledger = createSqliteLedger(failingResultSql(new DatabaseSync(':memory:'), failing), () => undefined, {
      logThrottleMs: 0,
    });
    Effect.runSync(ledger.createRun(baseRun('cm_atomic')));
    const finish = { status: 'succeeded', finishedAt: 2_000, updatedAt: 2_000, error: null, returnBytes: 4 } as const;

    failing.on = true;
    expect(Exit.isFailure(Effect.runSyncExit(ledger.finishRun('cm_atomic', finish, '"ok"')))).toBe(true);
    const rolledBack = Effect.runSync(ledger.getRun('cm_atomic'));
    expect(rolledBack?.status).toBe('running');
    expect(rolledBack?.finishedAt).toBeNull();
    expect(rolledBack?.resultJson ?? null).toBeNull();

    failing.on = false;
    Effect.runSync(ledger.finishRun('cm_atomic', finish, '"ok"'));
    const committed = Effect.runSync(ledger.getRun('cm_atomic'));
    expect(committed?.status).toBe('succeeded');
    expect(committed?.resultJson).toBe('"ok"');
  });

const testInvalidWorkerOptionsThrow = () =>
  Effect.gen(function* () {
    const p = yield* probe;
    const cases = [
      { code: `await agent('x', { isolation: 'sandbox' });`, reason: 'agent(): isolation must be "shared" or "worktree"' },
      { code: `await agent('x', { isolation: 'worktree' });`, reason: 'session({ isolation: "worktree" })' },
      { code: `await agent('x', { owns: 'src/**' });`, reason: 'agent(): owns must be an array of non-empty workspace-relative glob strings' },
      { code: `await agent('x', { owns: ['/etc/passwd'] });`, reason: 'agent(): owns must be an array of non-empty workspace-relative glob strings' },
      { code: `await session({ isolation: 42 });`, reason: 'session(): isolation must be "shared" or "worktree"' },
      { code: `await session({ owns: [''] });`, reason: 'session(): owns must be an array of non-empty workspace-relative glob strings' },
      { code: `await session({ owns: ['src/../secret.ts'] });`, reason: 'session(): owns must be an array of non-empty workspace-relative glob strings' },
    ];
    for (const { code, reason } of cases) {
      const failure = yield* Effect.flip(p.engine.startRun({ depth: 0, originThreadId: 'thr_opts', code }));
      expect(failure.reason).toContain(reason);
    }
    expect(yield* p.workers.spawnedRequests()).toEqual([]);
    expect(yield* p.workspace.acquiredWorktrees()).toEqual([]);
  }).pipe(Effect.provide(makeTestEnv()));

/** Counts in-flight calls through a handler that holds each call briefly. */
const makeInFlightMeter = () => {
  let inFlight = 0;
  let max = 0;
  const track = <A>(value: A) =>
    Effect.gen(function* () {
      inFlight += 1;
      max = Math.max(max, inFlight);
      yield* Effect.sleep('10 millis');
      inFlight -= 1;
      return value;
    });
  return { track, max: () => max };
};

const testLlmAndExecConcurrencyCaps = () =>
  Effect.gen(function* () {
    const p = yield* probe;
    const llmMeter = makeInFlightMeter();
    const execMeter = makeInFlightMeter();
    yield* p.synth.setHandler((req) => llmMeter.track(`synth:${req.prompt}`));
    yield* p.workspace.setExecHandler((_target, cmd) =>
      execMeter.track({ exitCode: 0, stdout: cmd, stderr: '', timedOut: false, truncated: false }),
    );
    const outcome = yield* p.engine.startRun({
      depth: 0,
      originThreadId: 'thr_caps',
      code: `
        const summaries = await Promise.all(Array.from({ length: 20 }, (_, i) => llm('p' + i)));
        const runs = await Promise.all(Array.from({ length: 12 }, (_, i) => workspace.exec('echo ' + i)));
        return { summaries: summaries.length, runs: runs.length };
      `,
    });
    expect(outcome.mode === 'inline' ? outcome.value : null).toEqual({ summaries: 20, runs: 12 });
    expect(llmMeter.max()).toBe(8);
    expect(execMeter.max()).toBe(4);
  }).pipe(Effect.provide(makeTestEnv()));

const testLogCapDoesNotTouchUpdatedAt = () =>
  Effect.gen(function* () {
    const p = yield* probe;
    const outcome = yield* p.engine.startRun({
      depth: 0,
      originThreadId: 'thr_logs',
      code: `
        log('x'.repeat(10000));
        log('é'.repeat(3000));
        for (let i = 0; i < 40; i += 1) log('line ' + i);
        return 1;
      `,
    });
    const run = yield* p.ledger.getRun(outcome.runId);
    const [long, multibyte] = run?.logs ?? [];
    expect(long?.endsWith(' [truncated]')).toBe(true);
    expect(Buffer.byteLength(long ?? '', 'utf8')).toBeLessThanOrEqual(4096 + ' [truncated]'.length);
    expect(multibyte?.endsWith(' [truncated]')).toBe(true);
    expect(Buffer.byteLength(multibyte ?? '', 'utf8')).toBeLessThanOrEqual(4096 + ' [truncated]'.length);
    expect(run?.logs).toHaveLength(42);
    expect(yield* p.ledger.updateRunCount()).toBe(0);

    yield* p.ledger.createRun(baseRun('cm_log_clock'));
    yield* p.ledger.appendLog('cm_log_clock', 'quiet line');
    const quiet = yield* p.ledger.getRun('cm_log_clock');
    expect(quiet?.updatedAt).toBe(1_000);
    expect(quiet?.logs).toEqual(['quiet line']);
  }).pipe(Effect.provide(makeTestEnv()));

const testConcurrentSessionCloseSharesTeardown = () =>
  Effect.gen(function* () {
    const p = yield* probe;
    yield* p.workers.setArchiveDelay(Effect.sleep('30 millis'));
    yield* p.workspace.setExecHandler(() =>
      Effect.map(p.workers.archivedThreads(), (archived) => cleanExec(archived.join(','))),
    );
    const outcome = yield* p.engine.startRun({
      depth: 0,
      originThreadId: 'thr_close',
      code: `
        const s = await session({ label: 'shared-close', isolation: 'worktree' });
        const first = s.close();
        await s.close();
        const seenByLateCaller = (await workspace.exec('archived?')).stdout;
        await Promise.all([first, s.close()]);
        let sendError = null;
        try { await s.send('after close'); } catch (err) { sendError = err.message; }
        return { threadId: s.threadId, seenByLateCaller, sendError };
      `,
    });
    const value = asRecord(outcome.mode === 'inline' ? outcome.value : null);
    expect(value['seenByLateCaller']).toBe(value['threadId']);
    expect(value['sendError']).toContain('already closed');
    expect(yield* p.workers.archivedThreads()).toEqual([value['threadId']]);
    expect(yield* p.workspace.deletedWorktrees()).toHaveLength(1);
    expect(yield* p.workspace.acquiredWorktrees()).toHaveLength(1);
  }).pipe(Effect.provide(makeTestEnv()));

const testParallelDisjointOwnsSucceedsWithSiblingAndCacheWrites = () =>
  Effect.gen(function* () {
    const p = yield* probe;
    const origin = '/workspace/origin';
    yield* p.workspace.setDiff(origin, { files: [], patch: '' });
    yield* p.workers.setSpawnHandler((req, threadId) =>
      Effect.gen(function* () {
        yield* Effect.sleep('15 millis');
        yield* p.workspace.setDiff(origin, {
          files: [
            { path: 'src/a/one.ts', status: 'M' },
            { path: 'src/b/two.ts', status: 'M' },
            { path: '.stryker-tmp-1/run.json', status: '??' },
          ],
          patch: 'concurrent sibling and cache writes',
        });
        return { threadId, text: `done:${req.label}` };
      }),
    );

    const outcome = yield* p.engine.startRun({
      depth: 0,
      originThreadId: 'thr_parallel_owns',
      code: `
        const res = await parallel([
          () => agent('edit a', { label: 'worker-a', owns: ['src/a/**'] }),
          () => agent('edit b', { label: 'worker-b', owns: ['src/b/**'] }),
        ], { concurrency: 2, settle: false });
        return res.map((r) => r.text);
      `,
    });
    expect(outcome.mode).toBe('inline');
    if (outcome.mode === 'inline') {
      expect(outcome.value).toEqual(['done:worker-a', 'done:worker-b']);
    }
  }).pipe(Effect.provide(makeTestEnv({ maxConcurrency: 2 })));

const INTERRUPT_CASES = BLOCKING_PORTS.flatMap((port) =>
  (['stopRun', 'timeoutMs', 'dispose'] as const).map((trigger) => ({ port, trigger })),
);

describe('P0-A interruptibility matrix', () => {
  it.each(INTERRUPT_CASES)('$port.name x $trigger interrupts at once and releases every resource', ({ port, trigger }) =>
    runInterruptCase(port, trigger),
  );
});

const testBackgroundDisposeNotifiesOrigin = async (): Promise<void> => {
  const runtime = ManagedRuntime.make(makeTestEnv());
  const p = await runtime.runPromise(probe);
  const port = BLOCKING_PORTS[0];
  if (port === undefined) throw new Error('expected at least one blocking port');
  await runtime.runPromise(port.arm(p));
  const started = await runtime.runPromise(
    p.engine.startRun({
      depth: 0,
      originThreadId: 'thr_reload_bg',
      label: 'reload-bg',
      background: true,
      code: port.code,
    }),
  );
  await runtime.runPromise(p.gates.entered(port.name));
  await runtime.dispose();
  const run = await Effect.runPromise(awaitTerminal(p.ledger, started.runId));
  const notices = await Effect.runPromise(p.workers.notifications());

  expect(run.status).toBe('interrupted');
  expect(notices).toHaveLength(1);
  expect(notices[0]?.threadId).toBe('thr_reload_bg');
  expect(notices[0]?.message).toContain(started.runId);
  expect(notices[0]?.message).toContain('action="history"');
};

const testReconcileNotifiesBackgroundRuns = () =>
  Effect.gen(function* () {
    const p = yield* probe;
    const bgClean: RunView = {
      id: 'cm_bg_clean',
      originThreadId: 'thr_bg_clean',
      projectId: 'proj_1',
      environmentId: 'env_origin',
      label: 'bg-clean',
      status: 'running',
      phase: null,
      backgrounded: true,
      startedAt: 1_000,
      updatedAt: 1_000,
      finishedAt: null,
      returnBytes: null,
      spilledPath: null,
      error: null,
      logs: [],
      calls: [
        {
          id: 'cm_bg_clean_c1',
          seq: 1,
          kind: 'agent',
          durability: 'agent',
          label: 'worker',
          phase: null,
          status: 'running',
          providerId: 'codex',
          model: 'gpt-5.5',
          reasoningLevel: 'high',
          threadId: 'thr_w1',
          worktreeBranch: null,
          clampedFull: false,
          breakerTripped: false,
          startedAt: 1_100,
          finishedAt: null,
          error: null,
        },
      ],
    };
    const fgRun: RunView = { ...bgClean, id: 'cm_fg_quiet', originThreadId: 'thr_fg_quiet', backgrounded: false, calls: [] };
    const mutBase = crashedRunWithMutation('cm_bg_mut');
    const bgMut: RunView = {
      ...mutBase,
      calls: mutBase.calls.map((c) => ({ ...c, status: 'running', finishedAt: null })),
    };
    yield* p.ledger.createRun(bgClean);
    yield* p.ledger.createRun(fgRun);
    yield* p.ledger.createRun(bgMut);

    expect(yield* p.engine.reconcileOnBoot()).toBe(3);

    const notices = yield* p.workers.notifications();
    expect(notices.map((n) => n.threadId)).toEqual(['thr_bg_clean', 'thr_origin']);
    expect(notices[0]?.message).toContain('action="history"');
    expect(notices[1]?.message).toContain('unknown');
  }).pipe(Effect.provide(makeTestEnv()));

const testExecClampingAndLlmTimeoutAndSynthThreadTracking = () =>
  Effect.gen(function* () {
    const p = yield* probe;
    yield* p.synth.setHandler((req) =>
      Effect.gen(function* () {
        if (req.onThreadSpawned !== undefined) {
          yield* req.onThreadSpawned(`thr_synth_${req.label}`);
        }
        return `ok:${req.label}`;
      }),
    );

    const outcome = yield* p.engine.startRun({
      depth: 0,
      originThreadId: 'thr_limits',
      code: `
        await workspace.exec('echo big', { maxOutputBytes: 512000, timeoutMs: 999999 });
        await workspace.exec('echo small', { maxOutputBytes: 64, timeoutMs: 5 });
        const one = await llm({ label: 'judge', prompt: 'score', timeoutMs: 1200000 });
        const mapped = await llm.map(['a', 'b'], (x) => ({ label: 'item-' + x, prompt: x }), { timeoutMs: 900000 });
        return { one, mapped };
      `,
    });
    expect(outcome.mode).toBe('inline');
    if (outcome.mode === 'inline') {
      expect(outcome.value).toEqual({ one: 'ok:judge', mapped: ['ok:item-a', 'ok:item-b'] });
    }

    const execCalls = yield* p.workspace.execCalls();
    expect(execCalls[0]?.opts).toEqual({ maxOutputBytes: 262_144, timeoutMs: 600_000 });
    expect(execCalls[1]?.opts).toEqual({ maxOutputBytes: 1_024, timeoutMs: 100 });

    const synthCalls = yield* p.synth.calls();
    expect(synthCalls.map((c) => ({ label: c.label, timeoutMs: c.timeoutMs }))).toEqual([
      { label: 'judge', timeoutMs: 1_200_000 },
      { label: 'item-a', timeoutMs: 900_000 },
      { label: 'item-b', timeoutMs: 900_000 },
    ]);

    const run = yield* p.ledger.getRun(outcome.runId);
    const llmCalls = run?.calls.filter((c) => c.kind === 'llm') ?? [];
    expect(llmCalls.map((c) => ({ label: c.label, threadId: c.threadId }))).toEqual([
      { label: 'judge', threadId: 'thr_synth_judge' },
      { label: 'item-a', threadId: 'thr_synth_item-a' },
      { label: 'item-b', threadId: 'thr_synth_item-b' },
    ]);
    const journal = yield* p.ledger.listJournalEntries(outcome.runId);
    const llmJournal = journal.filter((e) => e.kind === 'llm');
    expect(llmJournal.map((e) => ({ label: e.label, threadId: e.threadId }))).toEqual([
      { label: 'judge', threadId: 'thr_synth_judge' },
      { label: 'item-a', threadId: 'thr_synth_item-a' },
      { label: 'item-b', threadId: 'thr_synth_item-b' },
    ]);

    const badTimeout = yield* Effect.flip(
      p.engine.startRun({ depth: 0, originThreadId: 'thr_limits', code: `await llm('x', { timeoutMs: 0 });` }),
    );
    expect(badTimeout.reason).toContain('llm(): timeoutMs must be a positive number');
  }).pipe(Effect.provide(makeTestEnv()));

const testHistoryRecoversCompletedResultsAfterFailureAndCrash = () =>
  Effect.gen(function* () {
    const p = yield* probe;
    const largeSummary = 'finding-'.repeat(1200);
    yield* p.workers.setSpawnHandler((_req, threadId) => Effect.succeed({ threadId, text: largeSummary }));

    const failed = yield* Effect.flip(
      p.engine.startRun({
        depth: 0,
        originThreadId: 'thr_hist_recover',
        label: 'partial-failure',
        code: `
          await agent('wave 1', { label: 'completed-worker' });
          throw new Error('wave 2 crashed');
        `,
      }),
    );
    expect(failed.runId).toBeDefined();
    const runId = failed.runId ?? '';

    const paged = yield* p.engine.getHistory({ runId });
    expect(paged).not.toBeNull();
    const pagedLines = (paged?.lines ?? []).map((line) => asRecord(JSON.parse(line)));
    expect(pagedLines[0]).toMatchObject({
      type: 'run',
      status: 'failed',
      callCounts: { total: 1, succeeded: 1, failed: 0, cancelled: 0, unknown: 0, running: 0 },
    });
    expect(pagedLines[1]).toMatchObject({ type: 'call', seq: 1, resultTruncated: true });

    const full = yield* p.engine.getHistory({ runId, seq: 1 });
    expect(full).not.toBeNull();
    const fullLines = (full?.lines ?? []).map((line) => asRecord(JSON.parse(line)));
    expect(fullLines[1]).toMatchObject({ type: 'call', seq: 1, resultTruncated: false });
    const rawResult = fullLines[1]?.['resultJson'];
    expect(typeof rawResult).toBe('string');
    const parsedResult = asRecord(JSON.parse(typeof rawResult === 'string' ? rawResult : '{}'));
    expect(parsedResult['text']).toBe(largeSummary);
  }).pipe(Effect.provide(makeTestEnv()));

describe('hardening regressions', () => {
  it.effect('P0-D a succeeded mutation without a result is demoted to unknown on boot reconciliation', testCorruptedMutationDemotedToUnknownOnReconcile);
  it.live('P0-D reconcileOnBoot skips runs active in this process and keeps their worktree rows', testReconcileSkipsActiveRuns);
  it.effect('P0-D finishRun commits terminal status and result in one transaction', testFinishRunIsAtomic);
  it.effect('P1 invalid isolation or owns options fail the call loudly', testInvalidWorkerOptionsThrow);
  it.live('P1 llm() and workspace.exec() respect their concurrency caps', testLlmAndExecConcurrencyCaps);
  it.effect('P1 log() caps each line and never bumps run.updatedAt', testLogCapDoesNotTouchUpdatedAt);
  it.live('P1 concurrent session.close() calls share one teardown', testConcurrentSessionCloseSharesTeardown);
  it.live('P1 concurrent disjoint owns writers succeed despite sibling and cache writes', testParallelDisjointOwnsSucceedsWithSiblingAndCacheWrites);
  it.effect('P1 clamps exec limits, forwards llm() timeoutMs, and records Tier-2 synth threadId', testExecClampingAndLlmTimeoutAndSynthThreadTracking);
  it.effect('P1 history recovers completed call results by seq after failed runs', testHistoryRecoversCompletedResultsAfterFailureAndCrash);
  it('backgrounded run interrupted by disposal notifies its origin with a history link', testBackgroundDisposeNotifiesOrigin);
  it.effect('reconcileOnBoot notifies interrupted backgrounded runs without notifying foreground runs', testReconcileNotifiesBackgroundRuns);
});

it.effect('keeps a completed write in history when stopped during its diff', () =>
  Effect.gen(function* () {
    const { workspace, gates, engine, ledger } = yield* probe;
    yield* workspace.setDiffGate(gates.block('snapshot'));
    yield* workspace.setExecHandler(() => gates.block('next'));
    const run = yield* engine.startRun({
      originThreadId: 'sample',
      depth: 0,
      background: true,
      code: `
        await workspace.write('./a', 'x');
        const shared = await session({ label: 'shared' });
        await shared.write('b', 'y');
        const isolated = await session({ label: 'isolated', isolation: 'worktree' });
        await isolated.write('c', 'z');
        await isolated.send('review');
        await workspace.exec('next');
      `,
    });
    yield* gates.entered('snapshot');
    yield* gates.entered('next');
    // Let the final worktree snapshot finish while the four live snapshots remain blocked.
    yield* workspace.setDiffGate(Effect.void);
    yield* engine.stopRun(run.runId);
    expect(yield* ledger.listJournalEntries(run.runId)).toMatchObject([
      { label: 'workspace.write:./a', status: 'succeeded', resultJson: '{"bytes":1}' },
      { label: 'shared', status: 'succeeded' },
      { label: 'shared:write', status: 'succeeded', resultJson: '{"bytes":1}' },
      { label: 'isolated', status: 'succeeded' },
      { label: 'isolated:write', status: 'succeeded', resultJson: '{"bytes":1}' },
      { label: 'isolated:send', status: 'succeeded' },
      { status: 'unknown', resultJson: null },
    ]);
  }).pipe(Effect.provide(makeTestEnv({ extras: new RunExtras() }))));

it.effect('captures scoped writes and shares only committed bindings across fresh VMs', () => {
  const extras = new RunExtras();
  return Effect.gen(function* () {
    const { workspace, engine } = yield* probe;
    for (const onlyPath of ['a', 'b']) {
      yield* workspace.setDiff('/workspace/origin', {
        onlyPath,
        files: [{ path: onlyPath, status: 'M' }],
        patch: `diff --git a/${onlyPath} b/${onlyPath}\n@@ -0 +1 @@\n+x\n`,
      });
    }
    const first = yield* engine.startRun({
      originThreadId: 'sample',
      depth: 0,
      scratch: 'warm',
      code: "scratch.n = 7; await workspace.write('a', 'x'); return 1",
    });
    expect(extras.view(first.runId)?.files.map(f => f.path)).toEqual(['a']);
    const second = yield* engine.startRun({
      originThreadId: 'sample',
      depth: 0,
      scratch: 'warm',
      code: 'return scratch.n',
    });
    expect(second).toMatchObject({ value: 7 });
  }).pipe(Effect.provide(makeTestEnv({ extras })));
});

it.effect('logs scratch persistence failures without losing a successful run', () =>
  Effect.gen(function* () {
    const { engine, ledger } = yield* probe;
    const run = yield* engine.startRun({
      originThreadId: 'sample',
      depth: 0,
      scratch: 'warm',
      code: "scratch.large = 'x'.repeat(262145); return 42",
    });
    expect(run).toMatchObject({ value: 42 });
    expect((yield* ledger.getRun(run.runId))?.logs.join(' ')).toMatch(/not saved.*256 KiB/i);
  }).pipe(Effect.provide(makeTestEnv({ extras: new RunExtras() }))));

it.effect('takes a final snapshot before releasing a short-lived worktree', () => {
  const extras = new RunExtras();
  return Effect.gen(function* () {
    const { workspace, engine } = yield* probe;
    const counts: number[] = [];
    yield* workspace.setDiffGate(Effect.gen(function* () {
      counts.push((yield* workspace.activeWorktrees()).size);
    }));
    const run = yield* engine.startRun({
      originThreadId: 'sample',
      depth: 0,
      code: "const s = await session({ isolation: 'worktree', label: 'sample' }); await s.close()",
    });
    expect(counts).toEqual([1]);
    expect(extras.view(run.runId)?.files).toHaveLength(1);
    expect((yield* workspace.activeWorktrees()).size).toBe(0);
  }).pipe(Effect.provide(makeTestEnv({ extras })));
});

it.effect('streams isolated patches during a worker turn and stops polling after cancellation', () => {
  const extras = new RunExtras();
  return Effect.gen(function* () {
    const { workers, gates, workspace, engine } = yield* probe;
    yield* workers.setSendHandler(() => gates.block('editing'));
    const run = yield* engine.startRun({
      originThreadId: 'sample',
      depth: 0,
      background: true,
      code: "const s = await session({ isolation: 'worktree', label: 'sample' }); await s.send('edit')",
    });
    yield* gates.entered('editing');
    yield* TestClock.adjust(Duration.seconds(4));
    expect(extras.view(run.runId)?.files).toHaveLength(1);
    yield* engine.stopRun(run.runId);
    const calls = (yield* workspace.diffCalls()).length;
    yield* TestClock.adjust(Duration.seconds(8));
    expect((yield* workspace.diffCalls()).length).toBe(calls);
  }).pipe(Effect.provide(makeTestEnv({ extras })));
});

it.effect('repairs MCP options before the QuickJS bridge extracts typed fields', () => {
  const extras = new RunExtras();
  return Effect.gen(function* () {
    const engine = yield* CodemodeEngine.Service;
    const search = yield* engine.startRun({
      originThreadId: 'example', depth: 0, code: 'return mcp.search({limit:"4"})',
    });
    expect(extras.view(search.runId)?.repair?.after).toEqual({ limit: 4 });
    const describe = yield* engine.startRun({
      originThreadId: 'example', depth: 0, code: 'return mcp.describe({paths:"tools.tasks.list"})',
    });
    expect(describe).toMatchObject({value: {paths: ['tools.tasks.list']}});
  }).pipe(Effect.provide(makeTestEnv({ extras })));
});

it.effect('supports optional workspace/session reads and exists without logging failures on absence', () =>
  Effect.gen(function* () {
    const { engine, ledger } = yield* probe;
    const run = yield* engine.startRun({
      originThreadId: 'thr_opt',
      depth: 0,
      code: `
        const hit = await workspace.read('README.md', { optional: true });
        const miss = await workspace.read('missing.json', { optional: true });
        const hasReadme = await workspace.exists('README.md');
        const hasMissing = await workspace.exists('missing.json');
        const s = await session({ isolation: 'worktree', label: 'wt' });
        await s.write('note.txt', 'in-wt');
        const sHit = await s.read('note.txt', { optional: true });
        const sMiss = await s.read('absent.txt', { optional: true });
        const sHas = await s.exists('note.txt');
        const sAbsent = await s.exists('absent.txt');
        await s.close();
        return { hit, miss, hasReadme, hasMissing, sHit, sMiss, sHas, sAbsent };
      `,
    });

    expect(run.mode).toBe('inline');
    if (run.mode !== 'inline') return;
    expect(run.value).toEqual({
      hit: '# Origin Readme\nHello world',
      miss: null,
      hasReadme: true,
      hasMissing: false,
      sHit: 'in-wt',
      sMiss: null,
      sHas: true,
      sAbsent: false,
    });

    const view = yield* ledger.getRun(run.runId);
    expect(view?.calls.every((c) => c.status === 'succeeded')).toBe(true);
    const journal = yield* ledger.listJournalEntries(run.runId);
    expect(journal.find((e) => e.label === 'workspace.read:missing.json')).toMatchObject({
      status: 'succeeded',
      resultJson: 'null',
    });
    expect(journal.find((e) => e.label === 'workspace.exists:missing.json')).toMatchObject({
      status: 'succeeded',
      resultJson: 'false',
    });
    expect(journal.find((e) => e.label === 'wt:read:absent.txt')).toMatchObject({
      status: 'succeeded',
      resultJson: 'null',
      inputJson: JSON.stringify({ op: 'read', relPath: 'absent.txt', optional: true }),
    });
    expect(journal.find((e) => e.label === 'wt:exists:absent.txt')).toMatchObject({
      status: 'succeeded',
      resultJson: 'false',
      inputJson: JSON.stringify({ op: 'exists', relPath: 'absent.txt' }),
    });
  }).pipe(Effect.provide(makeTestEnv())),
);

it.effect('rejects unknown or invalid read() options loudly instead of silently falling back to strict read', () =>
  Effect.gen(function* () {
    const { engine } = yield* probe;
    const unknownKey = yield* Effect.flip(
      engine.startRun({
        originThreadId: 'thr_bad_opt',
        depth: 0,
        code: `return await workspace.read('missing.json', { allowMissing: true });`,
      }),
    );
    expect(unknownKey.reason).toContain('unknown option');

    const nonObject = yield* Effect.flip(
      engine.startRun({
        originThreadId: 'thr_bad_opt',
        depth: 0,
        code: `return await workspace.read('missing.json', true);`,
      }),
    );
    expect(nonObject.reason).toContain('options must be an object');

    const nonBoolean = yield* Effect.flip(
      engine.startRun({
        originThreadId: 'thr_bad_opt',
        depth: 0,
        code: `return await workspace.read('missing.json', { optional: 'yes' });`,
      }),
    );
    expect(nonBoolean.reason).toContain('"optional" must be a boolean');
  }).pipe(Effect.provide(makeTestEnv())),
);
