import type { View } from './embedded/src/apps.ts';
import { Context, type Effect, type Scope } from 'effect';
import type { CallView, JournalEntryRecord, PermissionMode, RunStatus, RunSummary, RunView } from '../contracts.ts';
import type {
  ExecutorBridgeError,
  HostExecFailed,
  PermissionEscalation,
  SchemaInvalid,
  SynthToolUse,
  SynthUnavailable,
  WorkerFailed,
  WorktreeFailed,
} from './errors.ts';

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface ResolvedExecutionDefaults {
  readonly providerId: string;
  readonly model: string;
  readonly reasoningLevel: string | null;
  readonly permissionMode: PermissionMode;
  readonly projectId: string | null;
  readonly environmentId: string | null;
  readonly hostId: string | null;
  readonly rootPath: string | null;
}

export interface ProviderCapabilities {
  readonly id: string;
  readonly permissionModes: ReadonlyArray<PermissionMode>;
  readonly available: boolean;
}

export interface WorktreeLease {
  readonly environmentId: string;
  readonly hostId: string;
  readonly path: string;
  readonly branchName: string;
}

export interface SpawnWorkerRequest {
  readonly runId: string;
  readonly callId: string;
  readonly originThreadId: string;
  readonly projectId: string;
  readonly environmentId: string;
  readonly label: string;
  readonly prompt: string;
  readonly providerId: string;
  readonly model: string;
  readonly reasoningLevel: string | null;
  readonly permissionMode: PermissionMode;
  readonly schema: Record<string, unknown> | null;
  readonly owns?: ReadonlyArray<string>;
  readonly depth: number;
  readonly sessionOptions?: Record<string, unknown>;
  readonly pluginSubmission?: Record<string, unknown>;
}

/** A spawned worker thread whose first turn has not been awaited yet. */
export interface SpawnedWorker {
  readonly threadId: string;
  readonly callId: string;
  readonly label: string;
  readonly providerId: string;
  readonly model: string;
  readonly reasoningLevel: string | null;
  readonly schema: Record<string, unknown> | null;
}

export interface WorkerTurnResult {
  readonly threadId: string;
  readonly text: string;
  readonly structuredValue?: JsonValue;
}

export interface RetryDecision {
  readonly status: 'retrying' | 'declined' | 'none';
  readonly isRateLimit: boolean;
  readonly resetAtMs: number | null;
  readonly reason: string | null;
}

export interface WorkersInterface {
  readonly resolveDefaults: (
    originThreadId: string,
  ) => Effect.Effect<ResolvedExecutionDefaults, WorkerFailed>;
  readonly listProviders: (
    environmentId: string | null,
  ) => Effect.Effect<ReadonlyArray<ProviderCapabilities>, WorkerFailed>;
  /** Spawns the thread and starts its first turn. Keep this short and uninterruptible, then release with `stopAndArchive`. */
  readonly spawnThread: (
    request: SpawnWorkerRequest,
  ) => Effect.Effect<SpawnedWorker, WorkerFailed | SchemaInvalid | PermissionEscalation>;
  /** Awaits the first turn of a spawned worker. Interruptible; interruption stops the thread but does not archive it. */
  readonly waitForTurn: (args: {
    readonly worker: SpawnedWorker;
    readonly timeoutMs?: number;
  }) => Effect.Effect<WorkerTurnResult, WorkerFailed | SchemaInvalid>;
  readonly sendAndWait: (args: {
    readonly threadId: string;
    readonly runId: string;
    readonly callId: string;
    readonly prompt: string;
    readonly schema: Record<string, unknown> | null;
    readonly owns?: ReadonlyArray<string>;
    readonly timeoutMs?: number;
  }) => Effect.Effect<WorkerTurnResult, WorkerFailed | SchemaInvalid>;
  readonly stopAndArchive: (threadId: string) => Effect.Effect<void>;
  readonly checkRetryDecision: (threadId: string) => Effect.Effect<RetryDecision>;
  readonly notifyOrigin: (args: {
    readonly threadId: string;
    readonly message: string;
  }) => Effect.Effect<string | null>;
  readonly cancelQueuedNotification: (args: {
    readonly threadId: string;
    readonly queuedMessageId: string;
  }) => Effect.Effect<void>;
}

