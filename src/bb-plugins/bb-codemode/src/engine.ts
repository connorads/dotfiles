import { randomUUID } from 'node:crypto';
import {
  Cause,
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  FiberMap,
  FiberSet,
  Layer,
  Option,
  Ref,
  Scope,
  Semaphore,
} from 'effect';
import {
  type CallDurability,
  type CallKind,
  type CallView,
  type JournalEntryRecord,
  type PermissionMode,
  RUN_DIRECTIVE,
  type RunView,
} from '../contracts.ts';
import {
  auditOwnershipDiff,
  type BreakerState,
  checkOwnershipConflict,
  clampPermissionMode,
  DEFAULT_RETURN_BUDGET_BYTES,
  enforceReturnBudget,
  extractInputBlocks,
  initialRunMachineState,
  isBreakerOpen,
  type OwnershipCheck,
  parseModelSpec,
  recordRateLimit,
  reduceRunMachine,
  type RunMachineCall,
  type RunMachineState,
  truncateUtf8,
  utf8ByteLength,
} from './core.ts';
import {
  BreakerOpen,
  HostExecFailed,
  OwnershipConflict,
  PermissionEscalation,
  SchemaInvalid,
  ScriptExecutionError,
  WorkerFailed,
  WorktreeFailed,
} from './errors.ts';
import {
  checkJournalResumeSafety,
  createReplayPlanner,
  formatHistoryPage,
  hashCallArgs,
  type HistoryPage,
  mergeAncestorJournals,
  type ReplayPlanner,
} from './journal.ts';
import {
  type JsonValue,
  Ledger,
  type LedgerInterface,
  McpBridge,
  type McpBridgeInterface,
  type ResolvedExecutionDefaults,
  Synth,
  type SynthInterface,
  Workers,
  type WorkersInterface,
  WorkspaceHost,
  type WorkspaceHostInterface,
  type WorkspaceTarget,
  type WorktreeLease,
} from './ports.ts';
import {
  formatHostError,
  runSandbox,
  type SandboxHostBindings,
  type SandboxSessionHandle,
} from './sandbox.ts';
import {
  type CompiledStructuredSchema,
  compileStructuredSchema,
  ownsPatternsSchema,
  StructuredSchemaCompileError,
  type WorkerIsolation,
  workerIsolationSchema,
} from './schema.ts';
import {
  extractWorkflowMeta,
  resolveScriptPaths,
  type ScriptMeta,
  validateScriptSource,
} from './scripts.ts';

export const DEFAULT_MAX_CONCURRENCY = 6;
export const DEFAULT_DEPTH_LIMIT = 2;
export const DEFAULT_WAIT_MS = 60_000;
export const MAX_WAIT_MS = 120_000;
export const MAX_WORKFLOW_NESTING_DEPTH = 1;
export const MAX_CONCURRENT_LLM_CALLS = 8;
export const MAX_CONCURRENT_EXEC_CALLS = 4;
export const MAX_LOG_LINE_BYTES = 4096;
export const MAX_LOG_LINES = 1000;
export const MAX_RESUME_CHAIN_LENGTH = 64;

export interface EngineConfigValue {
  readonly aliases?: Readonly<Record<string, string>>;
  readonly maxConcurrency?: number;
  readonly returnBudgetBytes?: number;
  readonly depthLimit?: number;
  readonly defaultWaitMs?: number;
  readonly maxWaitMs?: number;
  readonly defaultSynthModel?: string;
  readonly maxTurnCpuMs?: number;
  readonly onRunChanged?: (runId: string) => void;
  readonly loadConfig?: () => Promise<Partial<EngineConfigValue>>;
}

export class EngineConfig extends Context.Service<EngineConfig, EngineConfigValue>()(
  '@bb-codemode/EngineConfig',
) {}

export const defaultEngineConfig: EngineConfigValue = {
  aliases: {},
  maxConcurrency: DEFAULT_MAX_CONCURRENCY,
  returnBudgetBytes: DEFAULT_RETURN_BUDGET_BYTES,
  depthLimit: DEFAULT_DEPTH_LIMIT,
  defaultWaitMs: DEFAULT_WAIT_MS,
  maxWaitMs: MAX_WAIT_MS,
};

export const defaultEngineConfigLayer = Layer.succeed(EngineConfig, defaultEngineConfig);

export interface StartRunInput {
  readonly runId?: string;
  readonly originThreadId: string;
  readonly code?: string;
  readonly name?: string;
  readonly scriptPath?: string;
  readonly resumeRunId?: string;
  readonly label?: string;
  readonly args?: JsonValue;
  readonly inputs?: Readonly<Record<string, JsonValue>>;
  readonly waitMs?: number;
  readonly background?: boolean;
  readonly timeoutMs?: number;
  /** Code Mode depth of the origin thread: 0 for a user thread, `n` for a worker spawned at depth `n`. */
  readonly depth: number;
}

export interface ValidateScriptInput {
  readonly originThreadId?: string;
  readonly code?: string;
  readonly name?: string;
  readonly scriptPath?: string;
}

export interface ValidateScriptResult {
  readonly valid: boolean;
  readonly bytes: number;
  readonly meta: ScriptMeta | null;
  readonly errors: string[];
  readonly resolvedPath: string | null;
}

export interface GetHistoryInput {
  readonly runId: string;
  readonly cursor?: number;
  readonly limit?: number;
}

export type StartRunOutcome =
  | {
      readonly mode: 'inline';
      readonly runId: string;
      readonly value: JsonValue;
      readonly bytes: number;
      readonly spilledPath: string | null;
      readonly preview?: string;
      readonly hint?: string;
      readonly directive: string;
    }
  | {
      readonly mode: 'background';
      readonly runId: string;
      readonly directive: string;
    };

export interface Interface {
  readonly startRun: (input: StartRunInput) => Effect.Effect<StartRunOutcome, ScriptExecutionError>;
  readonly stopRun: (runId: string) => Effect.Effect<boolean>;
  readonly reconcileOnBoot: () => Effect.Effect<number>;
  readonly validateScript: (
    input: ValidateScriptInput,
  ) => Effect.Effect<ValidateScriptResult, ScriptExecutionError>;
  readonly getHistory: (args: GetHistoryInput) => Effect.Effect<HistoryPage | null>;
  readonly acknowledgeRun: (args: {
    readonly runId: string;
    readonly readerThreadId: string;
  }) => Effect.Effect<void>;
}

export class Service extends Context.Service<Service, Interface>()('@bb-codemode/Engine') {}

type CompletedRunResult =
  | {
      readonly ok: true;
      readonly value: JsonValue;
      readonly resultJson: string | null;
      readonly bytes: number;
      readonly spilledPath: string | null;
      readonly preview?: string;
      readonly hint?: string;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly stopped: boolean;
    };

interface ActiveOwnershipClaim {
  readonly claimId: string;
  readonly ownerLabel: string;
  readonly owns: ReadonlyArray<string>;
}

interface NormalizedWorkerOptions {
  readonly prompt: string;
  readonly label: string;
  readonly model?: string;
  readonly providerId?: string;
  readonly reasoningLevel?: string;
  readonly permissionMode?: PermissionMode;
  readonly isolation: WorkerIsolation;
  readonly baseBranch?: string;
  readonly owns: ReadonlyArray<string>;
  readonly schema: Record<string, unknown> | null;
  readonly timeoutMs?: number;
}

interface ResolvedWorkerTarget {
  readonly providerId: string;
  readonly model: string;
  readonly reasoningLevel: string | null;
  readonly permissionMode: PermissionMode;
  readonly clampedFull: boolean;
}

interface DispatchCallSpec {
  readonly kind: CallKind;
  readonly durability: CallDurability;
  readonly label: string;
  readonly argsHash?: string;
  readonly inputJson?: string | null;
  readonly providerId?: string | null;
  readonly model?: string | null;
  readonly reasoningLevel?: string | null;
  readonly threadId?: string | null;
  readonly worktreeBranch?: string | null;
  readonly clampedFull?: boolean;
}

type CallStateEvent =
  | { readonly type: 'settle' }
  | { readonly type: 'fail'; readonly error: string }
  | { readonly type: 'retrying'; readonly reason: string }
  | { readonly type: 'cancel' };

type RunHostPromise = <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;

interface EngineDeps {
  readonly workers: WorkersInterface;
  readonly workspaceHost: WorkspaceHostInterface;
  readonly synth: SynthInterface;
  readonly mcpBridge: McpBridgeInterface;
  readonly ledger: LedgerInterface;
  readonly config: EngineConfigValue;
  readonly aliases: Readonly<Record<string, string>>;
  readonly maxConcurrency: number;
  readonly returnBudgetBytes: number;
  readonly depthLimit: number;
  readonly defaultWaitMs: number;
  readonly maxWaitMs: number;
  readonly activeRuns: FiberMap.FiberMap<string>;
  readonly breakerRef: Ref.Ref<BreakerState>;
  readonly stopFlagsRef: Ref.Ref<ReadonlyMap<string, Ref.Ref<boolean>>>;
  readonly queuedNotificationsRef: Ref.Ref<
    ReadonlyMap<string, { readonly threadId: string; readonly queuedMessageId: string }>
  >;
  readonly acknowledgedRunsRef: Ref.Ref<ReadonlySet<string>>;
  readonly notifyChanged: (runId: string) => void;
}

interface RunContext {
  readonly deps: EngineDeps;
  readonly runId: string;
  readonly directive: string;
  readonly label: string;
  readonly originThreadId: string;
  readonly depth: number;
  readonly defaults: ResolvedExecutionDefaults;
  readonly originTarget: WorkspaceTarget | null;
  readonly machineRef: Ref.Ref<RunMachineState>;
  readonly callsRef: Ref.Ref<ReadonlyMap<number, CallView>>;
  readonly journalRef: Ref.Ref<ReadonlyMap<number, JournalEntryRecord>>;
  readonly replayPlanner: ReplayPlanner | null;
  readonly seqRef: Ref.Ref<number>;
  readonly phaseBox: { current: string | null };
  readonly phaseRef: Ref.Ref<string | null>;
  readonly activeClaimsRef: Ref.Ref<ReadonlyArray<ActiveOwnershipClaim>>;
  readonly backgroundedRef: Ref.Ref<boolean>;
  readonly notifiedRef: Ref.Ref<boolean>;
  readonly stoppedRef: Ref.Ref<boolean>;
  readonly completionDeferred: Deferred.Deferred<CompletedRunResult>;
  readonly agentSemaphore: Semaphore.Semaphore;
  readonly llmSemaphore: Semaphore.Semaphore;
  readonly execSemaphore: Semaphore.Semaphore;
  /** Lines accepted by `log()` so far. Counted synchronously so dropped lines never queue. */
  readonly logBox: { lines: number };
}

interface RunScopes {
  readonly worktreesScope: Scope.Closeable;
  readonly sessionsScope: Scope.Closeable;
}

