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
} from './core.ts';
import {
  BreakerOpen,
  HostExecFailed,
  OwnershipConflict,
  PermissionEscalation,
  SchemaInvalid,
  ScriptExecutionError,
  WorktreeFailed,
} from './errors.ts';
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

export const DEFAULT_MAX_CONCURRENCY = 6;
export const DEFAULT_DEPTH_LIMIT = 2;
export const DEFAULT_WAIT_MS = 60_000;
export const MAX_WAIT_MS = 120_000;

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
  readonly code: string;
  readonly label?: string;
  readonly args?: JsonValue;
  readonly inputs?: Readonly<Record<string, JsonValue>>;
  readonly waitMs?: number;
  readonly background?: boolean;
  readonly timeoutMs?: number;
  readonly depth?: number;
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
}

export class Service extends Context.Service<Service, Interface>()('@bb-codemode/Engine') {}

type CompletedRunResult =
  | {
      readonly ok: true;
      readonly value: JsonValue;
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
  readonly seqRef: Ref.Ref<number>;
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

function sendBackgroundSummaryOnce(
  ctx: RunContext,
  outcome: CompletedRunResult,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const already = yield* Ref.getAndSet(ctx.notifiedRef, true);
    if (already) return;
    const message = outcome.ok
      ? outcome.spilledPath !== null
        ? `Code Mode run "${ctx.label}" (${ctx.runId}) finished (${outcome.bytes} B; spilled to ${outcome.spilledPath}).\n${ctx.directive}`
        : `Code Mode run "${ctx.label}" (${ctx.runId}) finished (${outcome.bytes} B).\n${ctx.directive}`
      : `Code Mode run "${ctx.label}" (${ctx.runId}) failed: ${outcome.reason}\n${ctx.directive}`;
    yield* ctx.deps.workers.notifyOrigin({
      threadId: ctx.originThreadId,
      message,
    });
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
  });
}

