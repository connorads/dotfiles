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
  StructuredSchemaCompileError,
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
  readonly depth?: number;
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
  readonly validateScript?: (
    input: ValidateScriptInput,
  ) => Effect.Effect<ValidateScriptResult, ScriptExecutionError>;
  readonly getHistory?: (args: GetHistoryInput) => Effect.Effect<HistoryPage | null>;
  readonly acknowledgeRun?: (args: {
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
  readonly isolation: 'shared' | 'worktree';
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
  readonly closeDeferred: Deferred.Deferred<void>;
  readonly sessionThreadScope: Scope.Closeable;
  readonly sessionWorktreeScope: Scope.Closeable;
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

function normalizeWorkerOptions(
  first: unknown,
  second: unknown,
  defaultLabel: string,
): NormalizedWorkerOptions {
  let prompt = '';
  let opts: Record<string, unknown> = {};
  if (typeof first === 'string') {
    prompt = first;
    if (isPlainRecord(second)) {
      opts = second;
    }
  } else if (isPlainRecord(first)) {
    opts = first;
    if (typeof opts['prompt'] === 'string') {
      prompt = opts['prompt'];
    }
  }

  const label = asOptionalString(opts['label']) ?? defaultLabel;
  const model = asOptionalString(opts['model']);
  const providerId = asOptionalString(opts['providerId']) ?? asOptionalString(opts['provider']);
  const reasoningLevel =
    asOptionalString(opts['reasoningLevel']) ?? asOptionalString(opts['reasoning']);
  const permissionMode = asPermissionMode(opts['permissionMode']);
  const isolation = opts['isolation'] === 'worktree' ? 'worktree' : 'shared';
  const baseBranch = asOptionalString(opts['baseBranch']);
  const owns = asStringArray(opts['owns']);
  const schema = isPlainRecord(opts['schema']) ? opts['schema'] : null;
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
}

function normalizeLlmOptions(first: unknown, second: unknown): {
  readonly prompt: string;
  readonly label: string;
  readonly system?: string;
  readonly input?: JsonValue;
  readonly schema: Record<string, unknown> | null;
  readonly model?: string;
  readonly maxTokens?: number;
} {
  let prompt = '';
  let opts: Record<string, unknown> = {};
  if (typeof first === 'string') {
    prompt = first;
    if (isPlainRecord(second)) {
      opts = second;
    }
  } else if (isPlainRecord(first)) {
    opts = first;
    if (typeof opts['prompt'] === 'string') {
      prompt = opts['prompt'];
    }
  }

  const label = asOptionalString(opts['label']) ?? 'llm';
  const system = asOptionalString(opts['system']);
  const schema = isPlainRecord(opts['schema']) ? opts['schema'] : null;
  const model = asOptionalString(opts['model']);
  const maxTokens = asOptionalNumber(opts['maxTokens']);
  const hasInput = Object.hasOwn(opts, 'input') && opts['input'] !== undefined;

  return {
    prompt,
    label,
    ...(system !== undefined ? { system } : {}),
    ...(hasInput ? { input: opts['input'] as JsonValue } : {}),
    schema,
    ...(model !== undefined ? { model } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
  };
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
    if (pending !== null && deps.workers.cancelQueuedNotification !== undefined) {
      yield* deps.workers.cancelQueuedNotification(pending);
    }
  });
}

function sendBackgroundSummaryOnce(
  ctx: RunContext,
  outcome: CompletedRunResult,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const already = yield* Ref.getAndSet(ctx.notifiedRef, true);
    if (already) return;
    const acknowledgedBefore = (yield* Ref.get(ctx.deps.acknowledgedRunsRef)).has(ctx.runId);
    if (acknowledgedBefore) return;
    const message = outcome.ok
      ? formatBackgroundSuccessMessage(ctx, outcome)
      : `Code Mode run "${ctx.label}" (${ctx.runId}) failed: ${outcome.reason}\n${ctx.directive}`;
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

function recordJournal(deps: EngineDeps, entry: JournalEntryRecord): Effect.Effect<void> {
  return deps.ledger.recordJournalEntry !== undefined
    ? deps.ledger.recordJournalEntry(entry)
    : Effect.void;
}

function listJournal(
  deps: EngineDeps,
  runId: string,
): Effect.Effect<ReadonlyArray<JournalEntryRecord>> {
  return deps.ledger.listJournalEntries !== undefined
    ? deps.ledger.listJournalEntries(runId)
    : Effect.succeed([]);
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

function parseJournalResult<A>(resultJson: string | null): A {
  if (resultJson === null) {
    return null as A;
  }
  return JSON.parse(resultJson) as A;
}

function writeJournalEntry(ctx: RunContext, entry: JournalEntryRecord): Effect.Effect<void> {
  return Effect.gen(function* () {
    yield* Ref.update(ctx.journalRef, (map) => {
      const next = new Map(map);
      next.set(entry.seq, entry);
      return next;
    });
    yield* recordJournal(ctx.deps, entry);
  });
}

function updateJournalEntry(
  ctx: RunContext,
  seq: number,
  patch: Partial<Pick<JournalEntryRecord, 'status' | 'resultJson' | 'error' | 'threadId' | 'updatedAt'>>,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const updated = yield* Ref.modify(ctx.journalRef, (map) => {
      const existing = map.get(seq);
      if (existing === undefined) {
        return [null, map] as const;
      }
      const nextEntry: JournalEntryRecord = { ...existing, ...patch };
      const nextMap = new Map(map);
      nextMap.set(seq, nextEntry);
      return [nextEntry, nextMap] as const;
    });
    if (updated !== null) {
      yield* recordJournal(ctx.deps, updated);
    }
  });
}

function syncSweptCallsToLedger(
  ctx: RunContext,
  nextMachine: RunMachineState,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const currentCalls = yield* Ref.get(ctx.callsRef);
    const updatedMap = new Map(currentCalls);
    const changedCalls: CallView[] = [];
    for (const mc of nextMachine.calls) {
      const existing = updatedMap.get(mc.seq);
      if (existing === undefined) continue;
      if (
        existing.status !== mc.status ||
        existing.finishedAt !== mc.finishedAt ||
        existing.error !== mc.error
      ) {
        const updated: CallView = {
          ...existing,
          status: mc.status,
          finishedAt: mc.finishedAt,
          error: mc.error,
        };
        updatedMap.set(mc.seq, updated);
        changedCalls.push(updated);
      }
    }
    if (changedCalls.length > 0) {
      yield* Ref.set(ctx.callsRef, updatedMap);
      for (const call of changedCalls) {
        yield* ctx.deps.ledger.upsertCall(ctx.runId, call);
      }
    }
    const currentJournal = yield* Ref.get(ctx.journalRef);
    for (const mc of nextMachine.calls) {
      const entry = currentJournal.get(mc.seq);
      if (entry === undefined) continue;
      if (entry.status !== 'running' && entry.status !== 'retrying') continue;
      if (entry.status !== mc.status || entry.error !== mc.error) {
        yield* updateJournalEntry(ctx, mc.seq, {
          status: mc.status,
          error: mc.error,
          updatedAt: mc.finishedAt ?? nextMachine.finishedAt ?? entry.updatedAt,
        });
      }
    }
  });
}

