import { describe, expect, it } from '@effect/vitest';
import {
  Cause,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Latch,
  Layer,
  Option,
  Ref,
} from 'effect';
import { TestClock } from 'effect/testing';
import fc from 'fast-check';
import type { CallView, JournalEntryRecord, RunSummary, RunView } from '../contracts.ts';
import { CodemodeEngine, EngineConfig, type EngineConfigValue } from './engine.ts';
import {
  ExecutorBridgeError,
  HostExecFailed,
  SchemaInvalid,
  SynthToolUse,
  WorkerFailed,
} from './errors.ts';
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
// First-class TestService + testLayer for Workers
// ---------------------------------------------------------------------------

type SpawnHandler = (
  req: SpawnWorkerRequest,
  threadId: string,
) => Effect.Effect<WorkerTurnResult, WorkerFailed | SchemaInvalid>;

type SendHandler = (args: {
  readonly threadId: string;
  readonly prompt: string;
  readonly schema: Record<string, unknown> | null;
}) => Effect.Effect<WorkerTurnResult, WorkerFailed | SchemaInvalid>;

interface WorkersTestInterface extends WorkersInterface {
  readonly setDefaults: (patch: Partial<ResolvedExecutionDefaults>) => Effect.Effect<void>;
  readonly setProviders: (providers: ReadonlyArray<ProviderCapabilities>) => Effect.Effect<void>;
  readonly setSpawnHandler: (handler: SpawnHandler) => Effect.Effect<void>;
  readonly setSendHandler: (handler: SendHandler) => Effect.Effect<void>;
  readonly setRetryDecision: (threadId: string, decision: RetryDecision) => Effect.Effect<void>;
  readonly spawnedRequests: () => Effect.Effect<ReadonlyArray<SpawnWorkerRequest>>;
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