interface SessionHandleContext {
  readonly ctx: RunContext;
  readonly opts: NormalizedWorkerOptions;
  readonly resolved: ResolvedWorkerTarget;
  readonly lease: WorktreeLease | null;
  readonly sessionTarget: WorkspaceTarget;
  readonly threadId: string;
  readonly closedRef: Ref.Ref<boolean>;
  /** Shared teardown. Concurrent `close()` callers all wait for the same completion. */
  readonly close: Effect.Effect<void>;
  readonly runHostPromise: RunHostPromise;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asOptionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asPermissionMode(value: unknown): PermissionMode | undefined {
  if (value === 'accept-edits' || value === 'auto' || value === 'full') {
    return value;
  }
  return undefined;
}

function asStringArray(value: unknown): ReadonlyArray<string> {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

export function isJsonValue(value: unknown): value is JsonValue {
  if (value === null) return true;
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return true;
    case 'number':
      return Number.isFinite(value);
    case 'object':
      return Array.isArray(value) ? value.every(isJsonValue) : Object.values(value).every(isJsonValue);
    default:
      return false;
  }
}

function parseExecOpts(
  execOpts: unknown,
):
  | { readonly cwd?: string; readonly timeoutMs?: number; readonly maxOutputBytes?: number }
  | undefined {
  if (!isPlainRecord(execOpts)) {
    return undefined;
  }
  const cwd = asOptionalString(execOpts['cwd']);
  const timeoutMs = asOptionalNumber(execOpts['timeoutMs']);
  const maxOutputBytes = asOptionalNumber(execOpts['maxOutputBytes']);
  return {
    ...(cwd !== undefined ? { cwd } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(maxOutputBytes !== undefined ? { maxOutputBytes } : {}),
  };
}

function optionError(fn: string, reason: string): ScriptExecutionError {
  return new ScriptExecutionError({ reason: `${fn}(): ${reason}` });
}

function describeValue(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Splits `(prompt, opts)` and `({ prompt, ...opts })` call forms. */
function splitPromptAndOptions(
  first: unknown,
  second: unknown,
): { readonly prompt: string; readonly opts: Record<string, unknown> } {
  if (typeof first === 'string') {
    return { prompt: first, opts: isPlainRecord(second) ? second : {} };
  }
  if (isPlainRecord(first)) {
    return { prompt: typeof first['prompt'] === 'string' ? first['prompt'] : '', opts: first };
  }
  return { prompt: '', opts: {} };
}

function decodeIsolation(fn: string, raw: unknown): Effect.Effect<WorkerIsolation, ScriptExecutionError> {
  if (raw === undefined) return Effect.succeed('shared');
  const parsed = workerIsolationSchema.safeParse(raw);
  return parsed.success
    ? Effect.succeed(parsed.data)
    : Effect.fail(optionError(fn, `isolation must be "shared" or "worktree", got ${describeValue(raw)}.`));
}

function decodeOwns(fn: string, raw: unknown): Effect.Effect<ReadonlyArray<string>, ScriptExecutionError> {
  if (raw === undefined) return Effect.succeed([]);
  const parsed = ownsPatternsSchema.safeParse(raw);
  return parsed.success
    ? Effect.succeed(parsed.data)
    : Effect.fail(optionError(fn, `owns must be an array of non-empty glob strings, got ${describeValue(raw)}.`));
}

function decodePermissionMode(
  fn: string,
  raw: unknown,
): Effect.Effect<PermissionMode | undefined, ScriptExecutionError> {
  if (raw === undefined) return Effect.succeed(undefined);
  const mode = asPermissionMode(raw);
  return mode !== undefined
    ? Effect.succeed(mode)
    : Effect.fail(optionError(fn, `permissionMode must be "accept-edits", "auto" or "full", got ${describeValue(raw)}.`));
}

function decodeSchemaOption(
  fn: string,
  raw: unknown,
): Effect.Effect<Record<string, unknown> | null, ScriptExecutionError> {
  if (raw === undefined || raw === null) return Effect.succeed(null);
  return isPlainRecord(raw)
    ? Effect.succeed(raw)
    : Effect.fail(optionError(fn, `schema must be a JSON Schema object, got ${describeValue(raw)}.`));
}

function normalizeWorkerOptions(
  first: unknown,
  second: unknown,
  fn: 'agent' | 'session',
): Effect.Effect<NormalizedWorkerOptions, ScriptExecutionError> {
  return Effect.gen(function* () {
    const { prompt, opts } = splitPromptAndOptions(first, second);
    const label = asOptionalString(opts['label']) ?? fn;
    const model = asOptionalString(opts['model']);
    const providerId = asOptionalString(opts['providerId']) ?? asOptionalString(opts['provider']);
    const reasoningLevel =
      asOptionalString(opts['reasoningLevel']) ?? asOptionalString(opts['reasoning']);
    const permissionMode = yield* decodePermissionMode(fn, opts['permissionMode']);
    const isolation = yield* decodeIsolation(fn, opts['isolation']);
    const baseBranch = asOptionalString(opts['baseBranch']);
    const owns = yield* decodeOwns(fn, opts['owns']);
    const schema = yield* decodeSchemaOption(fn, opts['schema']);
    const timeoutMs = asOptionalNumber(opts['timeoutMs']);

    return {
      prompt,
      label,
      ...(model !== undefined ? { model } : {}),
      ...(providerId !== undefined ? { providerId } : {}),
      ...(reasoningLevel !== undefined ? { reasoningLevel } : {}),
      ...(permissionMode !== undefined ? { permissionMode } : {}),
      isolation,
      ...(baseBranch !== undefined ? { baseBranch } : {}),
      owns,
      schema,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    };
  });
}

interface NormalizedLlmOptions {
  readonly prompt: string;
  readonly label: string;
  readonly system?: string;
  readonly input?: JsonValue;
  readonly schema: Record<string, unknown> | null;
  readonly model?: string;
  readonly maxTokens?: number;
}

function normalizeLlmOptions(
  first: unknown,
  second: unknown,
): Effect.Effect<NormalizedLlmOptions, ScriptExecutionError> {
  return Effect.gen(function* () {
    const { prompt, opts } = splitPromptAndOptions(first, second);
    const label = asOptionalString(opts['label']) ?? 'llm';
    const system = asOptionalString(opts['system']);
    const schema = yield* decodeSchemaOption('llm', opts['schema']);
    const model = asOptionalString(opts['model']);
    const rawMaxTokens = opts['maxTokens'];
    if (rawMaxTokens !== undefined && !(Number.isInteger(rawMaxTokens) && typeof rawMaxTokens === 'number' && rawMaxTokens > 0)) {
      return yield* optionError('llm', `maxTokens must be a positive integer, got ${describeValue(rawMaxTokens)}.`);
    }
    const maxTokens = typeof rawMaxTokens === 'number' ? rawMaxTokens : undefined;
    const rawInput = opts['input'];
    if (rawInput !== undefined && !isJsonValue(rawInput)) {
      return yield* optionError('llm', 'input must be a JSON value.');
    }

    return {
      prompt,
      label,
      ...(system !== undefined ? { system } : {}),
      ...(rawInput !== undefined ? { input: rawInput } : {}),
      schema,
      ...(model !== undefined ? { model } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
    };
  });
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function extractOriginTarget(defaults: ResolvedExecutionDefaults): WorkspaceTarget | null {
  if (
    defaults.hostId !== null &&
    defaults.rootPath !== null &&
    defaults.environmentId !== null
  ) {
    return {
      hostId: defaults.hostId,
      rootPath: defaults.rootPath,
      environmentId: defaults.environmentId,
    };
  }
  return null;
}

function runViewToMachineState(run: RunView): RunMachineState {
  const calls: ReadonlyArray<RunMachineCall> = run.calls.map((call) => ({
    seq: call.seq,
    label: call.label,
    durability: call.durability,
    status: call.status,
    attempts: call.status === 'retrying' ? 2 : 1,
    startedAt: call.startedAt,
    finishedAt: call.finishedAt,
    error: call.error,
  }));
  return {
    runId: run.id,
    status: run.status,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    error: run.error,
    calls,
  };
}

function compileSchemaOrFail(
  label: string,
  rawSchema: Record<string, unknown> | null,
): Effect.Effect<CompiledStructuredSchema | null, SchemaInvalid> {
  if (rawSchema === null) {
    return Effect.succeed(null);
  }
  return Effect.try({
    try: () => compileStructuredSchema(rawSchema),
    catch: (cause) =>
      new SchemaInvalid({
        label,
        issues: [
          cause instanceof StructuredSchemaCompileError
            ? cause.message
            : formatHostError(cause).message,
        ],
        lastOutput: '',
      }),
  });
}

const BG_INLINE_NOTIFY_MAX_BYTES = 4096;

function formatBackgroundSuccessMessage(
  ctx: RunContext,
  outcome: Extract<CompletedRunResult, { readonly ok: true }>,
): string {
  if (outcome.spilledPath !== null) {
    const preview = outcome.preview ? `\nPreview:\n${outcome.preview}` : '';
    return `Code Mode run "${ctx.label}" (${ctx.runId}) finished (${outcome.bytes} B; spilled to ${outcome.spilledPath}).${preview}\n${ctx.directive}`;
  }
  const raw = outcome.resultJson;
  if (raw === null) {
    return `Code Mode run "${ctx.label}" (${ctx.runId}) finished (${outcome.bytes} B).\n${ctx.directive}`;
  }
  const inlineBody =
    Buffer.byteLength(raw, 'utf8') <= BG_INLINE_NOTIFY_MAX_BYTES
      ? `\nResult:\n${raw}`
      : `\nResult (${outcome.bytes} B; fetch full result with bb_code action="status" runId="${ctx.runId}"):\n${raw.slice(0, 2000)}...`;
  return `Code Mode run "${ctx.label}" (${ctx.runId}) finished (${outcome.bytes} B).${inlineBody}\n${ctx.directive}`;
}

const MAX_TRACKED_NOTIFICATIONS = 256;

function setBoundedMap<K, V>(map: ReadonlyMap<K, V>, key: K, value: V): ReadonlyMap<K, V> {
  const next = new Map(map);
  next.delete(key);
  next.set(key, value);
  while (next.size > MAX_TRACKED_NOTIFICATIONS) {
    const oldest = next.keys().next().value;
    if (oldest === undefined) break;
    next.delete(oldest);
  }
  return next;
}

function addBoundedSet<V>(set: ReadonlySet<V>, value: V): ReadonlySet<V> {
  const next = new Set(set);
  next.delete(value);
  next.add(value);
  while (next.size > MAX_TRACKED_NOTIFICATIONS) {
    const oldest = next.values().next().value;
    if (oldest === undefined) break;
    next.delete(oldest);
  }
  return next;
}

function deleteQueuedNotificationIfPresent(
  deps: EngineDeps,
  runId: string,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const pending = yield* Ref.modify(deps.queuedNotificationsRef, (map) => {
      const entry = map.get(runId);
      if (entry === undefined) return [null, map] as const;
      const next = new Map(map);
      next.delete(runId);
      return [entry, next] as const;
    });
    if (pending !== null) {
      yield* deps.workers.cancelQueuedNotification(pending);
    }
  });
}

function formatBackgroundInterruptedMessage(args: {
  readonly runId: string;
  readonly label: string;
  readonly reason: string;
  readonly hasUnknownMutations: boolean;
  readonly directive: string;
}): string {
  const hint = args.hasUnknownMutations
    ? 'Some in-flight mutations have unknown outcome; inspect status before retrying.'
    : `Resume cached progress with resumeRunId "${args.runId}".`;
  return `Code Mode run "${args.label}" (${args.runId}) was interrupted: ${args.reason}. ${hint}\n${args.directive}`;
}

function sendBackgroundSummaryOnce(
  ctx: RunContext,
  outcome: CompletedRunResult,
  messageOverride?: string,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const already = yield* Ref.getAndSet(ctx.notifiedRef, true);
    if (already) return;
    const acknowledgedBefore = (yield* Ref.get(ctx.deps.acknowledgedRunsRef)).has(ctx.runId);
    if (acknowledgedBefore) return;
    const message =
      messageOverride ??
      (outcome.ok
        ? formatBackgroundSuccessMessage(ctx, outcome)
        : `Code Mode run "${ctx.label}" (${ctx.runId}) failed: ${outcome.reason}\n${ctx.directive}`);
    const queuedMessageId = yield* ctx.deps.workers.notifyOrigin({
      threadId: ctx.originThreadId,
      message,
    });
    if (queuedMessageId !== null) {
      yield* Ref.update(ctx.deps.queuedNotificationsRef, (map) =>
        setBoundedMap(map, ctx.runId, { threadId: ctx.originThreadId, queuedMessageId }),
      );
      const acknowledgedDuringFlight = (yield* Ref.get(ctx.deps.acknowledgedRunsRef)).has(ctx.runId);
      if (acknowledgedDuringFlight) {
        yield* deleteQueuedNotificationIfPresent(ctx.deps, ctx.runId);
      }
    }
  });
}

const MAX_JOURNAL_INPUT_BYTES = 8192;
const MAX_CALL_LABEL_DETAIL_CHARS = 72;

function formatCallLabel(prefix: string, detail: string | undefined, maxLen = MAX_CALL_LABEL_DETAIL_CHARS): string {
  if (detail === undefined) return prefix;
  const compact = detail.trim().replace(/\s+/g, ' ');
  if (compact.length === 0) return prefix;
  const clipped = compact.length > maxLen ? `${compact.slice(0, maxLen - 1)}…` : compact;
  return `${prefix}: ${clipped}`;
}

function serializeJournalInput(value: unknown, maxBytes = MAX_JOURNAL_INPUT_BYTES): string | null {
  try {
    const raw = JSON.stringify(value === undefined ? null : value);
    if (raw === undefined) return null;
    const bytes = utf8ByteLength(raw);
    if (bytes <= maxBytes) return raw;
    const previewBudget = Math.max(256, maxBytes - 128);
    return JSON.stringify({
      _truncated: true,
      bytes,
      preview: truncateUtf8(raw, previewBudget),
    });
  } catch {
    return null;
  }
}

function serializeJournalResult(value: unknown): string {
  try {
    return JSON.stringify(value === undefined ? null : value) ?? 'null';
  } catch {
    return 'null';
  }
}

function parseJournalResult(resultJson: string | null): unknown {
  if (resultJson === null) {
    return null;
  }
  const parsed: unknown = JSON.parse(resultJson);
  return parsed;
}

type JournalPatch = Partial<Pick<JournalEntryRecord, 'status' | 'resultJson' | 'error' | 'threadId'>>;

/** One call transition. The call row, its journal entry and run `updatedAt` commit together. */
interface CallUpdate {
  readonly call: Partial<CallView>;
  readonly event?: CallStateEvent;
  readonly journal?: JournalPatch;
}

function reduceCallEvent(state: RunMachineState, seq: number, event: CallStateEvent, at: number): RunMachineState {
  switch (event.type) {
    case 'settle':
      return reduceRunMachine(state, { type: 'settle', seq, at });
    case 'fail':
      return reduceRunMachine(state, { type: 'fail', seq, at, error: event.error });
    case 'retrying':
      return reduceRunMachine(state, { type: 'retrying', seq, at, reason: event.reason });
    case 'cancel':
      return reduceRunMachine(state, { type: 'cancel', seq, at });
  }
}

function patchMapEntry<K, V>(
  ref: Ref.Ref<ReadonlyMap<K, V>>,
  key: K,
  patch: (current: V) => V,
): Effect.Effect<V | null> {
  return Ref.modify(ref, (map) => {
    const existing = map.get(key);
    if (existing === undefined) {
      return [null, map] as const;
    }
    const next = patch(existing);
    const nextMap = new Map(map);
    nextMap.set(key, next);
    return [next, nextMap] as const;
  });
}

function updateCallState(ctx: RunContext, seq: number, update: CallUpdate): Effect.Effect<void> {
  return Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const event = update.event;
    if (event !== undefined) {
      yield* Ref.update(ctx.machineRef, (state) => reduceCallEvent(state, seq, event, now));
    }
    const call = yield* patchMapEntry(ctx.callsRef, seq, (existing) => ({ ...existing, ...update.call }));
    const journalPatch = update.journal;
    const journal =
      journalPatch === undefined
        ? null
        : yield* patchMapEntry(ctx.journalRef, seq, (existing) => ({ ...existing, ...journalPatch, updatedAt: now }));
    if (call !== null) {
      yield* ctx.deps.ledger.settleCall(ctx.runId, call, journal, now);
      ctx.deps.notifyChanged(ctx.runId);
    } else if (journal !== null) {
      yield* ctx.deps.ledger.recordJournalEntry(journal);
    }
  });
}

/** Sweeps calls the run machine settled at run end, writing each call with its journal entry. */
function syncSweptCallsToLedger(
  ctx: RunContext,
  nextMachine: RunMachineState,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    for (const mc of nextMachine.calls) {
      const calls = yield* Ref.get(ctx.callsRef);
      const existing = calls.get(mc.seq);
      if (existing === undefined) continue;
      const callChanged =
        existing.status !== mc.status || existing.finishedAt !== mc.finishedAt || existing.error !== mc.error;
      const entry = (yield* Ref.get(ctx.journalRef)).get(mc.seq);
      const journalChanged =
        entry !== undefined &&
        (entry.status === 'running' || entry.status === 'retrying') &&
        (entry.status !== mc.status || entry.error !== mc.error);
      if (!callChanged && !journalChanged) continue;
      yield* updateCallState(ctx, mc.seq, {
        call: { status: mc.status, finishedAt: mc.finishedAt, error: mc.error },
        ...(journalChanged ? { journal: { status: mc.status, error: mc.error } } : {}),
      });
    }
  });
}

function allocateCallSeq(ctx: RunContext): Effect.Effect<number> {
  return Ref.updateAndGet(ctx.seqRef, (n) => n + 1);
}

function newCallView(ctx: RunContext, seq: number, spec: DispatchCallSpec, now: number): CallView {
  return {
    id: `${ctx.runId}_c${seq}`,
    seq,
    kind: spec.kind,
    durability: spec.durability,
    label: spec.label,
    phase: ctx.phaseBox.current,
    status: 'running',
    providerId: spec.providerId ?? null,
    model: spec.model ?? null,
    reasoningLevel: spec.reasoningLevel ?? null,
    threadId: spec.threadId ?? null,
    worktreeBranch: spec.worktreeBranch ?? null,
    clampedFull: spec.clampedFull ?? false,
    breakerTripped: false,
    startedAt: now,
    finishedAt: null,
    error: null,
    cached: false,
  };
}

