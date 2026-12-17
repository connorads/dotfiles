import { Context, type Effect, type Scope } from 'effect';
import type { CallView, JournalEntryRecord, PermissionMode, RunSummary, RunView } from '../contracts.ts';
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
  readonly depth: number;
  readonly sessionOptions?: Record<string, unknown>;
  readonly pluginSubmission?: Record<string, unknown>;
  readonly keepOpen: boolean;
  readonly timeoutMs?: number;
  readonly onSpawned?: (threadId: string) => Effect.Effect<void>;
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
  readonly spawnAndWait: (
    request: SpawnWorkerRequest,
  ) => Effect.Effect<WorkerTurnResult, WorkerFailed | SchemaInvalid | PermissionEscalation>;
  readonly sendAndWait: (args: {
    readonly threadId: string;
    readonly runId: string;
    readonly callId: string;
    readonly prompt: string;
    readonly schema: Record<string, unknown> | null;
    readonly timeoutMs?: number;
  }) => Effect.Effect<WorkerTurnResult, WorkerFailed | SchemaInvalid>;
  readonly stopAndArchive: (threadId: string) => Effect.Effect<void>;
  readonly checkRetryDecision: (threadId: string) => Effect.Effect<RetryDecision>;
  readonly notifyOrigin: (args: {
    readonly threadId: string;
    readonly message: string;
  }) => Effect.Effect<string | null>;
  readonly cancelQueuedNotification?: (args: {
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
  ) => Effect.Effect<
    { readonly files: ReadonlyArray<{ readonly path: string; readonly status: string }>; readonly patch: string },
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
}

export interface SynthInterface {
  readonly complete: (
    request: SynthRequest,
  ) => Effect.Effect<JsonValue | string, SynthUnavailable | SynthToolUse | SchemaInvalid | WorkerFailed>;
}

export class Synth extends Context.Service<Synth, SynthInterface>()(
  '@bb-codemode/Synth',
) {}

export interface McpBridgeInterface {
  readonly search: (args: {
    readonly originThreadId: string;
    readonly projectId: string | null;
    readonly query?: string;
    readonly namespace?: string;
    readonly limit?: number;
  }) => Effect.Effect<JsonValue, ExecutorBridgeError>;
  readonly describe: (args: {
    readonly originThreadId: string;
    readonly projectId: string | null;
    readonly paths: ReadonlyArray<string>;
  }) => Effect.Effect<JsonValue, ExecutorBridgeError>;
  readonly call: (args: {
    readonly originThreadId: string;
    readonly projectId: string | null;
    readonly path: string;
    readonly input: JsonValue;
  }) => Effect.Effect<JsonValue, ExecutorBridgeError>;
  readonly execute: (args: {
    readonly originThreadId: string;
    readonly projectId: string | null;
    readonly code: string;
  }) => Effect.Effect<JsonValue, ExecutorBridgeError>;
}

export class McpBridge extends Context.Service<McpBridge, McpBridgeInterface>()(
  '@bb-codemode/McpBridge',
) {}

export interface LedgerInterface {
  readonly createRun: (run: RunView) => Effect.Effect<void>;
  readonly updateRun: (
    runId: string,
    patch: Partial<Pick<RunView, 'status' | 'phase' | 'backgrounded' | 'updatedAt' | 'finishedAt' | 'returnBytes' | 'spilledPath' | 'error' | 'resultJson'>>,
  ) => Effect.Effect<void>;
  readonly appendLog: (runId: string, line: string) => Effect.Effect<void>;
  readonly upsertCall: (runId: string, call: CallView) => Effect.Effect<void>;
  readonly getRun: (runId: string) => Effect.Effect<RunView | null>;
  readonly listRunsForThread: (threadId: string) => Effect.Effect<ReadonlyArray<RunSummary>>;
  readonly listRunningRuns: () => Effect.Effect<ReadonlyArray<RunView>>;
  readonly recordJournalEntry?: (entry: JournalEntryRecord) => Effect.Effect<void>;
  readonly listJournalEntries?: (runId: string) => Effect.Effect<ReadonlyArray<JournalEntryRecord>>;
}

export class Ledger extends Context.Service<Ledger, LedgerInterface>()(
  '@bb-codemode/Ledger',
) {}