function dispatchCall(ctx: RunContext, spec: DispatchCallSpec): Effect.Effect<CallView> {
  return Effect.gen(function* () {
    const seq = yield* Ref.updateAndGet(ctx.seqRef, (n) => n + 1);
    const now = yield* Clock.currentTimeMillis;
    const currentPhase = yield* Ref.get(ctx.phaseRef);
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
    yield* ctx.deps.ledger.updateRun(ctx.runId, { updatedAt: now });
    ctx.deps.notifyChanged(ctx.runId);
    return call;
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

function failCallWithError(ctx: RunContext, seq: number, err: unknown): Effect.Effect<void> {
  return Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const message = formatHostError(err).message;
    yield* updateCallState(
      ctx,
      seq,
      {
        status: 'failed',
        finishedAt: now,
        error: message,
      },
      { type: 'fail', error: message },
    );
  });
}

function recordFailedWorkerResolution(
  ctx: RunContext,
  args: {
    readonly kind: 'agent' | 'session';
    readonly opts: NormalizedWorkerOptions;
    readonly lease: WorktreeLease | null;
    readonly err: unknown;
  },
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const failedCall = yield* dispatchCall(ctx, {
      kind: args.kind,
      durability: 'agent',
      label: args.opts.label,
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
      yield* updateCallState(
        ctx,
        seq,
        {
          status: 'failed',
          breakerTripped: true,
          finishedAt: now,
          error: formatHostError(err).message,
        },
        { type: 'fail', error: formatHostError(err).message },
      );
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

function runAgentBody(
  ctx: RunContext,
  args: {
    readonly scopes: RunScopes;
    readonly opts: NormalizedWorkerOptions;
    readonly compiled: CompiledStructuredSchema | null;
    readonly resources: AgentCallResources;
  },
) {
  const { scopes, opts, compiled, resources } = args;
  return Effect.gen(function* () {
    let targetEnvironmentId = ctx.defaults.environmentId;
    let auditTarget = ctx.originTarget;

    if (opts.isolation === 'worktree') {
      if (ctx.defaults.projectId === null || ctx.defaults.hostId === null) {
        return yield* new WorktreeFailed({
          phase: 'create',
          environmentId: null,
          reason: 'Worktree isolation requires projectId and hostId on the origin thread.',
        });
      }
      resources.callWorktreeScope = yield* Scope.fork(scopes.worktreesScope);
      resources.lease = yield* ctx.deps.workspaceHost
        .acquireWorktree({
          projectId: ctx.defaults.projectId,
          hostId: ctx.defaults.hostId,
          label: opts.label,
          ...(opts.baseBranch !== undefined ? { baseBranch: opts.baseBranch } : {}),
        })
        .pipe(Scope.provide(resources.callWorktreeScope));
      targetEnvironmentId = resources.lease.environmentId;
      auditTarget = {
        hostId: resources.lease.hostId,
        rootPath: resources.lease.path,
        environmentId: resources.lease.environmentId,
      };
    } else if (opts.owns.length > 0) {
      resources.claimId = yield* acquireOwnershipClaim(ctx, opts.label, opts.owns);
    }

    const resolved = yield* resolveWorkerTargetAndClamp(ctx, opts, targetEnvironmentId).pipe(
      Effect.tapError((err) =>
        recordFailedWorkerResolution(ctx, {
          kind: 'agent',
          opts,
          lease: resources.lease,
          err,
        }),
      ),
    );

    const call = yield* dispatchCall(ctx, {
      kind: 'agent',
      durability: 'agent',
      label: opts.label,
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

    const now = yield* Clock.currentTimeMillis;
    yield* updateCallState(
      ctx,
      call.seq,
      {
        status: 'succeeded',
        threadId: turnResult.threadId,
        finishedAt: now,
        error: null,
      },
      { type: 'settle' },
    );

    return {
      text: turnResult.text,
      value: validatedValue,
      threadId: turnResult.threadId,
      provider: resolved.providerId,
      model: resolved.model,
      clampedFull: resolved.clampedFull,
    };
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
    const resources: AgentCallResources = {
      lease: null,
      callWorktreeScope: null,
      callThreadScope: null,
      claimId: null,
    };
    return yield* runAgentBody(ctx, { scopes, opts, compiled, resources }).pipe(
      Effect.ensuring(cleanupAgentCallResources(ctx, resources)),
    );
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
    const compiledSend = yield* compileSchemaOrFail(`${sh.opts.label}:send`, sendSchema);
    const call = yield* dispatchCall(sh.ctx, {
      kind: 'session_send',
      durability: 'agent',
      label: `${sh.opts.label}:send`,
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
      );

    if (sh.opts.owns.length > 0 && sh.opts.isolation !== 'worktree') {
      yield* verifyOwnershipDiff(sh.ctx, {
        target: sh.sessionTarget,
        owns: sh.opts.owns,
        ownerLabel: sh.opts.label,
        baselineFiles: turnBaseline,
      });
    }

    let validatedValue: JsonValue = turn.structuredValue ?? null;
    if (compiledSend !== null) {
      const candidate =
        turn.structuredValue !== undefined ? turn.structuredValue : tryParseJson(turn.text);
      const validation = compiledSend.validate(candidate);
      if (!validation.ok) {
        const schemaErr = new SchemaInvalid({
          label: `${sh.opts.label}:send`,
          issues: validation.issues,
          lastOutput: turn.text,
        });
        yield* failCallWithError(sh.ctx, call.seq, schemaErr);
        return yield* schemaErr;
      }
      validatedValue = validation.value;
    }

    const now = yield* Clock.currentTimeMillis;
    yield* updateCallState(
      sh.ctx,
      call.seq,
      { status: 'succeeded', finishedAt: now, error: null },
      { type: 'settle' },
    );

    return {
      text: turn.text,
      value: validatedValue,
      threadId: turn.threadId,
      provider: sh.resolved.providerId,
      model: sh.resolved.model,
    };
  });
}

function runSessionWorkspaceCall<A, E>(
  sh: SessionHandleContext,
  op: string,
  durability: CallDurability,
  effect: Effect.Effect<A, E>,
): Effect.Effect<A, E | ScriptExecutionError> {
  return Effect.gen(function* () {
    yield* ensureSessionOpen(sh.closedRef, sh.opts.label, op);
    const call = yield* dispatchCall(sh.ctx, {
      kind: 'workspace',
      durability,
      label: `${sh.opts.label}:${op}`,
      threadId: sh.threadId,
      worktreeBranch: sh.lease?.branchName ?? null,
    });
    const res = yield* effect.pipe(
      Effect.tapError((err) => failCallWithError(sh.ctx, call.seq, err)),
    );
    const now = yield* Clock.currentTimeMillis;
    yield* updateCallState(
      sh.ctx,
      call.seq,
      { status: 'succeeded', finishedAt: now, error: null },
      { type: 'settle' },
    );
    return res;
  });
}

function sessionCloseEffect(sh: SessionHandleContext): Effect.Effect<void> {
  return Effect.gen(function* () {
    const wasClosed = yield* Ref.getAndSet(sh.closedRef, true);
    if (wasClosed) return;
    // Archive thread strictly BEFORE deleting its worktree.
    yield* Scope.close(sh.sessionThreadScope, Exit.void);
    yield* Scope.close(sh.sessionWorktreeScope, Exit.void);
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
    exec: (cmd, execOpts) =>
      sh.runHostPromise(
        runSessionWorkspaceCall(
          sh,
          'exec',
          'mutation',
          sh.ctx.deps.workspaceHost.exec(sh.sessionTarget, cmd, parseExecOpts(execOpts)),
        ),
      ),
    read: (relPath) =>
      sh.runHostPromise(
        runSessionWorkspaceCall(
          sh,
          'read',
          'read',
          sh.ctx.deps.workspaceHost.read(sh.sessionTarget, relPath),
        ),
      ),
    write: (relPath, content) =>
      sh.runHostPromise(
        runSessionWorkspaceCall(
          sh,
          'write',
          'mutation',
          sh.ctx.deps.workspaceHost.write(sh.sessionTarget, relPath, content),
        ),
      ),
    diff: () =>
      sh.runHostPromise(
        runSessionWorkspaceCall(
          sh,
          'diff',
          'read',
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
    readonly opts: NormalizedWorkerOptions;
    readonly compiled: CompiledStructuredSchema | null;
    readonly resources: SessionOpenResources;
    readonly runHostPromise: RunHostPromise;
  },
) {
  const { opts, compiled, resources, runHostPromise } = args;
  return Effect.gen(function* () {
    let sessionTarget: WorkspaceTarget;
    if (opts.isolation === 'worktree') {
      if (ctx.defaults.projectId === null || ctx.defaults.hostId === null) {
        return yield* new WorktreeFailed({
          phase: 'create',
          environmentId: null,
          reason: 'Worktree session requires projectId and hostId on the origin thread.',
        });
      }
      resources.lease = yield* ctx.deps.workspaceHost
        .acquireWorktree({
          projectId: ctx.defaults.projectId,
          hostId: ctx.defaults.hostId,
          label: opts.label,
          ...(opts.baseBranch !== undefined ? { baseBranch: opts.baseBranch } : {}),
        })
        .pipe(Scope.provide(resources.sessionWorktreeScope));
      sessionTarget = {
        hostId: resources.lease.hostId,
        rootPath: resources.lease.path,
        environmentId: resources.lease.environmentId,
      };
    } else {
      sessionTarget = yield* requireOriginTarget(ctx, 'session');
      if (opts.owns.length > 0) {
        resources.claimId = yield* acquireOwnershipClaim(ctx, opts.label, opts.owns);
        yield* Scope.addFinalizer(
          resources.sessionThreadScope,
          releaseOwnershipClaim(ctx, resources.claimId),
        );
      }
    }

    const resolved = yield* resolveWorkerTargetAndClamp(ctx, opts, sessionTarget.environmentId).pipe(
      Effect.tapError((err) =>
        recordFailedWorkerResolution(ctx, {
          kind: 'session',
          opts,
          lease: resources.lease,
          err,
        }),
      ),
    );

    const openCall = yield* dispatchCall(ctx, {
      kind: 'session',
      durability: 'agent',
      label: opts.label,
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
      );

    if (opts.owns.length > 0 && opts.isolation !== 'worktree') {
      yield* verifyOwnershipDiff(ctx, {
        target: sessionTarget,
        owns: opts.owns,
        ownerLabel: opts.label,
        baselineFiles: baselineDirty,
      });
    }

    const openDoneAt = yield* Clock.currentTimeMillis;
    yield* updateCallState(
      ctx,
      openCall.seq,
      {
        status: 'succeeded',
        threadId: spawned.threadId,
        finishedAt: openDoneAt,
        error: null,
      },
      { type: 'settle' },
    );

    const closedRef = yield* Ref.make(false);

    return makeSessionHandle({
      ctx,
      opts,
      resolved,
      lease: resources.lease,
      sessionTarget,
      threadId: spawned.threadId,
      closedRef,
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
    const resources: SessionOpenResources = {
      lease: null,
      claimId: null,
      sessionWorktreeScope: yield* Scope.fork(scopes.worktreesScope),
      sessionThreadScope: yield* Scope.fork(scopes.sessionsScope),
    };
    const rollback = rollbackSessionOpen(ctx, resources);
    return yield* openSessionBody(ctx, { opts, compiled, resources, runHostPromise }).pipe(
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
    const call = yield* dispatchCall(ctx, {
      kind: 'llm',
      durability: 'read',
      label: opts.label,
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
      .pipe(Effect.tapError((err) => failCallWithError(ctx, call.seq, err)));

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

    const now = yield* Clock.currentTimeMillis;
    yield* updateCallState(
      ctx,
      call.seq,
      { status: 'succeeded', finishedAt: now, error: null },
      { type: 'settle' },
    );
    return output;
  });
}

function wrapHostCall<A, E>(
  ctx: RunContext,
  runHostPromise: RunHostPromise,
  meta: { readonly kind: CallKind; readonly durability: CallDurability; readonly label: string },
  effect: Effect.Effect<A, E>,
): Promise<A> {
  return runHostPromise(
    Effect.gen(function* () {
      const call = yield* dispatchCall(ctx, meta);
      const result = yield* effect.pipe(
        Effect.tapError((err) => failCallWithError(ctx, call.seq, err)),
      );
      const now = yield* Clock.currentTimeMillis;
      yield* updateCallState(
        ctx,
        call.seq,
        { status: 'succeeded', finishedAt: now, error: null },
        { type: 'settle' },
      );
      return result;
    }),
  );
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

function makeSandboxBindings(
  ctx: RunContext,
  scopes: RunScopes,
  runHostPromise: RunHostPromise,
  enqueueMeta: (effect: Effect.Effect<void>) => void,
): SandboxHostBindings {
  return {
    agent: (first, second) => runHostPromise(runAgentEffect(ctx, scopes, first, second)),
    session: (opts) => runHostPromise(openSessionEffect(ctx, scopes, runHostPromise, opts)),
    llm: (first, second) => runHostPromise(runLlmEffect(ctx, first, second)),
    workspace: {
      read: (relPath) =>
        wrapHostCall(
          ctx,
          runHostPromise,
          { kind: 'workspace', durability: 'read', label: `workspace.read:${relPath}` },
          Effect.flatMap(requireOriginTarget(ctx, 'workspace.read'), (target) =>
            ctx.deps.workspaceHost.read(target, relPath),
          ),
        ),
      write: (relPath, content) =>
        wrapHostCall(
          ctx,
          runHostPromise,
          { kind: 'workspace', durability: 'mutation', label: `workspace.write:${relPath}` },
          Effect.flatMap(requireOriginTarget(ctx, 'workspace.write'), (target) =>
            ctx.deps.workspaceHost.write(target, relPath, content),
          ),
        ),
      list: (query, limit) =>
        wrapHostCall(
          ctx,
          runHostPromise,
          { kind: 'workspace', durability: 'read', label: 'workspace.list' },
          Effect.flatMap(requireOriginTarget(ctx, 'workspace.list'), (target) =>
            ctx.deps.workspaceHost.list(target, query, limit),
          ),
        ),
      grep: (pattern, glob, limit) =>
        wrapHostCall(
          ctx,
          runHostPromise,
          { kind: 'workspace', durability: 'read', label: 'workspace.grep' },
          Effect.flatMap(requireOriginTarget(ctx, 'workspace.grep'), (target) =>
            ctx.deps.workspaceHost.grep(target, pattern, glob, limit),
          ),
        ),
      exec: (cmd, execOpts) =>
        wrapHostCall(
          ctx,
          runHostPromise,
          { kind: 'workspace', durability: 'mutation', label: 'workspace.exec' },
          Effect.flatMap(requireOriginTarget(ctx, 'workspace.exec'), (target) =>
            ctx.deps.workspaceHost.exec(target, cmd, parseExecOpts(execOpts)),
          ),
        ),
      diff: () =>
        wrapHostCall(
          ctx,
          runHostPromise,
          { kind: 'workspace', durability: 'read', label: 'workspace.diff' },
          Effect.flatMap(requireOriginTarget(ctx, 'workspace.diff'), (target) =>
            ctx.deps.workspaceHost.diff(target),
          ),
        ),
    },
    mcp: {
      search: (opts) =>
        wrapHostCall(
          ctx,
          runHostPromise,
          { kind: 'mcp', durability: 'read', label: 'mcp.search' },
          ctx.deps.mcpBridge.search({
            originThreadId: ctx.originThreadId,
            projectId: ctx.defaults.projectId,
            ...(isPlainRecord(opts) && asOptionalString(opts['query']) !== undefined
              ? { query: asOptionalString(opts['query'])! }
              : {}),
            ...(isPlainRecord(opts) && asOptionalString(opts['namespace']) !== undefined
              ? { namespace: asOptionalString(opts['namespace'])! }
              : {}),
            ...(isPlainRecord(opts) && asOptionalNumber(opts['limit']) !== undefined
              ? { limit: asOptionalNumber(opts['limit'])! }
              : {}),
          }),
        ),
      describe: (opts) => {
        const paths = Array.isArray(opts)
          ? opts.map(String)
          : isPlainRecord(opts)
            ? asStringArray(opts['paths'])
            : [];
        return wrapHostCall(
          ctx,
          runHostPromise,
          { kind: 'mcp', durability: 'read', label: 'mcp.describe' },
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
          { kind: 'mcp', durability: 'mutation', label: `mcp.call:${path}` },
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
          { kind: 'mcp', durability: 'mutation', label: 'mcp.execute' },
          ctx.deps.mcpBridge.execute({
            originThreadId: ctx.originThreadId,
            projectId: ctx.defaults.projectId,
            code: scriptCode,
          }),
        ),
    },
    phase: (title) => {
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

      const bindings = makeSandboxBindings(
        ctx,
        { worktreesScope, sessionsScope },
        runHostPromise,
        enqueueMeta,
      );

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
      let spilledPath: string | null = null;
      let preview: string | undefined;
      let hint: string | undefined;

      if (budget.kind === 'inline') {
        value = JSON.parse(budget.json) as JsonValue;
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
          preview: budget.preview,
          hint: budget.hint,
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
        finishedAt,
        updatedAt: finishedAt,
        error: null,
      });
      ctx.deps.notifyChanged(ctx.runId);

      const okResult: CompletedRunResult = {
        ok: true,
        value,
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

function makeStartRun(deps: EngineDeps) {
  return Effect.fn('CodemodeEngine.startRun')(function* (
    input: StartRunInput,
  ): Effect.fn.Return<StartRunOutcome, ScriptExecutionError> {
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

    const runId = input.runId ?? `cm_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const directive = `::${RUN_DIRECTIVE}{id="${runId}"}`;
    const label = input.label ?? 'bb_code';
    const startedAt = yield* Clock.currentTimeMillis;

    const effectiveWaitMs =
      input.background === true
        ? 0
        : Math.max(0, Math.min(input.waitMs ?? deps.defaultWaitMs, deps.maxWaitMs));

    const extracted = extractInputBlocks(input.code);
    const mergedInputs: Record<string, JsonValue> = {
      ...extracted.inputs,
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
      originTarget: extractOriginTarget(defaults),
      machineRef: yield* Ref.make<RunMachineState>(initialRunMachineState(runId, startedAt)),
      callsRef: yield* Ref.make<ReadonlyMap<number, CallView>>(new Map()),
      seqRef: yield* Ref.make(0),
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

    const managedRun = executeRunBody(ctx, extracted.code, input, mergedInputs).pipe(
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
      return yield* new ScriptExecutionError({ reason: outcome.reason });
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

      for (const call of run.calls) {
        if (call.threadId !== null) {
          threadIds.add(call.threadId);
        }
      }

      for (const mc of nextMachine.calls) {
        const existing = callsBySeq.get(mc.seq);
        if (existing === undefined) continue;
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
      notifyChanged: (runId: string) => {
        config.onRunChanged?.(runId);
      },
    };

    return Service.of({
      startRun: makeStartRun(deps),
      stopRun: makeStopRun(deps),
      reconcileOnBoot: makeReconcileOnBoot(deps),
    });
  }),
);

export * as CodemodeEngine from './engine.ts';