/** Records a new call and its journal entry in one ledger transaction. */
function recordNewCall(
  ctx: RunContext,
  call: CallView,
  journalEntry: JournalEntryRecord | null,
  now: number,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    yield* Ref.update(ctx.callsRef, (map) => new Map(map).set(call.seq, call));
    if (journalEntry !== null) {
      yield* Ref.update(ctx.journalRef, (map) => new Map(map).set(journalEntry.seq, journalEntry));
    }
    yield* ctx.deps.ledger.settleCall(ctx.runId, call, journalEntry, now);
    ctx.deps.notifyChanged(ctx.runId);
  });
}

function dispatchCallWithSeq(
  ctx: RunContext,
  seq: number,
  spec: DispatchCallSpec,
): Effect.Effect<CallView> {
  return Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const call = newCallView(ctx, seq, spec, now);
    yield* Ref.update(ctx.machineRef, (state) =>
      reduceRunMachine(state, {
        type: 'dispatch',
        seq,
        label: spec.label,
        durability: spec.durability,
        at: now,
      }),
    );
    const journalEntry: JournalEntryRecord | null =
      spec.argsHash === undefined
        ? null
        : {
            runId: ctx.runId,
            seq,
            kind: spec.kind,
            durability: spec.durability,
            label: spec.label,
            argsHash: spec.argsHash,
            status: 'running',
            inputJson: spec.inputJson ?? null,
            resultJson: null,
            error: null,
            threadId: spec.threadId ?? null,
            createdAt: now,
            updatedAt: now,
          };
    yield* recordNewCall(ctx, call, journalEntry, now);
    return call;
  });
}

interface CachedCallArgs {
  readonly seq: number;
  readonly kind: CallKind;
  readonly durability: CallDurability;
  readonly label: string;
  readonly argsHash: string;
  readonly inputJson?: string | null;
  readonly resultJson: string;
  readonly threadId: string | null;
  readonly providerId?: string | null;
  readonly model?: string | null;
  readonly reasoningLevel?: string | null;
  readonly clampedFull?: boolean;
}

/** Records a call served from the prior journal and returns its parsed result. */
function recordCachedCall(ctx: RunContext, args: CachedCallArgs): Effect.Effect<unknown> {
  return Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const call: CallView = {
      ...newCallView(ctx, args.seq, args, now),
      status: 'succeeded',
      threadId: args.threadId,
      finishedAt: now,
      cached: true,
    };
    yield* Ref.update(ctx.machineRef, (state) => {
      const dispatched = reduceRunMachine(state, {
        type: 'dispatch',
        seq: args.seq,
        label: args.label,
        durability: args.durability,
        at: now,
      });
      return reduceRunMachine(dispatched, { type: 'settle', seq: args.seq, at: now });
    });
    yield* recordNewCall(
      ctx,
      call,
      {
        runId: ctx.runId,
        seq: args.seq,
        kind: args.kind,
        durability: args.durability,
        label: args.label,
        argsHash: args.argsHash,
        status: 'succeeded',
        inputJson: args.inputJson ?? null,
        resultJson: args.resultJson,
        error: null,
        threadId: args.threadId,
        createdAt: now,
        updatedAt: now,
      },
      now,
    );
    return parseJournalResult(args.resultJson);
  });
}

function succeedCall(
  ctx: RunContext,
  seq: number,
  result: unknown,
  threadId?: string | null,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const thread = threadId !== undefined ? { threadId } : {};
    yield* updateCallState(ctx, seq, {
      call: { status: 'succeeded', ...thread, finishedAt: now, error: null },
      event: { type: 'settle' },
      journal: { status: 'succeeded', resultJson: serializeJournalResult(result), error: null, ...thread },
    });
  });
}

function recordSpawnedThread(ctx: RunContext, seq: number, threadId: string): Effect.Effect<void> {
  return updateCallState(ctx, seq, { call: { threadId }, journal: { threadId } });
}

function failCallWithError(ctx: RunContext, seq: number, err: unknown): Effect.Effect<void> {
  return Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const message = formatHostError(err).message;
    const errThreadId = err instanceof WorkerFailed && err.threadId ? err.threadId : undefined;
    const thread = errThreadId !== undefined ? { threadId: errThreadId } : {};
    yield* updateCallState(ctx, seq, {
      call: { status: 'failed', ...thread, finishedAt: now, error: message },
      event: { type: 'fail', error: message },
      journal: { status: 'failed', ...thread, error: message },
    });
  });
}

function interruptCall(
  ctx: RunContext,
  seq: number,
  durability: CallDurability,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const isMutation = durability === 'mutation';
    const status = isMutation ? 'unknown' : 'cancelled';
    const reason = isMutation ? 'Interrupted while mutation was in flight' : 'Call interrupted';
    yield* updateCallState(ctx, seq, {
      call: { status, finishedAt: now, error: reason },
      ...(isMutation ? {} : { event: { type: 'cancel' } }),
      journal: { status, error: reason },
    });
  });
}

function recordFailedWorkerResolution(
  ctx: RunContext,
  args: {
    readonly seq: number;
    readonly argsHash: string;
    readonly kind: 'agent' | 'session';
    readonly opts: NormalizedWorkerOptions;
    readonly lease: WorktreeLease | null;
    readonly err: unknown;
  },
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const failedCall = yield* dispatchCallWithSeq(ctx, args.seq, {
      kind: args.kind,
      durability: 'agent',
      label: args.opts.label,
      argsHash: args.argsHash,
      providerId: args.opts.providerId ?? ctx.defaults.providerId,
      model: args.opts.model ?? ctx.defaults.model,
      worktreeBranch: args.lease?.branchName ?? null,
    });
    yield* failCallWithError(ctx, failedCall.seq, args.err);
  });
}

function acquireOwnershipClaim(
  ctx: RunContext,
  ownerLabel: string,
  owns: ReadonlyArray<string>,
): Effect.Effect<string | null, OwnershipConflict> {
  return Effect.gen(function* () {
    if (owns.length === 0) return null;
    const claimId = `claim_${randomUUID().slice(0, 8)}`;
    const check = yield* Ref.modify(
      ctx.activeClaimsRef,
      (claims): readonly [OwnershipCheck, ReadonlyArray<ActiveOwnershipClaim>] => {
        const result = checkOwnershipConflict(claims, owns);
        if (!result.ok) {
          return [result, claims];
        }
        return [result, [...claims, { claimId, ownerLabel, owns }]];
      },
    );
    if (!check.ok) {
      return yield* new OwnershipConflict({
        requested: [...owns],
        conflicting: check.conflicting,
        ownerLabel: check.ownerLabel,
      });
    }
    return claimId;
  });
}

function releaseOwnershipClaim(ctx: RunContext, claimId: string | null): Effect.Effect<void> {
  return claimId === null
    ? Effect.void
    : Ref.update(ctx.activeClaimsRef, (claims) => claims.filter((c) => c.claimId !== claimId));
}

/** Pre-turn workspace state for the ownership audit. */
interface WorkspaceSnapshot {
  readonly head: string | null;
  /** Per-file patch text against `HEAD`, keyed by path. */
  readonly patches: ReadonlyMap<string, string>;
}

const EMPTY_SNAPSHOT: WorkspaceSnapshot = { head: null, patches: new Map() };
const GIT_SHA_PATTERN = /^[0-9a-f]{7,64}$/;
const AUDIT_EXEC_TIMEOUT_MS = 15_000;

/** Splits a unified diff into per-file sections keyed by the post-image path. */
function splitPatchByFile(patch: string): ReadonlyMap<string, string> {
  const sections = new Map<string, string>();
  const headers = [...patch.matchAll(/^diff --git a\/.+? b\/(.+)$/gm)];
  headers.forEach((header, index) => {
    const path = header[1];
    if (path === undefined) return;
    const next = headers[index + 1];
    sections.set(path, patch.slice(header.index, next === undefined ? patch.length : next.index));
  });
  return sections;
}

function readHead(ctx: RunContext, target: WorkspaceTarget): Effect.Effect<string | null> {
  return ctx.deps.workspaceHost.exec(target, 'git rev-parse HEAD', { timeoutMs: AUDIT_EXEC_TIMEOUT_MS }).pipe(
    Effect.map((result) => {
      const sha = result.stdout.trim();
      return result.exitCode === 0 && GIT_SHA_PATTERN.test(sha) ? sha : null;
    }),
    Effect.catch(() => Effect.succeed(null)),
  );
}

function snapshotWorkspace(
  ctx: RunContext,
  target: WorkspaceTarget | null,
): Effect.Effect<WorkspaceSnapshot> {
  if (target === null) {
    return Effect.succeed(EMPTY_SNAPSHOT);
  }
  return Effect.gen(function* () {
    const head = yield* readHead(ctx, target);
    const diff = yield* ctx.deps.workspaceHost.diff(target).pipe(
      Effect.catch(() => Effect.succeed({ files: [], patch: '' })),
    );
    const sections = splitPatchByFile(diff.patch);
    const patches = new Map(diff.files.map((file) => [file.path, sections.get(file.path) ?? file.status]));
    return { head, patches };
  });
}

/** Files committed between two `HEAD`s. */
function committedFiles(
  ctx: RunContext,
  target: WorkspaceTarget,
  range: { readonly from: string; readonly to: string },
): Effect.Effect<ReadonlyArray<string>> {
  return ctx.deps.workspaceHost
    .exec(target, `git diff --name-only ${range.from} ${range.to}`, { timeoutMs: AUDIT_EXEC_TIMEOUT_MS })
    .pipe(
      Effect.map((result) =>
        result.exitCode === 0 ? result.stdout.split('\n').map((line) => line.trim()).filter((line) => line !== '') : [],
      ),
      Effect.catch(() => Effect.succeed([])),
    );
}

/**
 * Files changed since `baseline`: new or edited diff sections, dirty files that became clean,
 * and files in commits made since the baseline `HEAD`.
 */
function changedSinceSnapshot(
  ctx: RunContext,
  target: WorkspaceTarget,
  baseline: WorkspaceSnapshot,
): Effect.Effect<ReadonlyArray<string>> {
  return Effect.gen(function* () {
    const current = yield* snapshotWorkspace(ctx, target);
    const changed = new Set<string>();
    for (const [path, patch] of current.patches) {
      if (baseline.patches.get(path) !== patch) changed.add(path);
    }
    for (const path of baseline.patches.keys()) {
      if (!current.patches.has(path)) changed.add(path);
    }
    if (baseline.head !== null && current.head !== null && baseline.head !== current.head) {
      for (const path of yield* committedFiles(ctx, target, { from: baseline.head, to: current.head })) changed.add(path);
    }
    return [...changed];
  });
}

function verifyOwnershipDiff(
  ctx: RunContext,
  args: {
    readonly target: WorkspaceTarget | null;
    readonly owns: ReadonlyArray<string>;
    readonly ownerLabel: string;
    readonly baseline: WorkspaceSnapshot;
  },
): Effect.Effect<void, OwnershipConflict> {
  return Effect.gen(function* () {
    if (args.owns.length === 0 || args.target === null) return;
    const changed = yield* changedSinceSnapshot(ctx, args.target, args.baseline);
    const audit = auditOwnershipDiff(args.owns, changed);
    if (audit.violations.length > 0) {
      return yield* new OwnershipConflict({
        requested: [...args.owns],
        conflicting: audit.violations,
        ownerLabel: args.ownerLabel,
      });
    }
  });
}

function resolveWorkerTargetAndClamp(
  ctx: RunContext,
  opts: NormalizedWorkerOptions,
  targetEnvironmentId: string | null,
): Effect.Effect<ResolvedWorkerTarget, PermissionEscalation | ReturnType<WorkersInterface['listProviders']> extends Effect.Effect<unknown, infer E> ? E : never> {
  return Effect.gen(function* () {
    const parsed = opts.model !== undefined ? parseModelSpec(opts.model, ctx.deps.aliases) : {};
    const providerId = opts.providerId ?? parsed.providerId ?? ctx.defaults.providerId;
    const model = parsed.model ?? ctx.defaults.model;
    const reasoningLevel =
      opts.reasoningLevel ?? parsed.reasoningLevel ?? ctx.defaults.reasoningLevel;

    const providers = yield* ctx.deps.workers.listProviders(targetEnvironmentId);
    const cap = providers.find((p) => p.id === providerId);
    const supported = cap?.permissionModes ?? [];
    const clamp = clampPermissionMode({
      ...(opts.permissionMode !== undefined ? { requested: opts.permissionMode } : {}),
      origin: ctx.defaults.permissionMode,
      supported,
      providerId,
    });
    if (clamp.kind === 'rejected') {
      return yield* new PermissionEscalation({
        requested: opts.permissionMode ?? ctx.defaults.permissionMode,
        origin: ctx.defaults.permissionMode,
        providerId,
        reason: clamp.reason,
      });
    }
    return {
      providerId,
      model,
      reasoningLevel,
      permissionMode: clamp.mode,
      clampedFull: clamp.clampedFull,
    };
  });
}

function handleWorkerRateLimit(
  ctx: RunContext,
  args: {
    readonly seq: number;
    readonly providerId: string;
    readonly model: string;
    readonly err: {
      readonly _tag: string;
      readonly threadId?: string | null;
      readonly isRateLimit?: boolean;
      readonly resetAtMs?: number | null;
      readonly reason?: string;
    };
  },
): Effect.Effect<void> {
  const { seq, providerId, model, err } = args;
  return Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const formatted = formatHostError(err).message;
    if (err._tag === 'Codemode.WorkerFailed' && err.isRateLimit === true) {
      const decision =
        err.threadId !== undefined && err.threadId !== null
          ? yield* ctx.deps.workers.checkRetryDecision(err.threadId)
          : ({
              status: 'none',
              isRateLimit: true,
              resetAtMs: err.resetAtMs ?? null,
              reason: err.reason ?? formatted,
            } as const);

      if (decision.status === 'retrying') {
        const retryReason = decision.reason ?? err.reason ?? formatted;
        yield* updateCallState(ctx, seq, {
          call: { status: 'retrying', breakerTripped: false, error: retryReason },
          event: { type: 'retrying', reason: retryReason },
          journal: { status: 'retrying', error: retryReason },
        });
        return;
      }

      const tripReason = decision.reason ?? err.reason ?? formatted;
      const resetAtMs = decision.resetAtMs ?? err.resetAtMs ?? null;
      yield* Ref.update(ctx.deps.breakerRef, (state) =>
        recordRateLimit(state, {
          providerId,
          model,
          nowMs: now,
          resetAtMs,
          reason: tripReason,
        }),
      );
      yield* updateCallState(ctx, seq, {
        call: { status: 'failed', breakerTripped: true, finishedAt: now, error: formatted },
        event: { type: 'fail', error: formatted },
        journal: { status: 'failed', error: formatted },
      });
      return;
    }

    yield* updateCallState(ctx, seq, {
      call: { status: 'failed', finishedAt: now, error: formatted },
      event: { type: 'fail', error: formatted },
      journal: { status: 'failed', error: formatted },
    });
  });
}