export class Workers extends Context.Service<Workers, WorkersInterface>()(
  '@bb-codemode/Workers',
) {}

export interface WorkspaceTarget {
  readonly hostId: string;
  readonly rootPath: string;
  readonly environmentId: string;
}

export interface WorkspaceHostInterface {
  readonly read: (
    target: WorkspaceTarget,
    relPath: string,
  ) => Effect.Effect<string, HostExecFailed>;
  readonly readOptional: (
    target: WorkspaceTarget,
    relPath: string,
  ) => Effect.Effect<string | null, HostExecFailed>;
  readonly exists: (
    target: WorkspaceTarget,
    relPath: string,
  ) => Effect.Effect<boolean, HostExecFailed>;
  readonly write: (
    target: WorkspaceTarget,
    relPath: string,
    content: string,
  ) => Effect.Effect<{ readonly bytes: number }, HostExecFailed>;
  readonly list: (
    target: WorkspaceTarget,
    query?: string,
    limit?: number,
  ) => Effect.Effect<ReadonlyArray<string>, HostExecFailed>;
  readonly grep: (
    target: WorkspaceTarget,
    pattern: string,
    glob?: string,
    limit?: number,
  ) => Effect.Effect<
    { readonly matches: ReadonlyArray<{ readonly path: string; readonly line: number; readonly text: string }>; readonly truncated: boolean },
    HostExecFailed
  >;
  readonly exec: (
    target: WorkspaceTarget,
    cmd: string,
    opts?: { readonly cwd?: string; readonly timeoutMs?: number; readonly maxOutputBytes?: number },
  ) => Effect.Effect<
    { readonly exitCode: number | null; readonly stdout: string; readonly stderr: string; readonly timedOut: boolean; readonly truncated: boolean },
    HostExecFailed
  >;
  readonly diff: (
    target: WorkspaceTarget,
    onlyPath?: string,
  ) => Effect.Effect<
    {
      readonly files: ReadonlyArray<{ readonly path: string; readonly status: string }>;
      readonly patch: string;
      readonly onlyPath?: string;
    },
    HostExecFailed
  >;
  readonly acquireWorktree: (args: {
    readonly projectId: string;
    readonly hostId: string;
    readonly label: string;
    readonly baseBranch?: string;
  }) => Effect.Effect<WorktreeLease, WorktreeFailed, Scope.Scope>;
  readonly spillToThreadStorage: (args: {
    readonly originThreadId: string;
    readonly runId: string;
    readonly content: string;
  }) => Effect.Effect<string, HostExecFailed>;
}

export class WorkspaceHost extends Context.Service<WorkspaceHost, WorkspaceHostInterface>()(
  '@bb-codemode/WorkspaceHost',
) {}

export interface SynthRequest {
  readonly originThreadId: string;
  readonly projectId: string | null;
  readonly environmentId: string | null;
  readonly runId: string;
  readonly label: string;
  readonly prompt: string;
  readonly system?: string;
  readonly input?: JsonValue;
  readonly schema: Record<string, unknown> | null;
  readonly model?: string;
  readonly maxTokens?: number;
  readonly timeoutMs?: number;
  /** Called immediately after a Tier-2 hidden synth thread spawns so the ledger tracks it before completion. */
  readonly onThreadSpawned?: (threadId: string) => Effect.Effect<void>;
}

export interface SynthInterface {
  readonly complete: (
    request: SynthRequest,
  ) => Effect.Effect<JsonValue | string, SynthUnavailable | SynthToolUse | SchemaInvalid | WorkerFailed>;
}