function allocateCallSeq(ctx: RunContext): Effect.Effect<number> {
  return Ref.updateAndGet(ctx.seqRef, (n) => n + 1);
}

function dispatchCallWithSeq(
  ctx: RunContext,
  seq: number,
  spec: DispatchCallSpec,
): Effect.Effect<CallView> {
  return Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const currentPhase = ctx.phaseBox.current;
    const call: CallView = {
      id: `${ctx.runId}_c${seq}`,
      seq,
      kind: spec.kind,
      durability: spec.durability,
      label: spec.label,
      phase: currentPhase,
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
    yield* Ref.update(ctx.machineRef, (state) =>
      reduceRunMachine(state, {
        type: 'dispatch',
        seq,
        label: spec.label,
        durability: spec.durability,
        at: now,
      }),
    );
    yield* Ref.update(ctx.callsRef, (map) => {
      const next = new Map(map);
      next.set(seq, call);
      return next;
    });
    yield* ctx.deps.ledger.upsertCall(ctx.runId, call);
    if (spec.argsHash !== undefined) {
      yield* writeJournalEntry(ctx, {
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
      });
    }
    yield* ctx.deps.ledger.updateRun(ctx.runId, { updatedAt: now });
    ctx.deps.notifyChanged(ctx.runId);
    return call;
  });
}