function checkBreaker(
  ctx: RunContext,
  seq: number,
  providerId: string,
  model: string,
): Effect.Effect<void, BreakerOpen> {
  return Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const state = yield* Ref.get(ctx.deps.breakerRef);
    const status = isBreakerOpen(state, providerId, model, now);
    if (status.open) {
      const err = new BreakerOpen({
        providerId,
        model,
        resetAtMs: status.resetAtMs,
        reason: status.reason,
      });
      const message = formatHostError(err).message;
      yield* updateCallState(ctx, seq, {
        call: { status: 'failed', breakerTripped: true, finishedAt: now, error: message },
        event: { type: 'fail', error: message },
        journal: { status: 'failed', error: message },
      });
      return yield* err;
    }
  });
}

function requireOriginTarget(
  ctx: RunContext,
  operation: string,
): Effect.Effect<WorkspaceTarget, HostExecFailed> {
  return ctx.originTarget !== null
    ? Effect.succeed(ctx.originTarget)
    : Effect.fail(
        new HostExecFailed({
          operation,
          reason: 'Origin thread has no bound workspace target.',
        }),
      );
}

/**
 * Acquires a worktree into `scope` and records it in the ledger before anything can interrupt in between.
 * The adapter's release deletes the environment and then the record.
 */
function acquireRecordedWorktree(
  ctx: RunContext,
  scope: Scope.Scope,
  args: { readonly projectId: string; readonly hostId: string; readonly opts: NormalizedWorkerOptions },
): Effect.Effect<WorktreeLease, WorktreeFailed> {
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const lease = yield* restore(
        ctx.deps.workspaceHost
          .acquireWorktree({
            projectId: args.projectId,
            hostId: args.hostId,
            label: args.opts.label,
            ...(args.opts.baseBranch !== undefined ? { baseBranch: args.opts.baseBranch } : {}),
          })
          .pipe(Scope.provide(scope)),
      );
      const createdAt = yield* Clock.currentTimeMillis;
      yield* ctx.deps.ledger.recordWorktree({
        environmentId: lease.environmentId,
        runId: ctx.runId,
        branch: lease.branchName,
        createdAt,
      });
      return lease;
    }),
  );
}

interface WorkerTurnArgs {
  readonly seq: number;
  readonly callId: string;
  readonly environmentId: string;
  readonly opts: NormalizedWorkerOptions;
  readonly resolved: ResolvedWorkerTarget;
  readonly compiled: CompiledStructuredSchema | null;
}

/**
 * Spawns a worker into `scope` and awaits its first turn.
 * Only the spawn is uninterruptible. The wait can be interrupted, and closing `scope` stops and archives the thread.
 */
function spawnWorkerTurn(ctx: RunContext, scope: Scope.Scope, args: WorkerTurnArgs) {
  const { workers } = ctx.deps;
  return Effect.acquireRelease(
    workers.spawnThread({
      runId: ctx.runId,
      callId: args.callId,
      originThreadId: ctx.originThreadId,
      projectId: ctx.defaults.projectId ?? '',
      environmentId: args.environmentId,
      label: args.opts.label,
      prompt: args.opts.prompt,
      providerId: args.resolved.providerId,
      model: args.resolved.model,
      reasoningLevel: args.resolved.reasoningLevel,
      permissionMode: args.resolved.permissionMode,
      schema: args.compiled?.toolSchema ?? null,
      depth: ctx.depth + 1,
    }),
    (worker) => workers.stopAndArchive(worker.threadId),
  ).pipe(
    Effect.tap((worker) => recordSpawnedThread(ctx, args.seq, worker.threadId)),
    Effect.flatMap((worker) =>
      workers.waitForTurn({
        worker,
        ...(args.opts.timeoutMs !== undefined ? { timeoutMs: args.opts.timeoutMs } : {}),
      }),
    ),
    Scope.provide(scope),
    (turn) => ctx.agentSemaphore.withPermit(turn),
    Effect.tapError((err) =>
      handleWorkerRateLimit(ctx, {
        seq: args.seq,
        providerId: args.resolved.providerId,
        model: args.resolved.model,
        err,
      }),
    ),
    Effect.onInterrupt(() => interruptCall(ctx, args.seq, 'agent')),
  );
}

interface AgentCallResources {
  lease: WorktreeLease | null;
  callWorktreeScope: Scope.Closeable | null;
  callThreadScope: Scope.Closeable | null;
  claimId: string | null;
}

function cleanupAgentCallResources(
  ctx: RunContext,
  resources: AgentCallResources,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    if (resources.callThreadScope !== null) {
      yield* Scope.close(resources.callThreadScope, Exit.void);
    }
    if (resources.callWorktreeScope !== null) {
      yield* Scope.close(resources.callWorktreeScope, Exit.void);
    }
    yield* releaseOwnershipClaim(ctx, resources.claimId);
  });
}

function workerArgsPayload(opts: NormalizedWorkerOptions): Record<string, unknown> {
  return {
    prompt: opts.prompt,
    label: opts.label,
    model: opts.model ?? null,
    providerId: opts.providerId ?? null,
    reasoningLevel: opts.reasoningLevel ?? null,
    permissionMode: opts.permissionMode ?? null,
    isolation: opts.isolation,
    baseBranch: opts.baseBranch ?? null,
    owns: [...opts.owns],
    schema: opts.schema,
    timeoutMs: opts.timeoutMs ?? null,
  };
}

function extractCachedAgentMeta(resultJson: string | null): {
  readonly providerId: string | null;
  readonly model: string | null;
  readonly clampedFull: boolean;
} {
  if (resultJson === null) {
    return { providerId: null, model: null, clampedFull: false };
  }
  try {
    const parsed: unknown = JSON.parse(resultJson);
    if (!isPlainRecord(parsed)) {
      return { providerId: null, model: null, clampedFull: false };
    }
    return {
      providerId: typeof parsed['provider'] === 'string' ? parsed['provider'] : null,
      model: typeof parsed['model'] === 'string' ? parsed['model'] : null,
      clampedFull: parsed['clampedFull'] === true,
    };
  } catch {
    return { providerId: null, model: null, clampedFull: false };
  }
}

function runAgentBody(
  ctx: RunContext,
  args: {
    readonly seq: number;
    readonly argsHash: string;
    readonly scopes: RunScopes;
    readonly opts: NormalizedWorkerOptions;
    readonly compiled: CompiledStructuredSchema | null;
    readonly resources: AgentCallResources;
  },
) {
  const { seq, argsHash, scopes, opts, compiled, resources } = args;
  return Effect.gen(function* () {
    let targetEnvironmentId = ctx.defaults.environmentId;
    let auditTarget = ctx.originTarget;

    if (opts.isolation === 'worktree') {
      if (ctx.defaults.projectId === null || ctx.defaults.hostId === null) {
        const wtErr = new WorktreeFailed({
          phase: 'create',
          environmentId: null,
          reason: 'Worktree isolation requires projectId and hostId on the origin thread.',
        });
        yield* recordFailedWorkerResolution(ctx, {
          seq,
          argsHash,
          kind: 'agent',
          opts,
          lease: null,
          err: wtErr,
        });
        return yield* wtErr;
      }
      resources.callWorktreeScope = yield* Scope.fork(scopes.worktreesScope);
      resources.lease = yield* acquireRecordedWorktree(ctx, resources.callWorktreeScope, {
        projectId: ctx.defaults.projectId,
        hostId: ctx.defaults.hostId,
        opts,
      }).pipe(
          Effect.tapError((err) =>
            recordFailedWorkerResolution(ctx, {
              seq,
              argsHash,
              kind: 'agent',
              opts,
              lease: null,
              err,
            }),
          ),
        );
      targetEnvironmentId = resources.lease.environmentId;
      auditTarget = {
        hostId: resources.lease.hostId,
        rootPath: resources.lease.path,
        environmentId: resources.lease.environmentId,
      };
    } else if (opts.owns.length > 0) {
      resources.claimId = yield* acquireOwnershipClaim(ctx, opts.label, opts.owns).pipe(
        Effect.tapError((err) =>
          recordFailedWorkerResolution(ctx, {
            seq,
            argsHash,
            kind: 'agent',
            opts,
            lease: null,
            err,
          }),
        ),
      );
    }

    const resolved = yield* resolveWorkerTargetAndClamp(ctx, opts, targetEnvironmentId).pipe(
      Effect.tapError((err) =>
        recordFailedWorkerResolution(ctx, {
          seq,
          argsHash,
          kind: 'agent',
          opts,
          lease: resources.lease,
          err,
        }),
      ),
    );

    const call = yield* dispatchCallWithSeq(ctx, seq, {
      kind: 'agent',
      durability: 'agent',
      label: opts.label,
      argsHash,
      providerId: resolved.providerId,
      model: resolved.model,
      reasoningLevel: resolved.reasoningLevel,
      worktreeBranch: resources.lease?.branchName ?? null,
      clampedFull: resolved.clampedFull,
    });

    yield* checkBreaker(ctx, call.seq, resolved.providerId, resolved.model);

    const audited = opts.owns.length > 0 && opts.isolation !== 'worktree';
    const baseline = audited ? yield* snapshotWorkspace(ctx, auditTarget) : EMPTY_SNAPSHOT;

    resources.callThreadScope = yield* Scope.fork(scopes.sessionsScope);

    const turnResult = yield* spawnWorkerTurn(ctx, resources.callThreadScope, {
      seq: call.seq,
      callId: call.id,
      environmentId: targetEnvironmentId ?? '',
      opts,
      resolved,
      compiled,
    });

    yield* updateCallState(ctx, call.seq, { call: { threadId: turnResult.threadId } });

    if (audited) {
      yield* verifyOwnershipDiff(ctx, {
        target: auditTarget,
        owns: opts.owns,
        ownerLabel: opts.label,
        baseline,
      }).pipe(Effect.tapError((err) => failCallWithError(ctx, call.seq, err)));
    }

    let validatedValue: JsonValue = turnResult.structuredValue ?? null;
    if (compiled !== null) {
      const candidate =
        turnResult.structuredValue !== undefined
          ? turnResult.structuredValue
          : tryParseJson(turnResult.text);
      const validation = compiled.validate(candidate);
      if (!validation.ok) {
        const schemaErr = new SchemaInvalid({
          label: opts.label,
          issues: validation.issues,
          lastOutput: turnResult.text,
        });
        yield* failCallWithError(ctx, call.seq, schemaErr);
        return yield* schemaErr;
      }
      validatedValue = validation.value;
    }

    const resultValue = {
      text: turnResult.text,
      value: validatedValue,
      threadId: turnResult.threadId,
      provider: resolved.providerId,
      model: resolved.model,
      clampedFull: resolved.clampedFull,
    };

    yield* succeedCall(ctx, call.seq, resultValue, turnResult.threadId);
    return resultValue;
  });
}

function runAgentEffect(
  ctx: RunContext,
  scopes: RunScopes,
  first: unknown,
  second: unknown,
) {
  return Effect.gen(function* () {
    const opts = yield* normalizeWorkerOptions(first, second, 'agent');
    const compiled = yield* compileSchemaOrFail(opts.label, opts.schema);
    const argsHash = hashCallArgs('agent', opts.label, workerArgsPayload(opts));
    const seq = yield* allocateCallSeq(ctx);
    const replayMatch = ctx.replayPlanner?.tryMatch({
      seq,
      kind: 'agent',
      durability: 'agent',
      argsHash,
    });
    if (replayMatch?.hit === true) {
      const meta = extractCachedAgentMeta(replayMatch.resultJson);
      return yield* recordCachedCall(ctx, {
        seq,
        kind: 'agent',
        durability: 'agent',
        label: opts.label,
        argsHash,
        resultJson: replayMatch.resultJson,
        threadId: replayMatch.threadId,
        providerId: meta.providerId,
        model: meta.model,
        clampedFull: meta.clampedFull,
      });
    }
    const resources: AgentCallResources = {
      lease: null,
      callWorktreeScope: null,
      callThreadScope: null,
      claimId: null,
    };
    return yield* runAgentBody(ctx, {
      seq,
      argsHash,
      scopes,
      opts,
      compiled,
      resources,
    }).pipe(Effect.ensuring(cleanupAgentCallResources(ctx, resources)));
  });
}

function ensureSessionOpen(
  closedRef: Ref.Ref<boolean>,
  label: string,
  op: string,
): Effect.Effect<void, ScriptExecutionError> {
  return Effect.gen(function* () {
    if (yield* Ref.get(closedRef)) {
      return yield* new ScriptExecutionError({
        reason: `Session '${label}' is already closed (${op}).`,
      });
    }
  });
}