    const service = WorkersTest.of({
      resolveDefaults: () => Ref.get(defaultsRef),
      listProviders: () => Ref.get(providersRef),
      spawnAndWait: (req) =>
        Effect.gen(function* () {
          const num = yield* Ref.updateAndGet(seqRef, (n) => n + 1);
          const threadId = `thr_worker_${num}`;
          yield* Ref.update(spawnedRef, (list) => [...list, req]);
          if (req.onSpawned !== undefined) {
            yield* req.onSpawned(threadId);
          }

          const current = yield* Ref.updateAndGet(inFlightRef, (n) => n + 1);
          yield* Ref.update(maxConcurrencyRef, (m) => Math.max(m, current));

          yield* firstSpawnLatch.open;
          yield* notifySpawnWaiters(num);

          const handler = yield* Ref.get(spawnHandlerRef);
          const result = yield* handler(req, threadId).pipe(
            Effect.ensuring(Ref.update(inFlightRef, (n) => Math.max(0, n - 1))),
          );

          yield* Ref.update(activeRef, (set) => {
            const next = new Set(set);
            next.add(result.threadId);
            return next;
          });
          yield* trace.record({ kind: 'spawn_thread', id: result.threadId });
          return result;
        }),
      sendAndWait: (args) =>
        Effect.gen(function* () {
          const handler = yield* Ref.get(sendHandlerRef);
          return yield* handler(args);
        }),
      stopAndArchive: (threadId) =>
        Effect.gen(function* () {
          yield* Ref.update(activeRef, (set) => {
            const next = new Set(set);
            next.delete(threadId);
            return next;
          });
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
        Ref.update(retryDecisionsRef, (map) => {
          const next = new Map(map);
          next.set(threadId, decision);
          return next;
        }),
      spawnedRequests: () => Ref.get(spawnedRef),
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
// First-class TestService + testLayer for WorkspaceHost
// ---------------------------------------------------------------------------

type WorkspaceWriteHandler = (
  target: WorkspaceTarget,
  relPath: string,
  content: string,
) => Effect.Effect<{ readonly bytes: number }, HostExecFailed>;

type WorkspaceExecHandler = (
  target: WorkspaceTarget,
  cmd: string,
) => Effect.Effect<
  {
    readonly exitCode: number | null;
    readonly stdout: string;
    readonly stderr: string;
    readonly timedOut: boolean;
    readonly truncated: boolean;
  },
  HostExecFailed
>;

interface WorkspaceHostTestInterface extends WorkspaceHostInterface {
  readonly setFile: (rootPath: string, relPath: string, content: string) => Effect.Effect<void>;
  readonly setDiff: (
    rootPath: string,
    diff: { readonly files: ReadonlyArray<{ readonly path: string; readonly status: string }>; readonly patch: string },
  ) => Effect.Effect<void>;
  readonly setWriteHandler: (handler: WorkspaceWriteHandler) => Effect.Effect<void>;
  readonly setExecHandler: (handler: WorkspaceExecHandler) => Effect.Effect<void>;
  readonly readCalls: () => Effect.Effect<
    ReadonlyArray<{ readonly target: WorkspaceTarget; readonly relPath: string }>
  >;
  readonly writeCalls: () => Effect.Effect<
    ReadonlyArray<{ readonly target: WorkspaceTarget; readonly relPath: string; readonly content: string }>
  >;
  readonly execCalls: () => Effect.Effect<
    ReadonlyArray<{ readonly target: WorkspaceTarget; readonly cmd: string }>
  >;
  readonly diffCalls: () => Effect.Effect<ReadonlyArray<WorkspaceTarget>>;
  readonly activeWorktrees: () => Effect.Effect<ReadonlySet<string>>;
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
    yield* Ref.update(filesRef, (map) => {
      const next = new Map(map);
      next.set(`${target.rootPath}::${relPath}`, content);
      return next;
    });
    return { bytes: new TextEncoder().encode(content).byteLength };
  });
}

function releaseWorktreeLease(
  activeWtRef: Ref.Ref<ReadonlySet<string>>,
  deletedWtRef: Ref.Ref<ReadonlyArray<string>>,
  trace: LifecycleTraceInterface,
  lease: WorktreeLease,
) {
  return Effect.gen(function* () {
    yield* Ref.update(activeWtRef, (set) => {
      const next = new Set(set);
      next.delete(lease.environmentId);
      return next;
    });
    yield* Ref.update(deletedWtRef, (list) => [...list, lease.environmentId]);
    yield* trace.record({ kind: 'delete_worktree', id: lease.environmentId });
  });
}

class WorkspaceHostTest extends Context.Service<WorkspaceHostTest, WorkspaceHostTestInterface>()(
  '@bb-codemode/WorkspaceHost/Test',
) {}

const workspaceHostTestLayer = Layer.effectContext(
  Effect.gen(function* () {
    const trace = yield* LifecycleTrace;

    const filesRef = yield* Ref.make<ReadonlyMap<string, string>>(
      new Map([
        ['/workspace/origin::README.md', '# Origin Readme\nHello world'],
        ['/workspace/origin::src/index.ts', 'export const answer = 42;\n'],
      ]),
    );
    const diffsRef = yield* Ref.make<
      ReadonlyMap<
        string,
        { readonly files: ReadonlyArray<{ readonly path: string; readonly status: string }>; readonly patch: string }
      >
    >(new Map());
    const readCallsRef = yield* Ref.make<
      ReadonlyArray<{ readonly target: WorkspaceTarget; readonly relPath: string }>
    >([]);
    const writeCallsRef = yield* Ref.make<
      ReadonlyArray<{ readonly target: WorkspaceTarget; readonly relPath: string; readonly content: string }>
    >([]);
    const execCallsRef = yield* Ref.make<
      ReadonlyArray<{ readonly target: WorkspaceTarget; readonly cmd: string }>
    >([]);
    const diffCallsRef = yield* Ref.make<ReadonlyArray<WorkspaceTarget>>([]);
    const wtSeqRef = yield* Ref.make(0);
    const activeWtRef = yield* Ref.make<ReadonlySet<string>>(new Set());
    const deletedWtRef = yield* Ref.make<ReadonlyArray<string>>([]);
    const spilledRef = yield* Ref.make<ReadonlyMap<string, string>>(new Map());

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
          const files = yield* Ref.get(filesRef);
          const prefix = `${target.rootPath}::`;
          const matches: Array<{ path: string; line: number; text: string }> = [];
          const regex = new RegExp(pattern);
          for (const [k, content] of files.entries()) {
            if (!k.startsWith(prefix)) continue;
            const path = k.slice(prefix.length);
            const lines = content.split('\n');
            for (let i = 0; i < lines.length; i += 1) {
              if (regex.test(lines[i]!)) {
                matches.push({ path, line: i + 1, text: lines[i]! });
              }
            }
          }
          const cap = limit ?? 100;
          return {
            matches: matches.slice(0, cap),
            truncated: matches.length > cap,
          };
        }),
      exec: (target, cmd) =>
        Effect.gen(function* () {
          yield* Ref.update(execCallsRef, (list) => [...list, { target, cmd }]);
          const handler = yield* Ref.get(execHandlerRef);
          return yield* handler(target, cmd);
        }),
      diff: (target) =>
        Effect.gen(function* () {
          yield* Ref.update(diffCallsRef, (list) => [...list, target]);
          const diffs = yield* Ref.get(diffsRef);
          return (
            diffs.get(target.rootPath) ?? {
              files: [{ path: 'src/patched.ts', status: 'M' }],
              patch: `diff --git a/src/patched.ts b/src/patched.ts (${target.rootPath})`,
            }
          );
        }),
      acquireWorktree: ({ hostId, label }) =>
        Effect.acquireRelease(
          Effect.gen(function* () {
            const num = yield* Ref.updateAndGet(wtSeqRef, (n) => n + 1);
            const environmentId = `env_wt_${num}`;
            const lease: WorktreeLease = {
              environmentId,
              hostId,
              path: `/workspace/worktrees/${label}_${num}`,
              branchName: `codemode/${label}-${num}`,
            };
            yield* Ref.update(activeWtRef, (set) => {
              const next = new Set(set);
              next.add(environmentId);
              return next;
            });
            yield* trace.record({ kind: 'acquire_worktree', id: environmentId });
            return lease;
          }),
          (lease) => releaseWorktreeLease(activeWtRef, deletedWtRef, trace, lease),
        ),
      spillToThreadStorage: ({ originThreadId, runId, content }) =>
        Effect.gen(function* () {
          const spillPath = `/thread-storage/${originThreadId}/${runId}-result.json`;
          yield* Ref.update(spilledRef, (map) => {
            const next = new Map(map);
            next.set(spillPath, content);
            return next;
          });
          return spillPath;
        }),
      setFile: (rootPath, relPath, content) =>
        Ref.update(filesRef, (map) => {
          const next = new Map(map);
          next.set(fileKey(rootPath, relPath), content);
          return next;
        }),
      setDiff: (rootPath, diff) =>
        Ref.update(diffsRef, (map) => {
          const next = new Map(map);
          next.set(rootPath, diff);
          return next;
        }),
      setWriteHandler: (handler) => Ref.set(writeHandlerRef, handler),
      setExecHandler: (handler) => Ref.set(execHandlerRef, handler),
      readCalls: () => Ref.get(readCallsRef),
      writeCalls: () => Ref.get(writeCallsRef),
      execCalls: () => Ref.get(execCallsRef),
      diffCalls: () => Ref.get(diffCallsRef),
      activeWorktrees: () => Ref.get(activeWtRef),
      deletedWorktrees: () => Ref.get(deletedWtRef),
      spilledFiles: () => Ref.get(spilledRef),
    });

    return Context.empty().pipe(
      Context.add(WorkspaceHost, service),
      Context.add(WorkspaceHostTest, service),
    );
  }),
);