export class Synth extends Context.Service<Synth, SynthInterface>()(
  '@bb-codemode/Synth',
) {}

export interface McpCallContext {
  readonly originThreadId: string;
  readonly onView?: (view: View) => void;
  readonly projectId: string | null;
}

export interface McpBridgeInterface {
  readonly search: (args: McpCallContext & {
    readonly query?: string;
    readonly namespace?: string;
    readonly limit?: number;
  }) => Effect.Effect<JsonValue, ExecutorBridgeError>;
  readonly describe: (args: McpCallContext & {
    readonly paths: ReadonlyArray<string>;
  }) => Effect.Effect<JsonValue, ExecutorBridgeError>;
  readonly call: (args: McpCallContext & {
    readonly path: string;
    readonly input: JsonValue;
  }) => Effect.Effect<JsonValue, ExecutorBridgeError>;
  readonly execute: (args: McpCallContext & {
    readonly code: string;
  }) => Effect.Effect<JsonValue, ExecutorBridgeError>;
}

export class McpBridge extends Context.Service<McpBridge, McpBridgeInterface>()(
  '@bb-codemode/McpBridge',
) {}

export type TerminalRunStatus = Exclude<RunStatus, 'running'>;

/** Non-terminal run progress. Terminal transitions go through `finishRun`. */
export interface RunProgressPatch {
  readonly updatedAt: number;
  readonly phase?: string | null;
  readonly backgrounded?: boolean;
}

export interface RunFinish {
  readonly status: TerminalRunStatus;
  readonly finishedAt: number;
  readonly updatedAt: number;
  readonly error: string | null;
  readonly returnBytes?: number | null;
  readonly spilledPath?: string | null;
}

/** A worktree environment a run created. Recorded before use so crash recovery can delete it. */
export interface WorktreeRecord {
  readonly environmentId: string;
  readonly runId: string;
  readonly branch: string;
  readonly createdAt: number;
}

export interface LedgerInterface {
  readonly createRun: (run: RunView) => Effect.Effect<void>;
  readonly updateRun: (runId: string, patch: RunProgressPatch) => Effect.Effect<void>;
  /** Terminal status and result commit in one transaction. */
  readonly finishRun: (runId: string, finish: RunFinish, resultJson: string | null) => Effect.Effect<void>;
  /** Appends a log line without touching `updatedAt`, so log signals stay coalesced. */
  readonly appendLog: (runId: string, line: string) => Effect.Effect<void>;
  readonly upsertCall: (runId: string, call: CallView) => Effect.Effect<void>;
  /** Call row, optional journal entry and run `updatedAt` commit in one transaction. */
  readonly settleCall: (
    runId: string,
    call: CallView,
    journalEntry: JournalEntryRecord | null,
    updatedAt: number,
  ) => Effect.Effect<void>;
  readonly getRun: (runId: string) => Effect.Effect<RunView | null>;
  readonly listRunsForThread: (threadId: string) => Effect.Effect<ReadonlyArray<RunSummary>>;
  readonly listRunningRuns: () => Effect.Effect<ReadonlyArray<RunView>>;
  readonly recordJournalEntry: (entry: JournalEntryRecord) => Effect.Effect<void>;
  readonly listJournalEntries: (runId: string) => Effect.Effect<ReadonlyArray<JournalEntryRecord>>;
  readonly recordWorktree: (record: WorktreeRecord) => Effect.Effect<void>;
  readonly deleteWorktreeRecord: (environmentId: string) => Effect.Effect<void>;
  readonly listWorktreesForRun: (runId: string) => Effect.Effect<ReadonlyArray<WorktreeRecord>>;
  readonly listAllWorktrees: () => Effect.Effect<ReadonlyArray<WorktreeRecord>>;
}

export class Ledger extends Context.Service<Ledger, LedgerInterface>()(
  '@bb-codemode/Ledger',
) {}