function sessionSendEffect(
  sh: SessionHandleContext,
  prompt: string,
  sendOpts?: Record<string, unknown>,
) {
  return Effect.gen(function* () {
    yield* ensureSessionOpen(sh.closedRef, sh.opts.label, 'send');
    const sendSchema =
      isPlainRecord(sendOpts) && isPlainRecord(sendOpts['schema']) ? sendOpts['schema'] : null;
    const sendTimeoutMs = isPlainRecord(sendOpts)
      ? asOptionalNumber(sendOpts['timeoutMs'])
      : undefined;
    const label = `${sh.opts.label}:send`;
    const compiledSend = yield* compileSchemaOrFail(label, sendSchema);
    const argsHash = hashCallArgs('session_send', label, {
      threadId: sh.threadId,
      prompt,
      schema: sendSchema,
      timeoutMs: sendTimeoutMs ?? null,
    });
    const seq = yield* allocateCallSeq(sh.ctx);
    sh.ctx.replayPlanner?.tryMatch({
      seq,
      kind: 'session_send',
      durability: 'agent',
      argsHash,
    });
    const call = yield* dispatchCallWithSeq(sh.ctx, seq, {
      kind: 'session_send',
      durability: 'agent',
      label,
      argsHash,
      providerId: sh.resolved.providerId,
      model: sh.resolved.model,
      reasoningLevel: sh.resolved.reasoningLevel,
      threadId: sh.threadId,
      worktreeBranch: sh.lease?.branchName ?? null,
      clampedFull: sh.resolved.clampedFull,
    });
    yield* checkBreaker(sh.ctx, call.seq, sh.resolved.providerId, sh.resolved.model);

    const audited = sh.opts.owns.length > 0 && sh.opts.isolation !== 'worktree';
    const baseline = audited ? yield* snapshotWorkspace(sh.ctx, sh.sessionTarget) : EMPTY_SNAPSHOT;

    const turn = yield* sh.ctx.agentSemaphore
      .withPermit(
        sh.ctx.deps.workers.sendAndWait({
          threadId: sh.threadId,
          runId: sh.ctx.runId,
          callId: call.id,
          prompt,
          schema: compiledSend?.toolSchema ?? null,
          ...(sendTimeoutMs !== undefined ? { timeoutMs: sendTimeoutMs } : {}),
        }),
      )
      .pipe(
        Effect.tapError((err) =>
          handleWorkerRateLimit(sh.ctx, {
            seq: call.seq,
            providerId: sh.resolved.providerId,
            model: sh.resolved.model,
            err,
          }),
        ),
        Effect.onInterrupt(() => interruptCall(sh.ctx, call.seq, 'agent')),
      );

    if (audited) {
      yield* verifyOwnershipDiff(sh.ctx, {
        target: sh.sessionTarget,
        owns: sh.opts.owns,
        ownerLabel: sh.opts.label,
        baseline,
      }).pipe(Effect.tapError((err) => failCallWithError(sh.ctx, call.seq, err)));
    }

    let validatedValue: JsonValue = turn.structuredValue ?? null;
    if (compiledSend !== null) {
      const candidate =
        turn.structuredValue !== undefined ? turn.structuredValue : tryParseJson(turn.text);
      const validation = compiledSend.validate(candidate);
      if (!validation.ok) {
        const schemaErr = new SchemaInvalid({
          label,
          issues: validation.issues,
          lastOutput: turn.text,
        });
        yield* failCallWithError(sh.ctx, call.seq, schemaErr);
        return yield* schemaErr;
      }
      validatedValue = validation.value;
    }

    const resultValue = {
      text: turn.text,
      value: validatedValue,
      threadId: turn.threadId,
      provider: sh.resolved.providerId,
      model: sh.resolved.model,
    };

    yield* succeedCall(sh.ctx, call.seq, resultValue, turn.threadId);
    return resultValue;
  });
}

function runSessionWorkspaceCall<A, E>(
  sh: SessionHandleContext,
  spec: {
    readonly op: string;
    readonly durability: CallDurability;
    readonly payload: unknown;
  },
  effect: Effect.Effect<A, E>,
): Effect.Effect<A, E | ScriptExecutionError> {
  return Effect.gen(function* () {
    yield* ensureSessionOpen(sh.closedRef, sh.opts.label, spec.op);
    const label = `${sh.opts.label}:${spec.op}`;
    const argsHash = hashCallArgs('workspace', label, spec.payload);
    const seq = yield* allocateCallSeq(sh.ctx);
    sh.ctx.replayPlanner?.tryMatch({
      seq,
      kind: 'workspace',
      durability: spec.durability,
      argsHash,
    });
    const call = yield* dispatchCallWithSeq(sh.ctx, seq, {
      kind: 'workspace',
      durability: spec.durability,
      label,
      argsHash,
      threadId: sh.threadId,
      worktreeBranch: sh.lease?.branchName ?? null,
    });
    const res = yield* effect.pipe(
      Effect.tapError((err) => failCallWithError(sh.ctx, call.seq, err)),
      Effect.onInterrupt(() => interruptCall(sh.ctx, call.seq, spec.durability)),
    );
    yield* succeedCall(sh.ctx, call.seq, res, sh.threadId);
    return res;
  });
}

/** Archives the session thread strictly before deleting its worktree. */
function makeSessionTeardown(
  closedRef: Ref.Ref<boolean>,
  resources: SessionOpenResources,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    yield* Ref.set(closedRef, true);
    yield* Scope.close(resources.sessionThreadScope, Exit.void);
    yield* Scope.close(resources.sessionWorktreeScope, Exit.void);
  }).pipe(Effect.uninterruptible);
}

function makeSessionHandle(sh: SessionHandleContext): SandboxSessionHandle {
  const worktreeInfo =
    sh.lease !== null
      ? {
          environmentId: sh.lease.environmentId,
          hostId: sh.lease.hostId,
          path: sh.lease.path,
          branchName: sh.lease.branchName,
        }
      : null;

  return {
    threadId: sh.threadId,
    worktree: worktreeInfo,
    send: (prompt, sendOpts) => sh.runHostPromise(sessionSendEffect(sh, prompt, sendOpts)),
    exec: (cmd, execOpts) => {
      const parsed = parseExecOpts(execOpts);
      return sh.runHostPromise(
        runSessionWorkspaceCall(
          sh,
          { op: 'exec', durability: 'mutation', payload: { op: 'exec', cmd, opts: parsed ?? null } },
          sh.ctx.execSemaphore.withPermit(sh.ctx.deps.workspaceHost.exec(sh.sessionTarget, cmd, parsed)),
        ),
      );
    },
    read: (relPath) =>
      sh.runHostPromise(
        runSessionWorkspaceCall(
          sh,
          { op: 'read', durability: 'read', payload: { op: 'read', relPath } },
          sh.ctx.deps.workspaceHost.read(sh.sessionTarget, relPath),
        ),
      ),
    write: (relPath, content) =>
      sh.runHostPromise(
        runSessionWorkspaceCall(
          sh,
          { op: 'write', durability: 'mutation', payload: { op: 'write', relPath, content } },
          sh.ctx.deps.workspaceHost.write(sh.sessionTarget, relPath, content),
        ),
      ),
    diff: () =>
      sh.runHostPromise(
        runSessionWorkspaceCall(
          sh,
          { op: 'diff', durability: 'read', payload: { op: 'diff' } },
          sh.ctx.deps.workspaceHost.diff(sh.sessionTarget),
        ),
      ),
    close: () => sh.runHostPromise(sh.close),
  };
}

interface SessionOpenResources {
  lease: WorktreeLease | null;
  claimId: string | null;
  readonly sessionWorktreeScope: Scope.Closeable;
  readonly sessionThreadScope: Scope.Closeable;
}

function rollbackSessionOpen(
  ctx: RunContext,
  resources: SessionOpenResources,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    yield* Scope.close(resources.sessionThreadScope, Exit.void);
    yield* Scope.close(resources.sessionWorktreeScope, Exit.void);
    yield* releaseOwnershipClaim(ctx, resources.claimId);
  });
}

function openSessionBody(
  ctx: RunContext,
  args: {
    readonly seq: number;
    readonly argsHash: string;
    readonly opts: NormalizedWorkerOptions;
    readonly compiled: CompiledStructuredSchema | null;
    readonly resources: SessionOpenResources;
    readonly runHostPromise: RunHostPromise;
  },
) {
  const { seq, argsHash, opts, compiled, resources, runHostPromise } = args;
  return Effect.gen(function* () {
    let sessionTarget: WorkspaceTarget;
    if (opts.isolation === 'worktree') {
      if (ctx.defaults.projectId === null || ctx.defaults.hostId === null) {
        const wtErr = new WorktreeFailed({
          phase: 'create',
          environmentId: null,
          reason: 'Worktree session requires projectId and hostId on the origin thread.',
        });
        yield* recordFailedWorkerResolution(ctx, {
          seq,
          argsHash,
          kind: 'session',
          opts,
          lease: null,
          err: wtErr,
        });
        return yield* wtErr;
      }
      resources.lease = yield* acquireRecordedWorktree(ctx, resources.sessionWorktreeScope, {
        projectId: ctx.defaults.projectId,
        hostId: ctx.defaults.hostId,
        opts,
      }).pipe(
          Effect.tapError((err) =>
            recordFailedWorkerResolution(ctx, {
              seq,
              argsHash,
              kind: 'session',
              opts,
              lease: null,
              err,
            }),
          ),
        );
      sessionTarget = {
        hostId: resources.lease.hostId,
        rootPath: resources.lease.path,
        environmentId: resources.lease.environmentId,
      };
    } else {
      sessionTarget = yield* requireOriginTarget(ctx, 'session').pipe(
        Effect.tapError((err) =>
          recordFailedWorkerResolution(ctx, {
            seq,
            argsHash,
            kind: 'session',
            opts,
            lease: null,
            err,
          }),
        ),
      );
      if (opts.owns.length > 0) {
        resources.claimId = yield* acquireOwnershipClaim(ctx, opts.label, opts.owns).pipe(
          Effect.tapError((err) =>
            recordFailedWorkerResolution(ctx, {
              seq,
              argsHash,
              kind: 'session',
              opts,
              lease: null,
              err,
            }),
          ),
        );
        yield* Scope.addFinalizer(
          resources.sessionThreadScope,
          releaseOwnershipClaim(ctx, resources.claimId),
        );
      }
    }

    const resolved = yield* resolveWorkerTargetAndClamp(ctx, opts, sessionTarget.environmentId).pipe(
      Effect.tapError((err) =>
        recordFailedWorkerResolution(ctx, {
          seq,
          argsHash,
          kind: 'session',
          opts,
          lease: resources.lease,
          err,
        }),
      ),
    );

    const openCall = yield* dispatchCallWithSeq(ctx, seq, {
      kind: 'session',
      durability: 'agent',
      label: opts.label,
      argsHash,
      providerId: resolved.providerId,
      model: resolved.model,
      reasoningLevel: resolved.reasoningLevel,
      worktreeBranch: resources.lease?.branchName ?? null,
      clampedFull: resolved.clampedFull,
    });

    yield* checkBreaker(ctx, openCall.seq, resolved.providerId, resolved.model);

    const audited = opts.owns.length > 0 && opts.isolation !== 'worktree';
    const baseline = audited ? yield* snapshotWorkspace(ctx, sessionTarget) : EMPTY_SNAPSHOT;

    const spawned = yield* spawnWorkerTurn(ctx, resources.sessionThreadScope, {
      seq: openCall.seq,
      callId: openCall.id,
      environmentId: sessionTarget.environmentId,
      opts,
      resolved,
      compiled,
    });

    if (audited) {
      yield* verifyOwnershipDiff(ctx, {
        target: sessionTarget,
        owns: opts.owns,
        ownerLabel: opts.label,
        baseline,
      }).pipe(Effect.tapError((err) => failCallWithError(ctx, openCall.seq, err)));
    }

    yield* succeedCall(
      ctx,
      openCall.seq,
      {
        threadId: spawned.threadId,
        worktreeBranch: resources.lease?.branchName ?? null,
      },
      spawned.threadId,
    );

    const closedRef = yield* Ref.make(false);
    const close = yield* Effect.cached(makeSessionTeardown(closedRef, resources));

    return makeSessionHandle({
      ctx,
      opts,
      resolved,
      lease: resources.lease,
      sessionTarget,
      threadId: spawned.threadId,
      closedRef,
      close,
      runHostPromise,
    });
  });
}

function openSessionEffect(
  ctx: RunContext,
  scopes: RunScopes,
  runHostPromise: RunHostPromise,
  rawOpts: unknown,
): Effect.Effect<SandboxSessionHandle, unknown> {
  return Effect.gen(function* () {
    const opts = yield* normalizeWorkerOptions(rawOpts, undefined, 'session');
    const compiled = yield* compileSchemaOrFail(opts.label, opts.schema);
    const argsHash = hashCallArgs('session', opts.label, workerArgsPayload(opts));
    const seq = yield* allocateCallSeq(ctx);
    ctx.replayPlanner?.tryMatch({
      seq,
      kind: 'session',
      durability: 'agent',
      argsHash,
    });
    const resources: SessionOpenResources = {
      lease: null,
      claimId: null,
      sessionWorktreeScope: yield* Scope.fork(scopes.worktreesScope),
      sessionThreadScope: yield* Scope.fork(scopes.sessionsScope),
    };
    const rollback = rollbackSessionOpen(ctx, resources);
    return yield* openSessionBody(ctx, {
      seq,
      argsHash,
      opts,
      compiled,
      resources,
      runHostPromise,
    }).pipe(
      Effect.onError(() => rollback),
      Effect.onInterrupt(() => rollback),
    );
  });
}