function recordCachedCall<A>(
  ctx: RunContext,
  args: {
    readonly seq: number;
    readonly kind: CallKind;
    readonly durability: CallDurability;
    readonly label: string;
    readonly argsHash: string;
    readonly inputJson?: string | null;
    readonly resultJson: string | null;
    readonly threadId: string | null;
    readonly providerId?: string | null;
    readonly model?: string | null;
    readonly reasoningLevel?: string | null;
    readonly clampedFull?: boolean;
  },
): Effect.Effect<A> {
  return Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const currentPhase = ctx.phaseBox.current;
    const call: CallView = {
      id: `${ctx.runId}_c${args.seq}`,
      seq: args.seq,
      kind: args.kind,
      durability: args.durability,
      label: args.label,
      phase: currentPhase,
      status: 'succeeded',
      providerId: args.providerId ?? null,
      model: args.model ?? null,
      reasoningLevel: args.reasoningLevel ?? null,
      threadId: args.threadId,
      worktreeBranch: null,
      clampedFull: args.clampedFull ?? false,
      breakerTripped: false,
      startedAt: now,
      finishedAt: now,
      error: null,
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
    yield* Ref.update(ctx.callsRef, (map) => {
      const next = new Map(map);
      next.set(args.seq, call);
      return next;
    });
    yield* ctx.deps.ledger.upsertCall(ctx.runId, call);
    yield* writeJournalEntry(ctx, {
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
    });
    yield* ctx.deps.ledger.updateRun(ctx.runId, { updatedAt: now });
    ctx.deps.notifyChanged(ctx.runId);
    return parseJournalResult<A>(args.resultJson);
  });
}

function updateCallState(
  ctx: RunContext,
  seq: number,
  patch: Partial<CallView>,
  event?: CallStateEvent,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (event !== undefined) {
      yield* Ref.update(ctx.machineRef, (state) => {
        switch (event.type) {
          case 'settle':
            return reduceRunMachine(state, { type: 'settle', seq, at: now });
          case 'fail':
            return reduceRunMachine(state, {
              type: 'fail',
              seq,
              at: now,
              error: event.error,
            });
          case 'retrying':
            return reduceRunMachine(state, {
              type: 'retrying',
              seq,
              at: now,
              reason: event.reason,
            });
          case 'cancel':
            return reduceRunMachine(state, { type: 'cancel', seq, at: now });
        }
      });
    }
    const updated = yield* Ref.modify(ctx.callsRef, (map) => {
      const existing = map.get(seq);
      if (existing === undefined) {
        return [null, map] as const;
      }
      const nextCall: CallView = { ...existing, ...patch };
      const nextMap = new Map(map);
      nextMap.set(seq, nextCall);
      return [nextCall, nextMap] as const;
    });
    if (updated !== null) {
      yield* ctx.deps.ledger.upsertCall(ctx.runId, updated);
      yield* ctx.deps.ledger.updateRun(ctx.runId, { updatedAt: now });
      ctx.deps.notifyChanged(ctx.runId);
    }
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
    yield* updateCallState(
      ctx,
      seq,
      {
        status: 'succeeded',
        ...(threadId !== undefined ? { threadId } : {}),
        finishedAt: now,
        error: null,
      },
      { type: 'settle' },
    );
    yield* updateJournalEntry(ctx, seq, {
      status: 'succeeded',
      resultJson: serializeJournalResult(result),
      error: null,
      ...(threadId !== undefined ? { threadId } : {}),
      updatedAt: now,
    });
  });
}

function recordSpawnedThread(ctx: RunContext, seq: number, threadId: string): Effect.Effect<void> {
  return Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    yield* updateCallState(ctx, seq, { threadId });
    yield* updateJournalEntry(ctx, seq, { threadId, updatedAt: now });
  });
}