// ---------------------------------------------------------------------------
// First-class TestService + testLayer for Synth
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

const synthTestLayer = Layer.effectContext(
  Effect.gen(function* () {
    const callsRef = yield* Ref.make<ReadonlyArray<SynthRequest>>([]);
    const handlerRef = yield* Ref.make<SynthHandler>((req) =>
      Effect.succeed(
        req.schema !== null
          ? ({ summary: `synth:${req.prompt}`, count: 1 } as JsonValue)
          : `synth:${req.prompt}`,
      ),
    );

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
// First-class TestService + testLayer for McpBridge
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
// First-class TestService + testLayer for Ledger
// ---------------------------------------------------------------------------

interface LedgerTestInterface extends LedgerInterface {
  readonly recordJournalEntry: (entry: JournalEntryRecord) => Effect.Effect<void>;
  readonly listJournalEntries: (runId: string) => Effect.Effect<ReadonlyArray<JournalEntryRecord>>;
  readonly allRuns: () => Effect.Effect<ReadonlyArray<RunView>>;
}

function toRunSummary(r: RunView): RunSummary {
  return {
    id: r.id,
    label: r.label,
    status: r.status,
    phase: r.phase,
    backgrounded: r.backgrounded,
    startedAt: r.startedAt,
    updatedAt: r.updatedAt,
    finishedAt: r.finishedAt,
    callCount: r.calls.length,
    runningCallCount: r.calls.filter((c) => c.status === 'running' || c.status === 'retrying')
      .length,
    error: r.error,
    resumedFromRunId: r.resumedFromRunId ?? null,
  };
}

function upsertJournalInMap(
  map: ReadonlyMap<string, ReadonlyArray<JournalEntryRecord>>,
  entry: JournalEntryRecord,
): ReadonlyMap<string, ReadonlyArray<JournalEntryRecord>> {
  const existing = map.get(entry.runId) ?? [];
  const idx = existing.findIndex((item) => item.seq === entry.seq);
  const updated =
    idx >= 0
      ? [...existing.slice(0, idx), entry, ...existing.slice(idx + 1)]
      : [...existing, entry];
  updated.sort((a, b) => a.seq - b.seq);
  const next = new Map(map);
  next.set(entry.runId, updated);
  return next;
}

class LedgerTest extends Context.Service<LedgerTest, LedgerTestInterface>()(
  '@bb-codemode/Ledger/Test',
) {}

const ledgerTestLayer = Layer.effectContext(
  Effect.gen(function* () {
    const runsRef = yield* Ref.make<ReadonlyMap<string, RunView>>(new Map());
    const journalRef = yield* Ref.make<ReadonlyMap<string, ReadonlyArray<JournalEntryRecord>>>(
      new Map(),
    );

    const service = LedgerTest.of({
      createRun: (run) =>
        Ref.update(runsRef, (map) => {
          const next = new Map(map);
          next.set(run.id, run);
          return next;
        }),
      updateRun: (runId, patch) =>
        Ref.update(runsRef, (map) => {
          const existing = map.get(runId);
          if (existing === undefined) return map;
          const next = new Map(map);
          next.set(runId, { ...existing, ...patch });
          return next;
        }),
      appendLog: (runId, line) =>
        Ref.update(runsRef, (map) => {
          const existing = map.get(runId);
          if (existing === undefined) return map;
          const next = new Map(map);
          next.set(runId, { ...existing, logs: [...existing.logs, line] });
          return next;
        }),
      upsertCall: (runId, call) =>
        Ref.update(runsRef, (map) => {
          const existing = map.get(runId);
          if (existing === undefined) return map;
          const idx = existing.calls.findIndex((c) => c.id === call.id || c.seq === call.seq);
          const calls =
            idx >= 0
              ? [...existing.calls.slice(0, idx), call, ...existing.calls.slice(idx + 1)]
              : [...existing.calls, call];
          const next = new Map(map);
          next.set(runId, { ...existing, calls });
          return next;
        }),
      getRun: (runId) =>
        Ref.get(runsRef).pipe(Effect.map((map) => map.get(runId) ?? null)),
      listRunsForThread: (threadId) =>
        Ref.get(runsRef).pipe(
          Effect.map((map) =>
            [...map.values()].filter((r) => r.originThreadId === threadId).map(toRunSummary),
          ),
        ),
      listRunningRuns: () =>
        Ref.get(runsRef).pipe(
          Effect.map((map) => [...map.values()].filter((r) => r.status === 'running')),
        ),
      recordJournalEntry: (entry) =>
        Ref.update(journalRef, (map) => upsertJournalInMap(map, entry)),
      listJournalEntries: (runId) =>
        Ref.get(journalRef).pipe(Effect.map((map) => map.get(runId) ?? [])),
      allRuns: () => Ref.get(runsRef).pipe(Effect.map((map) => [...map.values()])),
    });

    return Context.empty().pipe(Context.add(Ledger, service), Context.add(LedgerTest, service));
  }),
);

// ---------------------------------------------------------------------------
// Composed test harness layer
// ---------------------------------------------------------------------------

function makeTestEnv(configOverrides?: EngineConfigValue) {
  const baseDeps = Layer.mergeAll(
    workersTestLayer,
    workspaceHostTestLayer,
    synthTestLayer,
    mcpBridgeTestLayer,
    ledgerTestLayer,
    Layer.succeed(EngineConfig, {
      aliases: { fast: 'codex/gpt-5.4-mini#low' },
      maxConcurrency: 6,
      returnBudgetBytes: 8192,
      depthLimit: 2,
      defaultWaitMs: 60_000,
      maxWaitMs: 120_000,
      ...configOverrides,
    }),
  ).pipe(Layer.provideMerge(lifecycleTraceLayer));

  return CodemodeEngine.layer.pipe(Layer.provideMerge(baseDeps));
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

        // 2. Ownership preflight conflict on overlapping owns + post-turn diff violation
        yield* workspaceTest.setDiff('/workspace/origin', { files: [], patch: '' });

        yield* workersTest.setSpawnHandler((req, threadId) =>
          Effect.gen(function* () {
            if (req.label === 'violator') {
              // Simulate worker editing a file outside its declared owns!
              yield* workspaceTest.setDiff('/workspace/origin', {
                files: [{ path: 'src/billing.ts', status: 'M' }],
                patch: 'modified billing',
              });
            }
            return { threadId, text: 'ok' };
          }),
        );

        const ownsOutcome = yield* engine.startRun({
          originThreadId: 'thr_owns_test',
          label: 'owns-audit',
          code: `
            let preflightTag = null;
            const s = await session({ label: 'holder', owns: ['src/auth/**'] });
            try {
              await agent('overlap', { label: 'intruder', owns: ['src/auth/login.ts'] });
            } catch (err) {
              preflightTag = err._tag;
            }
            await s.close();

            let auditTag = null;
            try {
              await agent('bad edit', { label: 'violator', owns: ['src/auth/**'] });
            } catch (err) {
              auditTag = err._tag;
            }
            return { preflightTag, auditTag };
          `,
        });

        expect(ownsOutcome.mode).toBe('inline');
        if (ownsOutcome.mode === 'inline') {
          expect(ownsOutcome.value).toEqual({
            preflightTag: 'Codemode.OwnershipConflict',
            auditTag: 'Codemode.OwnershipConflict',
          });
        }
      }).pipe(Effect.provide(makeTestEnv({ maxConcurrency: 2 })));

const testCpuLoopAndDepthLimit = () =>
  Effect.gen(function* () {
      const engine = yield* CodemodeEngine.Service;
      const cpuExit = yield* engine
        .startRun({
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

function extractFailureReason(exit: Exit.Exit<unknown, { readonly reason: string }>): string {
  if (Exit.isSuccess(exit)) return '';
  const err = Cause.findErrorOption(exit.cause);
  return Option.isSome(err) ? err.value.reason : Cause.pretty(exit.cause);
}

const testPrefixReplayCacheHitAndSuffixLive = () =>
  Effect.gen(function* () {
    const engine = yield* CodemodeEngine.Service;
    const workspaceTest = yield* WorkspaceHostTest;
    const workersTest = yield* WorkersTest;
    const synthTest = yield* SynthTest;
    const ledgerTest = yield* LedgerTest;

    yield* synthTest.setHandler((req) => {
      if (req.prompt === 'bad-final') {
        return Effect.fail(
          new WorkerFailed({
            threadId: null,
            providerId: 'synth',
            model: 'mini',
            reason: 'synthetic step-3 failure',
            isRateLimit: false,
            resetAtMs: null,
          }),
        );
      }
      return Effect.succeed(`ok:${req.prompt}`);
    });

    const makeScript = (step3Prompt: string) => `
      const readme = await workspace.read('README.md');
      const analysis = await agent('analyse readme', { label: 'step-agent' });
      const digest = await llm(${JSON.stringify(step3Prompt)}, { label: 'step-llm' });
      return { head: readme.split('\\n')[0], analysis: analysis.text, digest };
    `;

    const firstExit = yield* engine
      .startRun({
        runId: 'cm_replay_1',
        originThreadId: 'thr_replay',
        label: 'three-step',
        code: makeScript('bad-final'),
      })
      .pipe(Effect.exit);

    expect(Exit.isFailure(firstExit)).toBe(true);
    const run1 = yield* ledgerTest.getRun('cm_replay_1');
    expect(run1?.status).toBe('failed');
    const journal1 = yield* ledgerTest.listJournalEntries('cm_replay_1');
    expect(journal1.map((e) => e.status)).toEqual(['succeeded', 'succeeded', 'failed']);

    expect(yield* workspaceTest.readCalls()).toHaveLength(1);
    expect(yield* workersTest.spawnedRequests()).toHaveLength(1);
    expect(yield* synthTest.calls()).toHaveLength(1);

    const resumed = yield* engine.startRun({
      runId: 'cm_replay_2',
      originThreadId: 'thr_replay',
      label: 'three-step-resumed',
      resumeRunId: 'cm_replay_1',
      code: makeScript('good-final'),
    });

    expect(resumed.mode).toBe('inline');
    if (resumed.mode !== 'inline') return;

    expect(resumed.value).toEqual({
      head: '# Origin Readme',
      analysis: 'reply:codex/gpt-5.4:analyse readme',
      digest: 'ok:good-final',
    });

    // Steps 1 and 2 hit cache: read & spawn counters did NOT increment! Step 3 ran live.
    expect(yield* workspaceTest.readCalls()).toHaveLength(1);
    expect(yield* workersTest.spawnedRequests()).toHaveLength(1);
    expect(yield* synthTest.calls()).toHaveLength(2);

    const run2 = yield* ledgerTest.getRun('cm_replay_2');
    expect(run2?.status).toBe('succeeded');
    expect(run2?.resumedFromRunId).toBe('cm_replay_1');
    expect(run2?.calls.map((c) => ({ seq: c.seq, cached: c.cached, status: c.status }))).toEqual([
      { seq: 1, cached: true, status: 'succeeded' },
      { seq: 2, cached: true, status: 'succeeded' },
      { seq: 3, cached: false, status: 'succeeded' },
    ]);

    const journal2 = yield* ledgerTest.listJournalEntries('cm_replay_2');
    expect(journal2).toHaveLength(3);
    expect(journal2.every((e) => e.status === 'succeeded')).toBe(true);
  }).pipe(Effect.provide(makeTestEnv()));

const testMidScriptEditInvalidatesSuffix = () =>
  Effect.gen(function* () {
    const engine = yield* CodemodeEngine.Service;
    const workspaceTest = yield* WorkspaceHostTest;
    const workersTest = yield* WorkersTest;
    const synthTest = yield* SynthTest;
    const ledgerTest = yield* LedgerTest;

    const makeScript = (agentPrompt: string) => `
      const readme = await workspace.read('README.md');
      const analysis = await agent(${JSON.stringify(agentPrompt)}, { label: 'step-agent' });
      const digest = await llm('same-step-3', { label: 'step-llm' });
      return { head: readme.split('\\n')[0], analysis: analysis.text, digest };
    `;

    const first = yield* engine.startRun({
      runId: 'cm_diverge_1',
      originThreadId: 'thr_diverge',
      label: 'diverge-v1',
      code: makeScript('prompt-v1'),
    });
    expect(first.mode).toBe('inline');
    expect(yield* workspaceTest.readCalls()).toHaveLength(1);
    expect(yield* workersTest.spawnedRequests()).toHaveLength(1);
    expect(yield* synthTest.calls()).toHaveLength(1);

    // Edit step 2 -> step 1 hits cache, step 2 diverges & runs live, AND step 3 ALSO runs live!
    const second = yield* engine.startRun({
      runId: 'cm_diverge_2',
      originThreadId: 'thr_diverge',
      label: 'diverge-v2',
      resumeRunId: 'cm_diverge_1',
      code: makeScript('prompt-v2-edited'),
    });
    expect(second.mode).toBe('inline');
    if (second.mode !== 'inline') return;

    expect(second.value).toEqual({
      head: '# Origin Readme',
      analysis: 'reply:codex/gpt-5.4:prompt-v2-edited',
      digest: 'synth:same-step-3',
    });

    expect(yield* workspaceTest.readCalls()).toHaveLength(1);
    expect(yield* workersTest.spawnedRequests()).toHaveLength(2);
    expect(yield* synthTest.calls()).toHaveLength(2);

    const run2 = yield* ledgerTest.getRun('cm_diverge_2');
    expect(run2?.calls.map((c) => ({ seq: c.seq, cached: c.cached }))).toEqual([
      { seq: 1, cached: true },
      { seq: 2, cached: false },
      { seq: 3, cached: false },
    ]);
  }).pipe(Effect.provide(makeTestEnv()));

const testUnknownMutationBlocksResume = () =>
  Effect.gen(function* () {
    const engine = yield* CodemodeEngine.Service;
    const workspaceTest = yield* WorkspaceHostTest;
    const ledgerTest = yield* LedgerTest;

    // Part A: In-flight workspace.write interrupted by stopRun -> journal status 'unknown' -> resume blocked!
    const writeStarted = yield* Latch.make();
    yield* workspaceTest.setWriteHandler(() =>
      Effect.gen(function* () {
        yield* writeStarted.open;
        return yield* Effect.never;
      }),
    );

    const bg = yield* engine.startRun({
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

    const readsBefore = (yield* workspaceTest.readCalls()).length;
    const writesBefore = (yield* workspaceTest.writeCalls()).length;
    const runsBefore = (yield* ledgerTest.allRuns()).length;

    const resumeWriteExit = yield* engine
      .startRun({
        runId: 'cm_resume_blocked_write',
        originThreadId: 'thr_unknown',
        resumeRunId: 'cm_unknown_write',
        code: `
          await workspace.read('README.md');
          await workspace.write('out.txt', 'hello');
          return { done: true };
        `,
      })
      .pipe(Effect.exit);

    expect(Exit.isFailure(resumeWriteExit)).toBe(true);
    const writeReason = extractFailureReason(resumeWriteExit);
    expect(writeReason).toContain('UnknownMutationOutcome');
    expect(writeReason).toContain('workspace.write:out.txt');

    // ZERO calls executed and no new run created!
    expect((yield* workspaceTest.readCalls()).length).toBe(readsBefore);
    expect((yield* workspaceTest.writeCalls()).length).toBe(writesBefore);
    expect((yield* ledgerTest.allRuns()).length).toBe(runsBefore);

    // Part B: In-flight workspace.exec interrupted by timeoutMs -> journal status 'unknown' -> resume blocked!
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

    const execsBefore = (yield* workspaceTest.execCalls()).length;
    const resumeExecExit = yield* engine
      .startRun({
        originThreadId: 'thr_unknown',
        resumeRunId: 'cm_unknown_exec',
        code: `await workspace.exec('npm run deploy'); return { ok: true };`,
      })
      .pipe(Effect.exit);

    expect(Exit.isFailure(resumeExecExit)).toBe(true);
    expect(extractFailureReason(resumeExecExit)).toContain('UnknownMutationOutcome');
    expect((yield* workspaceTest.execCalls()).length).toBe(execsBefore);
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
    const record = outcome.value as Record<string, unknown>;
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

    const parsed1 = page1.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(parsed1[0]).toMatchObject({
      type: 'run',
      runId: 'cm_history_1',
      label: 'history-run',
      status: 'succeeded',
      resumedFromRunId: null,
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

    const parsed2 = page2.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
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
    const val = outcome.value as { reads: string[]; events: string[] };
    expect(val.reads).toEqual(['A', 'B']);
    expect(val.events).not.toContain('queued');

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
    const info = errOutcome.value as { name: string; code: string; tag: string; str: string };
    expect(info.name).toBe('Codemode.HostExecFailed');
    expect(info.code).toBe('HostExecFailed');
    expect(info.tag).toBe('Codemode.HostExecFailed');
    expect(info.str.startsWith('Codemode.HostExecFailed: Codemode.HostExecFailed:')).toBe(false);

    const failedErr = yield* Effect.flip(
      engine.startRun({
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
    const llmInput = JSON.parse(entries[3]!.inputJson!) as Record<string, unknown>;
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
    'enforces owns conflict preflight, post-turn ownership diff audit, concurrency semaphore, and pipeline/llm.map',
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
    '9. prefix replay cache hit skips workspace.read and agent while edited suffix runs live',
    testPrefixReplayCacheHitAndSuffixLive,
  );

  it.effect(
    '10. editing a mid-script step invalidates the suffix so subsequent calls run live',
    testMidScriptEditInvalidatesSuffix,
  );

  it.effect(
    '11. interrupted in-flight mutation records unknown status and blocks resume with UnknownMutationOutcome and zero calls',
    testUnknownMutationBlocksResume,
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