function runLlmEffect(ctx: RunContext, first: unknown, second: unknown) {
  return Effect.gen(function* () {
    const opts = yield* normalizeLlmOptions(first, second);
    const compiled = yield* compileSchemaOrFail(opts.label, opts.schema);
    const effectiveModel = opts.model ?? ctx.deps.config.defaultSynthModel;
    const argsHash = hashCallArgs('llm', opts.label, {
      prompt: opts.prompt,
      label: opts.label,
      system: opts.system ?? null,
      input: opts.input ?? null,
      schema: opts.schema,
      model: effectiveModel ?? null,
      maxTokens: opts.maxTokens ?? null,
    });
    const seq = yield* allocateCallSeq(ctx);
    const replayMatch = ctx.replayPlanner?.tryMatch({
      seq,
      kind: 'llm',
      durability: 'read',
      argsHash,
    });
    const llmInputJson = serializeJournalInput({
      prompt: opts.prompt,
      system: opts.system ?? null,
      input: opts.input ?? null,
      model: effectiveModel ?? null,
      hasSchema: opts.schema !== null,
    });
    if (replayMatch?.hit === true) {
      return yield* recordCachedCall(ctx, {
        seq,
        kind: 'llm',
        durability: 'read',
        label: opts.label,
        argsHash,
        inputJson: llmInputJson,
        resultJson: replayMatch.resultJson,
        threadId: replayMatch.threadId,
        model: effectiveModel ?? null,
      });
    }

    const call = yield* dispatchCallWithSeq(ctx, seq, {
      kind: 'llm',
      durability: 'read',
      label: opts.label,
      argsHash,
      inputJson: llmInputJson,
      model: effectiveModel ?? null,
    });

    const raw = yield* ctx.llmSemaphore
      .withPermit(ctx.deps.synth.complete({
        originThreadId: ctx.originThreadId,
        projectId: ctx.defaults.projectId,
        environmentId: ctx.defaults.environmentId,
        runId: ctx.runId,
        label: opts.label,
        prompt: opts.prompt,
        ...(opts.system !== undefined ? { system: opts.system } : {}),
        ...(opts.input !== undefined ? { input: opts.input } : {}),
        schema: compiled?.toolSchema ?? null,
        ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
        ...(opts.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
      }))
      .pipe(
        Effect.tapError((err) => failCallWithError(ctx, call.seq, err)),
        Effect.onInterrupt(() => interruptCall(ctx, call.seq, 'read')),
      );

    let output: JsonValue | string = raw;
    if (compiled !== null) {
      const candidate = typeof raw === 'string' ? tryParseJson(raw) : raw;
      const validation = compiled.validate(candidate);
      if (!validation.ok) {
        const schemaErr = new SchemaInvalid({
          label: opts.label,
          issues: validation.issues,
          lastOutput: typeof raw === 'string' ? raw : JSON.stringify(raw),
        });
        yield* failCallWithError(ctx, call.seq, schemaErr);
        return yield* schemaErr;
      }
      output = validation.value;
    }

    yield* succeedCall(ctx, call.seq, output);
    return output;
  });
}

interface HostCallMeta<A> {
  readonly kind: CallKind;
  readonly durability: CallDurability;
  readonly label: string;
  readonly payload: unknown;
  /** Checks a replayed journal result has the live call's shape. */
  readonly isResult: (value: unknown) => value is A;
}

function decodeCachedResult<A>(meta: HostCallMeta<A>, value: unknown): Effect.Effect<A, ScriptExecutionError> {
  return meta.isResult(value)
    ? Effect.succeed(value)
    : Effect.fail(
        new ScriptExecutionError({ reason: `Cached result for ${meta.label} does not match the call's result shape.` }),
      );
}

function wrapHostCall<A, E>(
  ctx: RunContext,
  runHostPromise: RunHostPromise,
  meta: HostCallMeta<A>,
  effect: Effect.Effect<A, E>,
): Promise<A> {
  return runHostPromise(
    Effect.gen(function* () {
      const argsHash = hashCallArgs(meta.kind, meta.label, meta.payload);
      const seq = yield* allocateCallSeq(ctx);
      const replayMatch = ctx.replayPlanner?.tryMatch({
        seq,
        kind: meta.kind,
        durability: meta.durability,
        argsHash,
      });
      const inputJson = serializeJournalInput(meta.payload);
      if (replayMatch?.hit === true) {
        const cached = yield* recordCachedCall(ctx, {
          seq,
          kind: meta.kind,
          durability: meta.durability,
          label: meta.label,
          argsHash,
          inputJson,
          resultJson: replayMatch.resultJson,
          threadId: replayMatch.threadId,
        });
        return yield* decodeCachedResult(meta, cached);
      }
      const call = yield* dispatchCallWithSeq(ctx, seq, {
        kind: meta.kind,
        durability: meta.durability,
        label: meta.label,
        argsHash,
        inputJson,
      });
      const result = yield* effect.pipe(
        Effect.tapError((err) => failCallWithError(ctx, call.seq, err)),
        Effect.onInterrupt(() => interruptCall(ctx, call.seq, meta.durability)),
      );
      yield* succeedCall(ctx, call.seq, result);
      return result;
    }),
  );
}

interface ScriptRefInput {
  readonly code?: string;
  readonly name?: string;
  readonly scriptPath?: string;
}

interface ResolvedScriptSource {
  readonly rawCode: string;
  readonly resolvedPath: string | null;
}

function resolveScriptSource(
  deps: EngineDeps,
  target: WorkspaceTarget | null,
  ref: ScriptRefInput,
): Effect.Effect<ResolvedScriptSource, ScriptExecutionError> {
  return Effect.gen(function* () {
    const providedCount =
      (ref.code !== undefined ? 1 : 0) +
      (ref.name !== undefined ? 1 : 0) +
      (ref.scriptPath !== undefined ? 1 : 0);
    if (providedCount === 0) {
      return yield* new ScriptExecutionError({
        reason: 'Provide code, name, or scriptPath.',
      });
    }
    if (providedCount > 1) {
      return yield* new ScriptExecutionError({
        reason: 'Provide only one of code, name, or scriptPath.',
      });
    }
    if (ref.code !== undefined) {
      return { rawCode: ref.code, resolvedPath: null };
    }
    const resolution = resolveScriptPaths({
      ...(ref.name !== undefined ? { name: ref.name } : {}),
      ...(ref.scriptPath !== undefined ? { scriptPath: ref.scriptPath } : {}),
    });
    if (!resolution.ok) {
      return yield* new ScriptExecutionError({ reason: resolution.reason });
    }
    if (target === null) {
      return yield* new ScriptExecutionError({
        reason: 'Origin thread has no bound workspace target to load script.',
      });
    }
    for (const candidate of resolution.candidates) {
      const attempt = yield* deps.workspaceHost.read(target, candidate).pipe(Effect.result);
      if (attempt._tag === 'Success') {
        return { rawCode: attempt.success, resolvedPath: candidate };
      }
    }
    return yield* new ScriptExecutionError({
      reason: `Script not found. Checked: ${resolution.candidates.join(', ')}`,
    });
  });
}

function prepareScriptSource(rawCode: string): Effect.Effect<
  {
    readonly executableCode: string;
    readonly inputs: Record<string, string>;
    readonly meta: ScriptMeta | null;
  },
  ScriptExecutionError
> {
  const extracted = extractInputBlocks(rawCode);
  const { meta, executableCode, metaError } = extractWorkflowMeta(extracted.code);
  if (metaError !== null) {
    return Effect.fail(new ScriptExecutionError({ reason: metaError }));
  }
  return Effect.succeed({
    executableCode,
    inputs: extracted.inputs,
    meta,
  });
}

function parseWorkflowRef(ref: unknown): Effect.Effect<ScriptRefInput, ScriptExecutionError> {
  if (typeof ref === 'string') {
    return Effect.succeed({ name: ref });
  }
  if (!isPlainRecord(ref)) {
    return Effect.fail(
      new ScriptExecutionError({
        reason: 'workflow() expects a script name or { name, scriptPath, code, script }.',
      }),
    );
  }
  const rawCode = ref['code'];
  const rawScript = ref['script'];
  if (typeof rawCode === 'string' && typeof rawScript === 'string') {
    return Effect.fail(
      new ScriptExecutionError({
        reason: 'workflow() reference must not specify both code and script.',
      }),
    );
  }
  const code = typeof rawCode === 'string' ? rawCode : typeof rawScript === 'string' ? rawScript : undefined;
  const name = asOptionalString(ref['name']);
  const scriptPath = asOptionalString(ref['scriptPath']);
  return Effect.succeed({
    ...(code !== undefined ? { code } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(scriptPath !== undefined ? { scriptPath } : {}),
  });
}

interface SandboxBindingsOptions {
  readonly ctx: RunContext;
  readonly scopes: RunScopes;
  readonly runHostPromise: RunHostPromise;
  readonly enqueueMeta: (effect: Effect.Effect<void>) => void;
  readonly workflowDepth: number;
}

function runChildWorkflowEffect(
  bindingOpts: SandboxBindingsOptions,
  ref: unknown,
  subArgs: unknown,
): Effect.Effect<JsonValue, ScriptExecutionError> {
  const { ctx, scopes, runHostPromise, enqueueMeta, workflowDepth } = bindingOpts;
  return Effect.gen(function* () {
    if (workflowDepth >= MAX_WORKFLOW_NESTING_DEPTH) {
      return yield* new ScriptExecutionError({
        reason: `Max workflow nesting depth (${MAX_WORKFLOW_NESTING_DEPTH}) reached: nested workflow() calls are not allowed.`,
      });
    }
    if (subArgs !== undefined && !isJsonValue(subArgs)) {
      return yield* new ScriptExecutionError({ reason: 'workflow() args must be a JSON value.' });
    }
    const childArgs = subArgs === undefined ? null : subArgs;
    const parsedRef = yield* parseWorkflowRef(ref);
    const resolved = yield* resolveScriptSource(ctx.deps, ctx.originTarget, parsedRef);
    const prepared = yield* prepareScriptSource(resolved.rawCode);
    const childBindings = makeSandboxBindings({
      ctx,
      scopes,
      runHostPromise,
      enqueueMeta,
      workflowDepth: workflowDepth + 1,
    });
    return yield* Effect.tryPromise({
      try: (signal) =>
        runSandbox({
          code: prepared.executableCode,
          args: childArgs,
          inputs: prepared.inputs,
          bindings: childBindings,
          signal,
          defaultConcurrency: ctx.deps.maxConcurrency,
          ...(ctx.deps.config.maxTurnCpuMs !== undefined
            ? { maxTurnCpuMs: ctx.deps.config.maxTurnCpuMs }
            : {}),
        }),
      catch: (err) => new ScriptExecutionError({ reason: formatHostError(err).message }),
    });
  });
}

function recordPhaseUpdate(ctx: RunContext, title: string): Effect.Effect<void> {
  return Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    yield* Ref.set(ctx.phaseRef, title);
    yield* ctx.deps.ledger.updateRun(ctx.runId, { phase: title, updatedAt: now });
    ctx.deps.notifyChanged(ctx.runId);
  });
}

function recordLogLine(ctx: RunContext, line: string): Effect.Effect<void> {
  return ctx.deps.ledger.appendLog(ctx.runId, line).pipe(
    Effect.tap(() => Effect.sync(() => ctx.deps.notifyChanged(ctx.runId))),
  );
}

/** Caps one `log()` line, or returns null once the run's log is full. The last accepted line says so. */
function admitLogLine(ctx: RunContext, line: string): string | null {
  if (ctx.logBox.lines >= MAX_LOG_LINES) return null;
  ctx.logBox.lines += 1;
  if (ctx.logBox.lines === MAX_LOG_LINES) return `[log limit of ${MAX_LOG_LINES} lines reached; later lines are dropped]`;
  return utf8ByteLength(line) > MAX_LOG_LINE_BYTES ? `${truncateUtf8(line, MAX_LOG_LINE_BYTES)} [truncated]` : line;
}

type ExecResult = Effect.Success<ReturnType<WorkspaceHostInterface['exec']>>;
type GrepResult = Effect.Success<ReturnType<WorkspaceHostInterface['grep']>>;
type DiffResult = Effect.Success<ReturnType<WorkspaceHostInterface['diff']>>;

const isString = (value: unknown): value is string => typeof value === 'string';

const isWriteResult = (value: unknown): value is { readonly bytes: number } =>
  isPlainRecord(value) && typeof value['bytes'] === 'number';

const isStringList = (value: unknown): value is ReadonlyArray<string> => Array.isArray(value) && value.every(isString);

const isGrepMatch = (value: unknown): boolean =>
  isPlainRecord(value) &&
  typeof value['path'] === 'string' &&
  typeof value['line'] === 'number' &&
  typeof value['text'] === 'string';

const isGrepResult = (value: unknown): value is GrepResult =>
  isPlainRecord(value) &&
  typeof value['truncated'] === 'boolean' &&
  Array.isArray(value['matches']) &&
  value['matches'].every(isGrepMatch);

const isExecResult = (value: unknown): value is ExecResult =>
  isPlainRecord(value) &&
  (value['exitCode'] === null || typeof value['exitCode'] === 'number') &&
  typeof value['stdout'] === 'string' &&
  typeof value['stderr'] === 'string' &&
  typeof value['timedOut'] === 'boolean' &&
  typeof value['truncated'] === 'boolean';

const isDiffFile = (value: unknown): boolean =>
  isPlainRecord(value) && typeof value['path'] === 'string' && typeof value['status'] === 'string';

const isDiffResult = (value: unknown): value is DiffResult =>
  isPlainRecord(value) && typeof value['patch'] === 'string' && Array.isArray(value['files']) && value['files'].every(isDiffFile);

function makeSandboxBindings(bindingOpts: SandboxBindingsOptions): SandboxHostBindings {
  const { ctx, scopes, runHostPromise, enqueueMeta } = bindingOpts;
  return {
    agent: (first, second) => runHostPromise(runAgentEffect(ctx, scopes, first, second)),
    session: (opts) => runHostPromise(openSessionEffect(ctx, scopes, runHostPromise, opts)),
    llm: (first, second) => runHostPromise(runLlmEffect(ctx, first, second)),
    workflow: (ref, subArgs) =>
      runHostPromise(runChildWorkflowEffect(bindingOpts, ref, subArgs)),
    workspace: {
      read: (relPath) =>
        wrapHostCall(
          ctx,
          runHostPromise,
          {
            kind: 'workspace',
            durability: 'read',
            label: `workspace.read:${relPath}`,
            payload: { op: 'read', relPath },
            isResult: isString,
          },
          Effect.flatMap(requireOriginTarget(ctx, 'workspace.read'), (target) =>
            ctx.deps.workspaceHost.read(target, relPath),
          ),
        ),
      write: (relPath, content) =>
        wrapHostCall(
          ctx,
          runHostPromise,
          {
            kind: 'workspace',
            durability: 'mutation',
            label: `workspace.write:${relPath}`,
            payload: { op: 'write', relPath, content },
            isResult: isWriteResult,
          },
          Effect.flatMap(requireOriginTarget(ctx, 'workspace.write'), (target) =>
            ctx.deps.workspaceHost.write(target, relPath, content),
          ),
        ),
      list: (query, limit) =>
        wrapHostCall(
          ctx,
          runHostPromise,
          {
            kind: 'workspace',
            durability: 'read',
            label: formatCallLabel('workspace.list', query),
            payload: { op: 'list', query: query ?? null, limit: limit ?? null },
            isResult: isStringList,
          },
          Effect.flatMap(requireOriginTarget(ctx, 'workspace.list'), (target) =>
            ctx.deps.workspaceHost.list(target, query, limit),
          ),
        ),
      grep: (pattern, glob, limit) =>
        wrapHostCall(
          ctx,
          runHostPromise,
          {
            kind: 'workspace',
            durability: 'read',
            label: formatCallLabel('workspace.grep', glob ? `${pattern} (${glob})` : pattern),
            payload: { op: 'grep', pattern, glob: glob ?? null, limit: limit ?? null },
            isResult: isGrepResult,
          },
          Effect.flatMap(requireOriginTarget(ctx, 'workspace.grep'), (target) =>
            ctx.deps.workspaceHost.grep(target, pattern, glob, limit),
          ),
        ),
      exec: (cmd, execOpts) => {
        const parsed = parseExecOpts(execOpts);
        return wrapHostCall(
          ctx,
          runHostPromise,
          {
            kind: 'workspace',
            durability: 'mutation',
            label: formatCallLabel('workspace.exec', cmd),
            payload: { op: 'exec', cmd, opts: parsed ?? null },
            isResult: isExecResult,
          },
          Effect.flatMap(requireOriginTarget(ctx, 'workspace.exec'), (target) =>
            ctx.execSemaphore.withPermit(ctx.deps.workspaceHost.exec(target, cmd, parsed)),
          ),
        );
      },
      diff: () =>
        wrapHostCall(
          ctx,
          runHostPromise,
          {
            kind: 'workspace',
            durability: 'read',
            label: 'workspace.diff',
            payload: { op: 'diff' },
            isResult: isDiffResult,
          },
          Effect.flatMap(requireOriginTarget(ctx, 'workspace.diff'), (target) =>
            ctx.deps.workspaceHost.diff(target),
          ),
        ),
    },
    mcp: {
      search: (opts) => {
        const query = isPlainRecord(opts) ? asOptionalString(opts['query']) : undefined;
        const namespace = isPlainRecord(opts) ? asOptionalString(opts['namespace']) : undefined;
        const limit = isPlainRecord(opts) ? asOptionalNumber(opts['limit']) : undefined;
        return wrapHostCall(
          ctx,
          runHostPromise,
          {
            kind: 'mcp',
            durability: 'read',
            label: formatCallLabel('mcp.search', query ?? namespace),
            payload: {
              op: 'search',
              query: query ?? null,
              namespace: namespace ?? null,
              limit: limit ?? null,
            },
            isResult: isJsonValue,
          },
          ctx.deps.mcpBridge.search({
            originThreadId: ctx.originThreadId,
            projectId: ctx.defaults.projectId,
            ...(query !== undefined ? { query } : {}),
            ...(namespace !== undefined ? { namespace } : {}),
            ...(limit !== undefined ? { limit } : {}),
          }),
        );
      },
      describe: (opts) => {
        const paths = Array.isArray(opts)
          ? opts.map(String)
          : isPlainRecord(opts)
            ? asStringArray(opts['paths'])
            : [];
        return wrapHostCall(
          ctx,
          runHostPromise,
          {
            kind: 'mcp',
            durability: 'read',
            label: formatCallLabel('mcp.describe', paths.join(', ')),
            payload: { op: 'describe', paths },
            isResult: isJsonValue,
          },
          ctx.deps.mcpBridge.describe({
            originThreadId: ctx.originThreadId,
            projectId: ctx.defaults.projectId,
            paths,
          }),
        );
      },
      call: (path, callInput) =>
        wrapHostCall(
          ctx,
          runHostPromise,
          {
            kind: 'mcp',
            durability: 'mutation',
            label: `mcp.call:${path}`,
            payload: { op: 'call', path, input: callInput ?? null },
            isResult: isJsonValue,
          },
          ctx.deps.mcpBridge.call({
            originThreadId: ctx.originThreadId,
            projectId: ctx.defaults.projectId,
            path,
            input: callInput ?? null,
          }),
        ),
      execute: (scriptCode) =>
        wrapHostCall(
          ctx,
          runHostPromise,
          {
            kind: 'mcp',
            durability: 'mutation',
            label: formatCallLabel('mcp.execute', scriptCode),
            payload: { op: 'execute', code: scriptCode },
            isResult: isJsonValue,
          },
          ctx.deps.mcpBridge.execute({
            originThreadId: ctx.originThreadId,
            projectId: ctx.defaults.projectId,
            code: scriptCode,
          }),
        ),
    },
    phase: (title) => {
      ctx.phaseBox.current = title;
      enqueueMeta(recordPhaseUpdate(ctx, title));
    },
    log: (line) => {
      const admitted = admitLogLine(ctx, line);
      if (admitted !== null) enqueueMeta(recordLogLine(ctx, admitted));
    },
  };
}