function failCallWithError(ctx: RunContext, seq: number, err: unknown): Effect.Effect<void> {
  return Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const message = formatHostError(err).message;
    const errThreadId = err instanceof WorkerFailed && err.threadId ? err.threadId : undefined;
    yield* updateCallState(
      ctx,
      seq,
      {
        status: 'failed',
        ...(errThreadId !== undefined ? { threadId: errThreadId } : {}),
        finishedAt: now,
        error: message,
      },
      { type: 'fail', error: message },
    );
    yield* updateJournalEntry(ctx, seq, {
      status: 'failed',
      ...(errThreadId !== undefined ? { threadId: errThreadId } : {}),
      error: message,
      updatedAt: now,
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
    const nextStatus = isMutation ? 'unknown' : 'cancelled';
    const reason = isMutation
      ? 'Interrupted while mutation was in flight'
      : 'Call interrupted';
    if (isMutation) {
      yield* updateCallState(ctx, seq, {
        status: nextStatus,
        finishedAt: now,
        error: reason,
      });
    } else {
      yield* updateCallState(
        ctx,
        seq,
        {
          status: nextStatus,
          finishedAt: now,
          error: reason,
        },
        { type: 'cancel' },
      );
    }
    yield* updateJournalEntry(ctx, seq, {
      status: nextStatus,
      error: reason,
      updatedAt: now,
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

function snapshotDirtyFiles(
  ctx: RunContext,
  target: WorkspaceTarget | null,
): Effect.Effect<ReadonlySet<string>> {
  if (target === null) {
    return Effect.succeed(new Set<string>());
  }
  return ctx.deps.workspaceHost.diff(target).pipe(
    Effect.map((d) => new Set(d.files.map((f) => f.path))),
    Effect.catch(() => Effect.succeed(new Set<string>())),
  );
}

function verifyOwnershipDiff(
  ctx: RunContext,
  args: {
    readonly target: WorkspaceTarget | null;
    readonly owns: ReadonlyArray<string>;
    readonly ownerLabel: string;
    readonly baselineFiles: ReadonlySet<string>;
  },
): Effect.Effect<void, OwnershipConflict> {
  return Effect.gen(function* () {
    if (args.owns.length === 0 || args.target === null) return;
    const postDiff = yield* ctx.deps.workspaceHost
      .diff(args.target)
      .pipe(Effect.catch(() => Effect.succeed({ files: [], patch: '' })));
    const newlyChanged = postDiff.files
      .map((f) => f.path)
      .filter((file) => !args.baselineFiles.has(file));
    const audit = auditOwnershipDiff(args.owns, newlyChanged);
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
        yield* updateCallState(
          ctx,
          seq,
          {
            status: 'retrying',
            breakerTripped: false,
            error: retryReason,
          },
          { type: 'retrying', reason: retryReason },
        );
        yield* updateJournalEntry(ctx, seq, {
          status: 'retrying',
          error: retryReason,
          updatedAt: now,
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
      yield* updateCallState(
        ctx,
        seq,
        {
          status: 'failed',
          breakerTripped: true,
          finishedAt: now,
          error: formatted,
        },
        { type: 'fail', error: formatted },
      );
      yield* updateJournalEntry(ctx, seq, {
        status: 'failed',
        error: formatted,
        updatedAt: now,
      });
      return;
    }

    yield* updateCallState(
      ctx,
      seq,
      {
        status: 'failed',
        finishedAt: now,
        error: formatted,
      },
      { type: 'fail', error: formatted },
    );
    yield* updateJournalEntry(ctx, seq, {
      status: 'failed',
      error: formatted,
      updatedAt: now,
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
      yield* updateCallState(
        ctx,
        seq,
        {
          status: 'failed',
          breakerTripped: true,
          finishedAt: now,
          error: message,
        },
        { type: 'fail', error: message },
      );
      yield* updateJournalEntry(ctx, seq, {
        status: 'failed',
        error: message,
        updatedAt: now,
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
      resources.lease = yield* ctx.deps.workspaceHost
        .acquireWorktree({
          projectId: ctx.defaults.projectId,
          hostId: ctx.defaults.hostId,
          label: opts.label,
          ...(opts.baseBranch !== undefined ? { baseBranch: opts.baseBranch } : {}),
        })
        .pipe(
          Scope.provide(resources.callWorktreeScope),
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

    const baselineDirty =
      opts.owns.length > 0 && opts.isolation !== 'worktree'
        ? yield* snapshotDirtyFiles(ctx, auditTarget)
        : new Set<string>();

    resources.callThreadScope = yield* Scope.fork(scopes.sessionsScope);

    const turnResult = yield* ctx.agentSemaphore
      .withPermit(
        Effect.acquireRelease(
          ctx.deps.workers.spawnAndWait({
            runId: ctx.runId,
            callId: call.id,
            originThreadId: ctx.originThreadId,
            projectId: ctx.defaults.projectId ?? '',
            environmentId: targetEnvironmentId ?? '',
            label: opts.label,
            prompt: opts.prompt,
            providerId: resolved.providerId,
            model: resolved.model,
            reasoningLevel: resolved.reasoningLevel,
            permissionMode: resolved.permissionMode,
            schema: compiled?.toolSchema ?? null,
            depth: ctx.depth + 1,
            keepOpen: false,
            onSpawned: (threadId) => recordSpawnedThread(ctx, call.seq, threadId),
            ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
          }),
          (result) => ctx.deps.workers.stopAndArchive(result.threadId),
        ).pipe(Scope.provide(resources.callThreadScope)),
      )
      .pipe(
        Effect.tapError((err) =>
          handleWorkerRateLimit(ctx, {
            seq: call.seq,
            providerId: resolved.providerId,
            model: resolved.model,
            err,
          }),
        ),
        Effect.onInterrupt(() => interruptCall(ctx, call.seq, 'agent')),
      );

    yield* updateCallState(ctx, call.seq, { threadId: turnResult.threadId });

    if (opts.owns.length > 0 && opts.isolation !== 'worktree') {
      yield* verifyOwnershipDiff(ctx, {
        target: auditTarget,
        owns: opts.owns,
        ownerLabel: opts.label,
        baselineFiles: baselineDirty,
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
    const opts = normalizeWorkerOptions(first, second, 'agent');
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

    const turnBaseline =
      sh.opts.owns.length > 0 && sh.opts.isolation !== 'worktree'
        ? yield* snapshotDirtyFiles(sh.ctx, sh.sessionTarget)
        : new Set<string>();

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

    if (sh.opts.owns.length > 0 && sh.opts.isolation !== 'worktree') {
      yield* verifyOwnershipDiff(sh.ctx, {
        target: sh.sessionTarget,
        owns: sh.opts.owns,
        ownerLabel: sh.opts.label,
        baselineFiles: turnBaseline,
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

function sessionCloseEffect(sh: SessionHandleContext): Effect.Effect<void> {
  return Effect.gen(function* () {
    const wasClosed = yield* Ref.getAndSet(sh.closedRef, true);
    if (wasClosed) {
      yield* Deferred.await(sh.closeDeferred);
      return;
    }
    yield* Effect.ensuring(
      Effect.gen(function* () {
        // Archive thread strictly BEFORE deleting its worktree.
        yield* Scope.close(sh.sessionThreadScope, Exit.void);
        yield* Scope.close(sh.sessionWorktreeScope, Exit.void);
      }),
      Deferred.succeed(sh.closeDeferred, undefined).pipe(Effect.ignore),
    );
  });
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
          sh.ctx.deps.workspaceHost.exec(sh.sessionTarget, cmd, parsed),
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
    close: () => sh.runHostPromise(sessionCloseEffect(sh)),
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
      resources.lease = yield* ctx.deps.workspaceHost
        .acquireWorktree({
          projectId: ctx.defaults.projectId,
          hostId: ctx.defaults.hostId,
          label: opts.label,
          ...(opts.baseBranch !== undefined ? { baseBranch: opts.baseBranch } : {}),
        })
        .pipe(
          Scope.provide(resources.sessionWorktreeScope),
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

    const baselineDirty =
      opts.owns.length > 0 && opts.isolation !== 'worktree'
        ? yield* snapshotDirtyFiles(ctx, sessionTarget)
        : new Set<string>();

    const spawned = yield* ctx.agentSemaphore
      .withPermit(
        Effect.acquireRelease(
          ctx.deps.workers.spawnAndWait({
            runId: ctx.runId,
            callId: openCall.id,
            originThreadId: ctx.originThreadId,
            projectId: ctx.defaults.projectId ?? '',
            environmentId: sessionTarget.environmentId,
            label: opts.label,
            prompt: opts.prompt,
            providerId: resolved.providerId,
            model: resolved.model,
            reasoningLevel: resolved.reasoningLevel,
            permissionMode: resolved.permissionMode,
            schema: compiled?.toolSchema ?? null,
            depth: ctx.depth + 1,
            keepOpen: true,
            onSpawned: (threadId) => recordSpawnedThread(ctx, openCall.seq, threadId),
            ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
          }),
          (result) => ctx.deps.workers.stopAndArchive(result.threadId),
        ).pipe(Scope.provide(resources.sessionThreadScope)),
      )
      .pipe(
        Effect.tapError((err) =>
          handleWorkerRateLimit(ctx, {
            seq: openCall.seq,
            providerId: resolved.providerId,
            model: resolved.model,
            err,
          }),
        ),
        Effect.onInterrupt(() => interruptCall(ctx, openCall.seq, 'agent')),
      );

    if (opts.owns.length > 0 && opts.isolation !== 'worktree') {
      yield* verifyOwnershipDiff(ctx, {
        target: sessionTarget,
        owns: opts.owns,
        ownerLabel: opts.label,
        baselineFiles: baselineDirty,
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
    const closeDeferred = yield* Deferred.make<void>();

    return makeSessionHandle({
      ctx,
      opts,
      resolved,
      lease: resources.lease,
      sessionTarget,
      threadId: spawned.threadId,
      closedRef,
      closeDeferred,
      sessionThreadScope: resources.sessionThreadScope,
      sessionWorktreeScope: resources.sessionWorktreeScope,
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
    const opts = normalizeWorkerOptions(rawOpts, undefined, 'session');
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
    const opts = normalizeLlmOptions(first, second);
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
      return yield* recordCachedCall<JsonValue | string>(ctx, {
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

    const raw = yield* ctx.deps.synth
      .complete({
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
      })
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

function wrapHostCall<A, E>(
  ctx: RunContext,
  runHostPromise: RunHostPromise,
  meta: {
    readonly kind: CallKind;
    readonly durability: CallDurability;
    readonly label: string;
    readonly payload: unknown;
  },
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
        return yield* recordCachedCall<A>(ctx, {
          seq,
          kind: meta.kind,
          durability: meta.durability,
          label: meta.label,
          argsHash,
          inputJson,
          resultJson: replayMatch.resultJson,
          threadId: replayMatch.threadId,
        });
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
  const hasCode = typeof ref['code'] === 'string';
  const hasScript = typeof ref['script'] === 'string';
  if (hasCode && hasScript) {
    return Effect.fail(
      new ScriptExecutionError({
        reason: 'workflow() reference must not specify both code and script.',
      }),
    );
  }
  const code = hasCode
    ? (ref['code'] as string)
    : hasScript
      ? (ref['script'] as string)
      : undefined;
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
          args: subArgs === undefined ? null : (subArgs as JsonValue),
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
  return Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    yield* ctx.deps.ledger.appendLog(ctx.runId, line);
    yield* ctx.deps.ledger.updateRun(ctx.runId, { updatedAt: now });
    ctx.deps.notifyChanged(ctx.runId);
  });
}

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
          },
          Effect.flatMap(requireOriginTarget(ctx, 'workspace.exec'), (target) =>
            ctx.deps.workspaceHost.exec(target, cmd, parsed),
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
      enqueueMeta(recordLogLine(ctx, line));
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
    yield* ctx.deps.ledger.updateRun(ctx.runId, {
      status: 'failed',
      finishedAt,
      updatedAt: finishedAt,
      error: reason,
    });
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
        value = JSON.parse(budget.json) as JsonValue;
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
      yield* ctx.deps.ledger.updateRun(ctx.runId, {
        status: 'succeeded',
        returnBytes: budget.bytes,
        spilledPath,
        resultJson,
        finishedAt,
        updatedAt: finishedAt,
        error: null,
      });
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
      yield* ctx.deps.ledger.updateRun(ctx.runId, {
        status: wasStopped ? 'stopped' : 'interrupted',
        finishedAt,
        updatedAt: finishedAt,
        error: wasStopped ? null : 'Run interrupted',
      });
      ctx.deps.notifyChanged(ctx.runId);
      yield* Deferred.succeed(ctx.completionDeferred, {
        ok: false,
        reason: wasStopped ? 'Run stopped' : 'Run interrupted',
        stopped: wasStopped,
      });
      return;
    }

    const typedErr = Cause.findErrorOption(exit.cause);
    const reason = Option.isSome(typedErr) ? typedErr.value.reason : Cause.pretty(exit.cause);
    yield* completeRunFailure(ctx, finishedAt, reason);
  });
}

function prepareReplayPlanner(
  deps: EngineDeps,
  defaults: ResolvedExecutionDefaults,
  resumeRunId: string,
): Effect.Effect<ReplayPlanner, ScriptExecutionError> {
  return Effect.gen(function* () {
    const priorRun = yield* deps.ledger.getRun(resumeRunId);
    if (priorRun === null) {
      return yield* new ScriptExecutionError({
        reason: `Cannot resume: prior run "${resumeRunId}" not found.`,
      });
    }
    if (
      priorRun.projectId !== defaults.projectId ||
      priorRun.environmentId !== defaults.environmentId
    ) {
      return yield* new ScriptExecutionError({
        reason: `Cannot resume run "${resumeRunId}": project/environment mismatch.`,
      });
    }
    if (priorRun.status === 'running') {
      return yield* new ScriptExecutionError({
        reason: `Cannot resume run "${resumeRunId}": run is still running.`,
      });
    }
    const priorEntries = yield* listJournal(deps, resumeRunId);
    const safety = checkJournalResumeSafety(priorEntries);
    if (!safety.safe) {
      const details = safety.unknownCalls.map((c) => `#${c.seq} (${c.label})`).join(', ');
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
    const depth = input.depth ?? 0;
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

function makeReconcileOnBoot(deps: EngineDeps) {
  return Effect.fn('CodemodeEngine.reconcileOnBoot')(function* (): Effect.fn.Return<number> {
    const running = yield* deps.ledger.listRunningRuns();
    const now = yield* Clock.currentTimeMillis;

    for (const run of running) {
      const currentMachine = runViewToMachineState(run);
      const nextMachine = reduceRunMachine(currentMachine, {
        type: 'crash',
        at: now,
        reason: 'Process restarted while run was active',
      });

      const threadIds = new Set<string>();
      const callsBySeq = new Map(run.calls.map((c) => [c.seq, c]));
      const journalEntries = yield* listJournal(deps, run.id);
      const journalBySeq = new Map(journalEntries.map((e) => [e.seq, e]));

      for (const call of run.calls) {
        if (call.threadId !== null) {
          threadIds.add(call.threadId);
        }
      }

      for (const mc of nextMachine.calls) {
        const existing = callsBySeq.get(mc.seq);
        if (existing !== undefined) {
          if (
            existing.status !== mc.status ||
            existing.finishedAt !== mc.finishedAt ||
            existing.error !== mc.error
          ) {
            yield* deps.ledger.upsertCall(run.id, {
              ...existing,
              status: mc.status,
              finishedAt: mc.finishedAt,
              error: mc.error,
            });
          }
        }
        const entry = journalBySeq.get(mc.seq);
        if (entry !== undefined && (entry.status !== mc.status || entry.error !== mc.error)) {
          yield* recordJournal(deps, {
            ...entry,
            status: mc.status,
            error: mc.error,
            updatedAt: now,
          });
        }
      }

      for (const threadId of threadIds) {
        yield* deps.workers.stopAndArchive(threadId);
      }

      yield* deps.ledger.updateRun(run.id, {
        status: 'interrupted',
        finishedAt: now,
        updatedAt: now,
        error: nextMachine.error,
      });
      deps.notifyChanged(run.id);
    }

    return running.length;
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
    const entries = yield* listJournal(deps, args.runId);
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