function executeRunBody(
  ctx: RunContext,
  extractedCode: string,
  input: StartRunInput,
  mergedInputs: Record<string, JsonValue>,
): Effect.Effect<JsonValue, ScriptExecutionError> {
  return Effect.scoped(
    Effect.gen(function* () {
      const runScope = yield* Effect.scope;
      // Registration order on runScope is critical (LIFO on close):
      // 1. worktreesScope closes LAST -> deletes worktrees only after all sessions archive.
      // 2. sessionsScope closes SECOND -> stops & archives every spawned session/worker thread.
      // 3. runHostPromise (FiberSet) closes FIRST -> interrupts in-flight QuickJS host calls.
      const worktreesScope = yield* Scope.fork(runScope);
      const sessionsScope = yield* Scope.fork(runScope);
      const runHostPromise = yield* FiberSet.makeRuntimePromise();

      let metaChain: Promise<void> = Promise.resolve();
      const enqueueMeta = (effect: Effect.Effect<void>) => {
        metaChain = metaChain.then(() => runHostPromise(effect)).catch(() => {});
      };

      const bindings = makeSandboxBindings({
        ctx,
        scopes: { worktreesScope, sessionsScope },
        runHostPromise,
        enqueueMeta,
        workflowDepth: 0,
      });

      const sandboxEffect = Effect.tryPromise({
        try: (signal) =>
          runSandbox({
            code: extractedCode,
            args: input.args ?? null,
            inputs: mergedInputs,
            bindings,
            signal,
            defaultConcurrency: ctx.deps.maxConcurrency,
            ...(ctx.deps.config.maxTurnCpuMs !== undefined
              ? { maxTurnCpuMs: ctx.deps.config.maxTurnCpuMs }
              : {}),
          }),
        catch: (err) => new ScriptExecutionError({ reason: formatHostError(err).message }),
      });

      const rawResult =
        input.timeoutMs !== undefined
          ? yield* sandboxEffect.pipe(
              Effect.timeoutOption(Duration.millis(input.timeoutMs)),
              Effect.flatMap((opt) =>
                Option.isSome(opt)
                  ? Effect.succeed(opt.value)
                  : Effect.fail(
                      new ScriptExecutionError({
                        reason: `Script timed out after ${input.timeoutMs}ms`,
                      }),
                    ),
              ),
            )
          : yield* sandboxEffect;

      yield* Effect.promise(() => metaChain);
      return rawResult;
    }),
  );
}

function completeRunFailure(
  ctx: RunContext,
  finishedAt: number,
  reason: string,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const nextMachine = yield* Ref.updateAndGet(ctx.machineRef, (state) =>
      reduceRunMachine(state, { type: 'complete', at: finishedAt, error: reason }),
    );
    yield* syncSweptCallsToLedger(ctx, nextMachine);
    yield* ctx.deps.ledger.finishRun(
      ctx.runId,
      { status: 'failed', finishedAt, updatedAt: finishedAt, error: reason },
      null,
    );
    ctx.deps.notifyChanged(ctx.runId);
    const failedResult: CompletedRunResult = { ok: false, reason, stopped: false };
    yield* Deferred.succeed(ctx.completionDeferred, failedResult);
    if (yield* Ref.get(ctx.backgroundedRef)) {
      yield* sendBackgroundSummaryOnce(ctx, failedResult);
    }
  });
}

function finalizeRun(
  ctx: RunContext,
  exit: Exit.Exit<JsonValue, ScriptExecutionError>,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const finishedAt = yield* Clock.currentTimeMillis;

    yield* Ref.update(ctx.deps.stopFlagsRef, (map) => {
      const next = new Map(map);
      next.delete(ctx.runId);
      return next;
    });

    if (Exit.isSuccess(exit)) {
      const budgetOrErr = yield* Effect.try({
        try: () => enforceReturnBudget(exit.value, ctx.deps.returnBudgetBytes),
        catch: (cause) =>
          new ScriptExecutionError({
            reason: `Failed to serialise script return value: ${formatHostError(cause).message}`,
          }),
      }).pipe(Effect.result);

      if (budgetOrErr._tag === 'Failure') {
        yield* completeRunFailure(ctx, finishedAt, budgetOrErr.failure.reason);
        return;
      }

      const budget = budgetOrErr.success;
      let value: JsonValue;
      let resultJson: string | null = null;
      let spilledPath: string | null = null;
      let preview: string | undefined;
      let hint: string | undefined;

      if (budget.kind === 'inline') {
        const parsed: unknown = JSON.parse(budget.json);
        value = isJsonValue(parsed) ? parsed : null;
        resultJson = budget.json;
      } else {
        const spillAttempt = yield* ctx.deps.workspaceHost
          .spillToThreadStorage({
            originThreadId: ctx.originThreadId,
            runId: ctx.runId,
            content: budget.json,
          })
          .pipe(Effect.result);

        if (spillAttempt._tag === 'Failure') {
          yield* completeRunFailure(ctx, finishedAt, formatHostError(spillAttempt.failure).message);
          return;
        }

        spilledPath = spillAttempt.success;
        preview = budget.preview;
        hint = budget.hint;
        value = {
          spilled: true,
          spilledPath,
          bytes: budget.bytes,
        };
      }

      const nextMachine = yield* Ref.updateAndGet(ctx.machineRef, (state) =>
        reduceRunMachine(state, { type: 'complete', at: finishedAt, error: null }),
      );
      yield* syncSweptCallsToLedger(ctx, nextMachine);
      yield* ctx.deps.ledger.finishRun(
        ctx.runId,
        { status: 'succeeded', returnBytes: budget.bytes, spilledPath, finishedAt, updatedAt: finishedAt, error: null },
        resultJson,
      );
      ctx.deps.notifyChanged(ctx.runId);

      const okResult: CompletedRunResult = {
        ok: true,
        value,
        resultJson,
        bytes: budget.bytes,
        spilledPath,
        ...(preview !== undefined ? { preview } : {}),
        ...(hint !== undefined ? { hint } : {}),
      };
      yield* Deferred.succeed(ctx.completionDeferred, okResult);
      if (yield* Ref.get(ctx.backgroundedRef)) {
        yield* sendBackgroundSummaryOnce(ctx, okResult);
      }
      return;
    }

    // Failure or interruption
    const interruptedOnly = Cause.hasInterruptsOnly(exit.cause);
    if (interruptedOnly) {
      const wasStopped = yield* Ref.get(ctx.stoppedRef);
      const nextMachine = yield* Ref.updateAndGet(ctx.machineRef, (state) =>
        wasStopped
          ? reduceRunMachine(state, { type: 'stop', at: finishedAt })
          : reduceRunMachine(state, {
              type: 'crash',
              at: finishedAt,
              reason: 'Run interrupted',
            }),
      );
      yield* syncSweptCallsToLedger(ctx, nextMachine);
      yield* ctx.deps.ledger.finishRun(
        ctx.runId,
        {
          status: wasStopped ? 'stopped' : 'interrupted',
          finishedAt,
          updatedAt: finishedAt,
          error: wasStopped ? null : 'Run interrupted',
        },
        null,
      );
      ctx.deps.notifyChanged(ctx.runId);
      const interruptedResult: CompletedRunResult = {
        ok: false,
        reason: wasStopped ? 'Run stopped' : 'Run interrupted',
        stopped: wasStopped,
      };
      yield* Deferred.succeed(ctx.completionDeferred, interruptedResult);
      if (!wasStopped && (yield* Ref.get(ctx.backgroundedRef))) {
        const hasUnknownMutations = nextMachine.calls.some((c) => c.durability === 'mutation' && c.status === 'unknown');
        yield* sendBackgroundSummaryOnce(
          ctx,
          interruptedResult,
          formatBackgroundInterruptedMessage({
            runId: ctx.runId,
            label: ctx.label,
            reason: 'Run interrupted',
            hasUnknownMutations,
            directive: ctx.directive,
          }),
        );
      }
      return;
    }

    const typedErr = Cause.findErrorOption(exit.cause);
    const reason = Option.isSome(typedErr) ? typedErr.value.reason : Cause.pretty(exit.cause);
    yield* completeRunFailure(ctx, finishedAt, reason);
  });
}

/**
 * The resume chain from `resumeRunId` back to its oldest ancestor, returned oldest first.
 * A missing ancestor ends the chain. A cycle or an over-long chain is refused.
 */
function loadResumeChain(
  deps: EngineDeps,
  resumeRunId: string,
): Effect.Effect<ReadonlyArray<RunView>, ScriptExecutionError> {
  return Effect.gen(function* () {
    const chain: RunView[] = [];
    const visited = new Set<string>();
    let nextId: string | null = resumeRunId;
    while (nextId !== null) {
      if (visited.has(nextId)) {
        return yield* new ScriptExecutionError({
          reason: `Cannot resume run "${resumeRunId}": its resume chain loops back to "${nextId}".`,
        });
      }
      if (chain.length >= MAX_RESUME_CHAIN_LENGTH) {
        return yield* new ScriptExecutionError({
          reason: `Cannot resume run "${resumeRunId}": its resume chain is longer than ${MAX_RESUME_CHAIN_LENGTH} runs.`,
        });
      }
      visited.add(nextId);
      const run: RunView | null = yield* deps.ledger.getRun(nextId);
      if (run === null) break;
      chain.push(run);
      nextId = run.resumedFromRunId ?? null;
    }
    return chain.reverse();
  });
}

function prepareReplayPlanner(
  deps: EngineDeps,
  defaults: ResolvedExecutionDefaults,
  resumeRunId: string,
): Effect.Effect<ReplayPlanner, ScriptExecutionError> {
  return Effect.gen(function* () {
    const chain = yield* loadResumeChain(deps, resumeRunId);
    const priorRun = chain[chain.length - 1];
    if (priorRun === undefined || priorRun.id !== resumeRunId) {
      return yield* new ScriptExecutionError({
        reason: `Cannot resume: prior run "${resumeRunId}" not found.`,
      });
    }
    for (const run of chain) {
      if (run.projectId !== defaults.projectId || run.environmentId !== defaults.environmentId) {
        return yield* new ScriptExecutionError({
          reason: `Cannot resume run "${resumeRunId}": project/environment mismatch with run "${run.id}".`,
        });
      }
      if (run.status === 'running') {
        return yield* new ScriptExecutionError({
          reason: `Cannot resume run "${resumeRunId}": run "${run.id}" is still running.`,
        });
      }
    }
    const journals: Array<ReadonlyArray<JournalEntryRecord>> = [];
    for (const run of chain) {
      journals.push(yield* deps.ledger.listJournalEntries(run.id));
    }
    const priorEntries = mergeAncestorJournals(journals);
    const safety = checkJournalResumeSafety(priorEntries);
    if (!safety.safe) {
      const details = safety.unknownCalls.map((c) => `#${c.seq} (${c.label}: ${c.reason})`).join(', ');
      return yield* new ScriptExecutionError({
        reason: `Codemode.UnknownMutationOutcome: cannot safely resume run "${resumeRunId}" because mutation call(s) have unknown outcome: ${details}.`,
      });
    }
    return createReplayPlanner(priorEntries);
  });
}

function resolveRunDeps(deps: EngineDeps): Effect.Effect<EngineDeps> {
  const loader = deps.config.loadConfig;
  if (loader === undefined) return Effect.succeed(deps);
  return Effect.tryPromise({
    try: () => loader(),
    catch: () => undefined,
  }).pipe(
    Effect.map((fresh) => {
      const mergedConfig: EngineConfigValue = { ...deps.config, ...fresh };
      const defaultWaitMs = Math.max(0, mergedConfig.defaultWaitMs ?? deps.defaultWaitMs);
      return {
        ...deps,
        config: mergedConfig,
        aliases: mergedConfig.aliases ?? deps.aliases,
        maxConcurrency: Math.max(1, mergedConfig.maxConcurrency ?? deps.maxConcurrency),
        returnBudgetBytes: Math.max(256, mergedConfig.returnBudgetBytes ?? deps.returnBudgetBytes),
        depthLimit: Math.max(1, mergedConfig.depthLimit ?? deps.depthLimit),
        defaultWaitMs,
        maxWaitMs: Math.max(defaultWaitMs, mergedConfig.maxWaitMs ?? deps.maxWaitMs),
      };
    }),
    Effect.catch(() => Effect.succeed(deps)),
  );
}

function makeStartRun(baseDeps: EngineDeps) {
  return Effect.fn('CodemodeEngine.startRun')(function* (
    input: StartRunInput,
  ): Effect.fn.Return<StartRunOutcome, ScriptExecutionError> {
    const deps = yield* resolveRunDeps(baseDeps);
    const depth = input.depth;
    if (depth >= deps.depthLimit) {
      return yield* new ScriptExecutionError({
        reason: `Max nesting depth (${deps.depthLimit}) reached.`,
      });
    }

    const defaults = yield* deps.workers
      .resolveDefaults(input.originThreadId)
      .pipe(
        Effect.mapError(
          (err) => new ScriptExecutionError({ reason: formatHostError(err).message }),
        ),
      );

    const originTarget = extractOriginTarget(defaults);
    const resolvedSource = yield* resolveScriptSource(deps, originTarget, {
      ...(input.code !== undefined ? { code: input.code } : {}),
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.scriptPath !== undefined ? { scriptPath: input.scriptPath } : {}),
    });
    const prepared = yield* prepareScriptSource(resolvedSource.rawCode);

    const replayPlanner =
      input.resumeRunId !== undefined
        ? yield* prepareReplayPlanner(deps, defaults, input.resumeRunId)
        : null;

    const runId = input.runId ?? `cm_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const directive = `::${RUN_DIRECTIVE}{id="${runId}"}`;
    const metaName =
      prepared.meta?.name !== undefined && prepared.meta.name.trim().length > 0
        ? prepared.meta.name.trim()
        : undefined;
    const label = input.label ?? metaName ?? input.name ?? 'bb_code';
    const startedAt = yield* Clock.currentTimeMillis;

    const effectiveWaitMs =
      input.background === true
        ? 0
        : Math.max(0, Math.min(input.waitMs ?? deps.defaultWaitMs, deps.maxWaitMs));

    const mergedInputs: Record<string, JsonValue> = {
      ...prepared.inputs,
      ...input.inputs,
    };

    const initialRun: RunView = {
      id: runId,
      originThreadId: input.originThreadId,
      projectId: defaults.projectId,
      environmentId: defaults.environmentId,
      label,
      status: 'running',
      phase: null,
      backgrounded: effectiveWaitMs === 0,
      startedAt,
      updatedAt: startedAt,
      finishedAt: null,
      returnBytes: null,
      spilledPath: null,
      error: null,
      logs: [],
      calls: [],
      resumedFromRunId: input.resumeRunId ?? null,
    };
    yield* deps.ledger.createRun(initialRun);
    deps.notifyChanged(runId);

    const stoppedRef = yield* Ref.make(false);
    const ctx: RunContext = {
      deps,
      runId,
      directive,
      label,
      originThreadId: input.originThreadId,
      depth,
      defaults,
      originTarget,
      machineRef: yield* Ref.make<RunMachineState>(initialRunMachineState(runId, startedAt)),
      callsRef: yield* Ref.make<ReadonlyMap<number, CallView>>(new Map()),
      journalRef: yield* Ref.make<ReadonlyMap<number, JournalEntryRecord>>(new Map()),
      replayPlanner,
      seqRef: yield* Ref.make(0),
      phaseBox: { current: null },
      phaseRef: yield* Ref.make<string | null>(null),
      activeClaimsRef: yield* Ref.make<ReadonlyArray<ActiveOwnershipClaim>>([]),
      backgroundedRef: yield* Ref.make(effectiveWaitMs === 0),
      notifiedRef: yield* Ref.make(false),
      stoppedRef,
      completionDeferred: yield* Deferred.make<CompletedRunResult>(),
      agentSemaphore: Semaphore.makeUnsafe(deps.maxConcurrency),
      llmSemaphore: Semaphore.makeUnsafe(MAX_CONCURRENT_LLM_CALLS),
      execSemaphore: Semaphore.makeUnsafe(MAX_CONCURRENT_EXEC_CALLS),
      logBox: { lines: 0 },
    };

    yield* Ref.update(deps.stopFlagsRef, (map) => {
      const next = new Map(map);
      next.set(runId, stoppedRef);
      return next;
    });

    const managedRun = executeRunBody(ctx, prepared.executableCode, input, mergedInputs).pipe(
      Effect.onExit((exit) => finalizeRun(ctx, exit)),
      Effect.ignore,
    );

    yield* FiberMap.run(deps.activeRuns, runId, managedRun, { onlyIfMissing: true });

    if (effectiveWaitMs === 0) {
      return { mode: 'background', runId, directive };
    }

    const raced = yield* Deferred.await(ctx.completionDeferred).pipe(
      Effect.timeoutOption(Duration.millis(effectiveWaitMs)),
    );

    if (Option.isNone(raced)) {
      const bgAt = yield* Clock.currentTimeMillis;
      yield* Ref.set(ctx.backgroundedRef, true);
      yield* deps.ledger.updateRun(runId, { backgrounded: true, updatedAt: bgAt });
      deps.notifyChanged(runId);
      // Guard against completion racing right as we flipped backgroundedRef.
      const maybeCompleted = yield* Deferred.poll(ctx.completionDeferred);
      if (Option.isSome(maybeCompleted)) {
        const outcome = yield* maybeCompleted.value;
        if (!outcome.ok && outcome.stopped) {
          return { mode: 'background', runId, directive };
        }
        yield* sendBackgroundSummaryOnce(ctx, outcome);
      }
      return { mode: 'background', runId, directive };
    }

    const outcome = raced.value;
    if (!outcome.ok) {
      return yield* new ScriptExecutionError({ runId, reason: outcome.reason });
    }
    return {
      mode: 'inline',
      runId,
      value: outcome.value,
      bytes: outcome.bytes,
      spilledPath: outcome.spilledPath,
      ...(outcome.preview !== undefined ? { preview: outcome.preview } : {}),
      ...(outcome.hint !== undefined ? { hint: outcome.hint } : {}),
      directive,
    };
  });
}

function makeStopRun(deps: EngineDeps) {
  return Effect.fn('CodemodeEngine.stopRun')(function* (runId: string): Effect.fn.Return<boolean> {
    const active = yield* FiberMap.has(deps.activeRuns, runId);
    if (!active) {
      return false;
    }
    const stopFlags = yield* Ref.get(deps.stopFlagsRef);
    const flag = stopFlags.get(runId);
    if (flag !== undefined) {
      yield* Ref.set(flag, true);
    }
    yield* FiberMap.remove(deps.activeRuns, runId);
    return true;
  });
}

/**
 * Journal status after a crash. An in-flight mutation, or a succeeded one whose result was never written,
 * may or may not have landed, so it becomes `unknown`. Other in-flight calls become `failed`.
 */
function demotedJournalStatus(entry: JournalEntryRecord): JournalEntryRecord['status'] | null {
  const inFlight = entry.status === 'running' || entry.status === 'retrying';
  if (entry.durability === 'mutation') {
    return inFlight || (entry.status === 'succeeded' && entry.resultJson === null) ? 'unknown' : null;
  }
  return inFlight ? 'failed' : null;
}

const RECONCILE_REASON = 'Process restarted while run was active';

function reconcileRun(deps: EngineDeps, run: RunView, now: number): Effect.Effect<void> {
  return Effect.gen(function* () {
    const nextMachine = reduceRunMachine(runViewToMachineState(run), { type: 'crash', at: now, reason: RECONCILE_REASON });
    const sweptBySeq = new Map(nextMachine.calls.map((mc) => [mc.seq, mc]));
    const journalBySeq = new Map((yield* deps.ledger.listJournalEntries(run.id)).map((e) => [e.seq, e]));

    let hasUnknownMutations = nextMachine.calls.some((c) => c.durability === 'mutation' && c.status === 'unknown');
    for (const call of run.calls) {
      const swept = sweptBySeq.get(call.seq);
      const entry = journalBySeq.get(call.seq);
      const demoted = entry === undefined ? null : demotedJournalStatus(entry);
      const status = demoted === 'unknown' ? 'unknown' : swept?.status ?? call.status;
      if (status === 'unknown' && call.durability === 'mutation') hasUnknownMutations = true;
      const nextCall: CallView = {
        ...call,
        status,
        finishedAt: swept?.finishedAt ?? call.finishedAt ?? now,
        error: swept?.error ?? call.error ?? (demoted === null ? null : RECONCILE_REASON),
      };
      const callChanged =
        nextCall.status !== call.status || nextCall.finishedAt !== call.finishedAt || nextCall.error !== call.error;
      const nextEntry =
        entry === undefined || demoted === null
          ? null
          : { ...entry, status: demoted, error: entry.error ?? `Interrupted: ${RECONCILE_REASON}`, updatedAt: now };
      if (callChanged || nextEntry !== null) {
        yield* deps.ledger.settleCall(run.id, nextCall, nextEntry, now);
      }
    }

    for (const threadId of new Set(run.calls.flatMap((c) => (c.threadId === null ? [] : [c.threadId])))) {
      yield* deps.workers.stopAndArchive(threadId);
    }

    yield* deps.ledger.finishRun(
      run.id,
      { status: 'interrupted', finishedAt: now, updatedAt: now, error: nextMachine.error },
      null,
    );
    deps.notifyChanged(run.id);
    if (run.backgrounded) {
      yield* deps.workers.notifyOrigin({
        threadId: run.originThreadId,
        message: formatBackgroundInterruptedMessage({
          runId: run.id,
          label: run.label,
          reason: RECONCILE_REASON,
          hasUnknownMutations,
          directive: `::${RUN_DIRECTIVE}{id="${run.id}"}`,
        }),
      });
    }
  });
}

/** Interrupts ledger runs left `running` by a previous process. Runs active in this process are skipped. */
function makeReconcileOnBoot(deps: EngineDeps) {
  return Effect.fn('CodemodeEngine.reconcileOnBoot')(function* (): Effect.fn.Return<number> {
    const running = yield* deps.ledger.listRunningRuns();
    const now = yield* Clock.currentTimeMillis;
    let reconciled = 0;
    for (const run of running) {
      if (yield* FiberMap.has(deps.activeRuns, run.id)) continue;
      yield* reconcileRun(deps, run, now);
      reconciled += 1;
    }
    return reconciled;
  });
}

function makeValidateScript(deps: EngineDeps) {
  return Effect.fn('CodemodeEngine.validateScript')(function* (
    input: ValidateScriptInput,
  ): Effect.fn.Return<ValidateScriptResult, ScriptExecutionError> {
    let target: WorkspaceTarget | null = null;
    if (input.code === undefined && (input.name !== undefined || input.scriptPath !== undefined)) {
      if (input.originThreadId === undefined || input.originThreadId.trim() === '') {
        return yield* new ScriptExecutionError({
          reason: 'originThreadId is required when validating a script by name or scriptPath.',
        });
      }
      const defaults = yield* deps.workers
        .resolveDefaults(input.originThreadId)
        .pipe(
          Effect.mapError(
            (err) => new ScriptExecutionError({ reason: formatHostError(err).message }),
          ),
        );
      target = extractOriginTarget(defaults);
    }
    const resolved = yield* resolveScriptSource(deps, target, {
      ...(input.code !== undefined ? { code: input.code } : {}),
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.scriptPath !== undefined ? { scriptPath: input.scriptPath } : {}),
    });
    const result = yield* Effect.tryPromise({
      try: () => validateScriptSource(resolved.rawCode),
      catch: (err) => new ScriptExecutionError({ reason: formatHostError(err).message }),
    });
    return {
      ...result,
      resolvedPath: resolved.resolvedPath,
    };
  });
}

function makeGetHistory(deps: EngineDeps) {
  return Effect.fn('CodemodeEngine.getHistory')(function* (
    args: GetHistoryInput,
  ): Effect.fn.Return<HistoryPage | null> {
    const run = yield* deps.ledger.getRun(args.runId);
    if (run === null) {
      return null;
    }
    const entries = yield* deps.ledger.listJournalEntries(args.runId);
    return formatHistoryPage({
      run,
      entries,
      ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
      ...(args.limit !== undefined ? { limit: args.limit } : {}),
    });
  });
}

function makeAcknowledgeRun(deps: EngineDeps) {
  return Effect.fn('CodemodeEngine.acknowledgeRun')(function* (args: {
    readonly runId: string;
    readonly readerThreadId: string;
  }): Effect.fn.Return<void> {
    const run = yield* deps.ledger.getRun(args.runId);
    if (run === null || run.status === 'running' || run.originThreadId !== args.readerThreadId) {
      return;
    }
    yield* Ref.update(deps.acknowledgedRunsRef, (set) => addBoundedSet(set, args.runId));
    yield* deleteQueuedNotificationIfPresent(deps, args.runId);
  });
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const workers = yield* Workers;
    const workspaceHost = yield* WorkspaceHost;
    const synth = yield* Synth;
    const mcpBridge = yield* McpBridge;
    const ledger = yield* Ledger;
    const config = yield* EngineConfig;

    const defaultWaitMs = Math.max(0, config.defaultWaitMs ?? DEFAULT_WAIT_MS);
    const deps: EngineDeps = {
      workers,
      workspaceHost,
      synth,
      mcpBridge,
      ledger,
      config,
      aliases: config.aliases ?? {},
      maxConcurrency: Math.max(1, config.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY),
      returnBudgetBytes: Math.max(256, config.returnBudgetBytes ?? DEFAULT_RETURN_BUDGET_BYTES),
      depthLimit: Math.max(1, config.depthLimit ?? DEFAULT_DEPTH_LIMIT),
      defaultWaitMs,
      maxWaitMs: Math.max(defaultWaitMs, config.maxWaitMs ?? MAX_WAIT_MS),
      activeRuns: yield* FiberMap.make<string>(),
      breakerRef: yield* Ref.make<BreakerState>({}),
      stopFlagsRef: yield* Ref.make<ReadonlyMap<string, Ref.Ref<boolean>>>(new Map()),
      queuedNotificationsRef: yield* Ref.make<
        ReadonlyMap<string, { readonly threadId: string; readonly queuedMessageId: string }>
      >(new Map()),
      acknowledgedRunsRef: yield* Ref.make<ReadonlySet<string>>(new Set()),
      notifyChanged: (runId: string) => {
        config.onRunChanged?.(runId);
      },
    };

    return Service.of({
      startRun: makeStartRun(deps),
      stopRun: makeStopRun(deps),
      reconcileOnBoot: makeReconcileOnBoot(deps),
      validateScript: makeValidateScript(deps),
      getHistory: makeGetHistory(deps),
      acknowledgeRun: makeAcknowledgeRun(deps),
    });
  }),
);

export * as CodemodeEngine from './engine.ts';
