import { viewSchema } from './embedded/src/apps.ts';
import { coaching, type Repair } from './embedded/src/repair.ts';
import { posix } from 'node:path';
import type { BbPluginApi, ExperimentalHostClient, JsonValue as SdkJsonValue } from '@get-bb/plugin-sdk';
import { Cache, Clock, Deferred, Duration, Effect, Exit, Layer, Schedule } from 'effect';
import { z } from 'zod';
import {
  hostContract,
  MAX_EXEC_OUTPUT_BYTES,
  MAX_EXEC_TIMEOUT_MS,
  MIN_EXEC_OUTPUT_BYTES,
  MIN_EXEC_TIMEOUT_MS,
  permissionModeSchema,
  type PermissionMode,
} from '../contracts.ts';
import { formatOwnershipPrompt, parseModelSpec } from './core.ts';
import {
  ExecutorBridgeError,
  HostExecFailed,
  PermissionEscalation,
  SchemaInvalid,
  SynthToolUse,
  SynthUnavailable,
  WorkerFailed,
  WorktreeFailed,
} from './errors.ts';
import {
  Ledger,
  McpBridge,
  Synth,
  Workers,
  WorkspaceHost,
  type JsonValue,
  type McpCallContext,
  type ProviderCapabilities,
  type RetryDecision,
  type SpawnedWorker,
  type SynthInterface,
  type SynthRequest,
  type WorkerTurnResult,
  type WorkersInterface,
  type WorkspaceHostInterface,
  type WorkspaceTarget,
  type WorktreeLease,
} from './ports.ts';
import { compileStructuredSchema, parseThreadMetadata, type CompiledStructuredSchema } from './schema.ts';

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

type Sdk = BbPluginApi['sdk'];
type SpawnArgs = Parameters<Sdk['threads']['spawn']>[0];
type SendArgs = Parameters<Sdk['threads']['send']>[0];

export const RESULT_TOOL_NAME = 'bb_code_result';
export const EXECUTOR_PLUGIN_ID = 'executor';
export const PROVIDER_RETRY_PLUGIN_ID = 'provider-retry';
export const GIT_WORKTREE_PROVIDER_ID = 'git-worktree';

export const errorText = (cause: unknown): string => {
  if (cause instanceof Error) return cause.message;
  if (typeof cause === 'string') return cause;
  try {
    return JSON.stringify(cause) ?? String(cause);
  } catch {
    return String(cause);
  }
};

const propertyOf = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null && key in value ? Reflect.get(value, key) : undefined;

/** HTTP status of an SDK error, looking through Effect's `UnknownError` wrapper. */
const httpStatusOf = (cause: unknown): number | null => {
  const status = propertyOf(cause, 'status') ?? propertyOf(propertyOf(cause, 'cause'), 'status');
  return typeof status === 'number' ? status : null;
};

const httpCodeOf = (cause: unknown): string | null => {
  const code = propertyOf(cause, 'code');
  return typeof code === 'string' ? code : null;
};

const isConflict = (cause: unknown): boolean => httpStatusOf(cause) === 409;

const textInput = (text: string): SendArgs['input'] => [{ type: 'text', text, mentions: [] }];

const RATE_LIMIT_PATTERN = /rate[ _-]?limit|429|quota|usage limit|too many requests|overloaded/i;

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const isJsonValue = (value: unknown): value is JsonValue => {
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
};

const jsonValueSchema = z.custom<JsonValue>(isJsonValue, { message: 'Expected a JSON value.' });

/** Parses a model reply as JSON, tolerating Markdown fences and surrounding prose. */
export function parseJsonReply(text: string): { ok: true; value: unknown } | { ok: false; issue: string } {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*\n?([\s\S]*?)```/i.exec(trimmed);
  const candidates = [fenced?.[1]?.trim(), trimmed];
  const firstBrace = trimmed.search(/[[{]/);
  if (firstBrace >= 0) {
    const closing = trimmed[firstBrace] === '{' ? '}' : ']';
    const last = trimmed.lastIndexOf(closing);
    if (last > firstBrace) candidates.push(trimmed.slice(firstBrace, last + 1));
  }
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === '') continue;
    try {
      const value: unknown = JSON.parse(candidate);
      return { ok: true, value };
    } catch {
      continue;
    }
  }
  return { ok: false, issue: '(root): reply is not valid JSON' };
}

const valueSchemaOf = (compiled: CompiledStructuredSchema): unknown => {
  if (!compiled.wrapped) return compiled.toolSchema;
  const properties = compiled.toolSchema['properties'];
  return isPlainRecord(properties) ? properties['value'] : compiled.toolSchema;
};

const compileOrFail = (label: string, schema: Record<string, unknown>) =>
  Effect.try({
    try: () => compileStructuredSchema(schema),
    catch: (cause) => new SchemaInvalid({ label, issues: [errorText(cause)], lastOutput: '' }),
  });

// ---------------------------------------------------------------------------
// Turn watcher: one listener pair per layer, fanned out per thread
// ---------------------------------------------------------------------------

export type TurnEnd =
  | { readonly kind: 'idle'; readonly text: string | null }
  | { readonly kind: 'failed'; readonly error: string | null }
  | { readonly kind: 'archived' };

/** Buffers terminal events for one thread from the moment it is opened. */
class TurnSubscription {
  private readonly buffer: TurnEnd[] = [];
  private waiter: Deferred.Deferred<TurnEnd> | null = null;

  push(end: TurnEnd): void {
    if (this.waiter !== null) {
      const waiter = this.waiter;
      this.waiter = null;
      Deferred.doneUnsafe(waiter, Effect.succeed(end));
    } else {
      this.buffer.push(end);
    }
  }

  readonly next: Effect.Effect<TurnEnd> = Effect.suspend(() => {
    const buffered = this.buffer.shift();
    if (buffered !== undefined) return Effect.succeed(buffered);
    const waiter = Deferred.makeUnsafe<TurnEnd>();
    this.waiter = waiter;
    return Deferred.await(waiter).pipe(
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          if (this.waiter === waiter) this.waiter = null;
        }),
      ),
    );
  });
}

interface TurnWatcher {
  /** Opens a subscription. Call it before the send, or in the spawn promise's `then`, so no event is missed. */
  readonly open: (threadId: string) => TurnSubscription;
  readonly close: (threadId: string, subscription: TurnSubscription) => void;
}

const makeTurnWatcher = (bb: BbPluginApi): TurnWatcher => {
  const subscriptions = new Map<string, Set<TurnSubscription>>();
  const dispatch = (threadId: string, end: TurnEnd): void => {
    for (const subscription of subscriptions.get(threadId) ?? []) subscription.push(end);
  };
  bb.events.on('thread.idle', ({ thread, lastAssistantText }) =>
    dispatch(thread.id, { kind: 'idle', text: lastAssistantText }),
  );
  bb.events.on('thread.failed', ({ thread, error }) => dispatch(thread.id, { kind: 'failed', error }));
  bb.events.on('thread.archived', ({ thread }) => dispatch(thread.id, { kind: 'archived' }));
  return {
    open: (threadId) => {
      const subscription = new TurnSubscription();
      let set = subscriptions.get(threadId);
      if (set === undefined) {
        set = new Set();
        subscriptions.set(threadId, set);
      }
      set.add(subscription);
      return subscription;
    },
    close: (threadId, subscription) => {
      const set = subscriptions.get(threadId);
      if (set === undefined) return;
      set.delete(subscription);
      if (set.size === 0) subscriptions.delete(threadId);
    },
  };
};

const CONFLICT_RETRY_TIMES = 5;
const CONFLICT_RETRY_INTERVAL: Duration.Input = '500 millis';

const alreadyArchived = (cause: unknown): boolean => /archiv/i.test(errorText(cause));

const drainQueuedMessages = (bb: BbPluginApi, threadId: string): Effect.Effect<void> =>
  Effect.gen(function* () {
    const queued = yield* Effect.tryPromise((signal) => bb.sdk.threads.queuedMessages.list({ threadId, signal })).pipe(
      Effect.orElseSucceed(() => []),
    );
    for (const item of queued) {
      yield* Effect.tryPromise(() =>
        bb.sdk.threads.queuedMessages.delete({ threadId, queuedMessageId: item.id }),
      ).pipe(Effect.ignore);
    }
  });

const stopAndArchiveThread = (bb: BbPluginApi, threadId: string): Effect.Effect<void> =>
  Effect.gen(function* () {
    yield* drainQueuedMessages(bb, threadId);
    yield* Effect.tryPromise((signal) => bb.sdk.threads.stop({ threadId, signal })).pipe(Effect.ignore);
    yield* Effect.tryPromise({
      try: (signal) => bb.sdk.threads.archive({ threadId, signal }),
      catch: (cause) => cause,
    }).pipe(
      Effect.retry({
        schedule: Schedule.spaced(CONFLICT_RETRY_INTERVAL),
        times: CONFLICT_RETRY_TIMES,
        while: (cause) => isConflict(cause) && !alreadyArchived(cause),
      }),
      Effect.catch((cause) =>
        Effect.sync(() => {
          if (httpStatusOf(cause) === 404 || alreadyArchived(cause)) return;
          bb.log.warn(`bb-codemode: archiving ${threadId} failed: ${errorText(cause)}`);
        }),
      ),
    );
  });

// ---------------------------------------------------------------------------
// ResultRegistry: in-turn validation for `bb_code_result`
// ---------------------------------------------------------------------------

export interface ResultEntry {
  readonly callId: string;
  readonly compiledSchema: CompiledStructuredSchema;
  readonly resolveResult: (value: JsonValue) => void;
}

export type ResultSubmission =
  | { readonly kind: 'accepted'; readonly value: JsonValue; readonly repair?: Repair }
  | { readonly kind: 'rejected'; readonly issues: ReadonlyArray<string> }
  | { readonly kind: 'not-registered' };

export interface ResultRegistryInterface {
  readonly register: (callId: string, compiledSchema: CompiledStructuredSchema) => ResultEntry;
  readonly bindThread: (callId: string, threadId: string) => void;
  /** Validates tool arguments (`{ value }`) or a bare value. Called from the `bb_code_result` tool's `execute`. */
  readonly submit: (target: { readonly threadId?: string; readonly callId?: string }, raw: unknown) => ResultSubmission;
  readonly accepted: (callId: string) => { readonly value: JsonValue } | null;
  readonly lastIssues: (callId: string) => ReadonlyArray<string>;
  readonly isStructuredThread: (threadId: string) => boolean;
  readonly unregister: (callId: string) => void;
}

interface ResultSlot {
  entry: ResultEntry;
  threadId: string | null;
  accepted: { value: JsonValue } | null;
  lastIssues: ReadonlyArray<string>;
}

export function makeResultRegistry(): ResultRegistryInterface {
  const byCall = new Map<string, ResultSlot>();
  const callByThread = new Map<string, string>();

  const validate = (compiled: CompiledStructuredSchema, raw: unknown) => {
    if (compiled.wrapped) return compiled.validate(raw);
    if (isPlainRecord(raw) && Object.keys(raw).length === 1 && Object.hasOwn(raw, 'value')) {
      const inner = compiled.validate(raw['value']);
      if (inner.ok) return inner;
      const outer = compiled.validate(raw);
      return outer.ok ? outer : inner;
    }
    return compiled.validate(raw);
  };

  return {
    register: (callId, compiledSchema) => {
      const previous = byCall.get(callId);
      if (previous?.threadId != null) callByThread.delete(previous.threadId);
      const slot: ResultSlot = {
        entry: {
          callId,
          compiledSchema,
          resolveResult: (value) => {
            slot.accepted = { value };
          },
        },
        threadId: null,
        accepted: null,
        lastIssues: [],
      };
      byCall.set(callId, slot);
      return slot.entry;
    },
    bindThread: (callId, threadId) => {
      const slot = byCall.get(callId);
      if (slot === undefined) return;
      slot.threadId = threadId;
      callByThread.set(threadId, callId);
    },
    submit: (target, raw) => {
      const callId = target.callId ?? (target.threadId !== undefined ? callByThread.get(target.threadId) : undefined);
      const slot = callId !== undefined ? byCall.get(callId) : undefined;
      if (slot === undefined) return { kind: 'not-registered' };
      const result = validate(slot.entry.compiledSchema, raw);
      if (result.ok) {
        slot.entry.resolveResult(result.value);
        slot.lastIssues = [];
        return { kind: 'accepted', value: result.value, ...(result.repair ? { repair: result.repair } : {}) };
      }
      slot.lastIssues = result.issues;
      return { kind: 'rejected', issues: result.issues };
    },
    accepted: (callId) => byCall.get(callId)?.accepted ?? null,
    lastIssues: (callId) => byCall.get(callId)?.lastIssues ?? [],
    isStructuredThread: (threadId) => callByThread.has(threadId),
    unregister: (callId) => {
      const slot = byCall.get(callId);
      if (slot === undefined) return;
      byCall.delete(callId);
      if (slot.threadId !== null && callByThread.get(slot.threadId) === callId) callByThread.delete(slot.threadId);
    },
  };
}

/** Tool reply text for a `bb_code_result` submission. */
export function formatResultReply(submission: ResultSubmission): { readonly text: string; readonly isError: boolean } {
  switch (submission.kind) {
    case 'accepted':
      return { text: (submission.repair ? coaching(submission.repair) : '') + 'Result accepted. End your turn now.', isError: false };
    case 'rejected':
      return {
        text: `Result rejected. Fix these and call ${RESULT_TOOL_NAME} again:\n${submission.issues.map((i) => `- ${i}`).join('\n')}`,
        isError: true,
      };
    case 'not-registered':
      return { text: `This thread has no structured result to submit. Answer in a message instead.`, isError: true };
  }
}

const resultInstructions = (compiled: CompiledStructuredSchema): string =>
  [
    '',
    '---',
    `When you finish, call the \`${RESULT_TOOL_NAME}\` tool with \`{ "value": <your result> }\`.`,
    'The value must match this JSON Schema:',
    '```json',
    JSON.stringify(valueSchemaOf(compiled), null, 2),
    '```',
    `The tool checks the value and tells you what to fix. Your work is not complete until ${RESULT_TOOL_NAME} accepts a result.`,
  ].join('\n');

const correctionPrompt = (issues: ReadonlyArray<string>): string =>
  [
    `You ended your turn without an accepted \`${RESULT_TOOL_NAME}\` call.`,
    ...(issues.length > 0 ? ['The last submission was rejected:', ...issues.map((i) => `- ${i}`)] : []),
    `Call \`${RESULT_TOOL_NAME}\` now with \`{ "value": ... }\` matching the schema you were given. Do not redo the work.`,
  ].join('\n');

// ---------------------------------------------------------------------------
// Workers
// ---------------------------------------------------------------------------

export interface WorkersOptions {
  /** How long provider capabilities stay cached. */
  readonly providersTtl?: Duration.Input;
  /** provider-retry writes its decision shortly after `thread.failed`; poll this many times. */
  readonly retryDecisionPoll?: { readonly attempts: number; readonly interval: Duration.Input };
  /** Corrective follow-ups when a structured worker ends without an accepted result. */
  readonly maxCorrections?: number;
  readonly defaultTimeoutMs?: number;
}

const retryDiagnosticSchema = z
  .object({
    observedAt: z.number(),
    availability: z.object({ kind: z.string(), retryAt: z.number().optional() }).passthrough(),
    decision: z.object({ kind: z.string(), reason: z.string(), sendAt: z.number().optional() }).passthrough(),
  })
  .passthrough()
  .nullable();

type RetryDiagnostic = z.infer<typeof retryDiagnosticSchema>;

const toRetryDecision = (diagnostic: RetryDiagnostic): RetryDecision => {
  if (diagnostic === null) return { status: 'none', isRateLimit: false, resetAtMs: null, reason: null };
  const blockedAt = diagnostic.availability.kind === 'blocked' ? diagnostic.availability.retryAt ?? null : null;
  const isRateLimit = blockedAt !== null || RATE_LIMIT_PATTERN.test(diagnostic.decision.reason);
  if (diagnostic.decision.kind === 'retry') {
    return {
      status: 'retrying',
      isRateLimit,
      resetAtMs: diagnostic.decision.sendAt ?? blockedAt,
      reason: diagnostic.decision.reason,
    };
  }
  return { status: 'declined', isRateLimit, resetAtMs: blockedAt, reason: diagnostic.decision.reason };
};

const toSessionOptions = (raw: Record<string, unknown>): Record<string, string | boolean> => {
  const out: Record<string, string | boolean> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string' || typeof value === 'boolean') out[key] = value;
    else if (typeof value === 'number' && Number.isFinite(value)) out[key] = String(value);
  }
  return out;
};

const toPluginSubmission = (
  pluginId: string,
  raw: Record<string, unknown>,
): { pluginId: string; data: SdkJsonValue } | null => {
  const ownPluginId = raw['pluginId'];
  const data = raw['data'];
  if (typeof ownPluginId === 'string' && Object.hasOwn(raw, 'data')) {
    return isJsonValue(data) ? { pluginId: ownPluginId, data } : null;
  }
  return isJsonValue(raw) ? { pluginId, data: raw } : null;
};

type SdkProvider = Awaited<ReturnType<BbPluginApi['sdk']['providers']['list']>>[number];

const isPermissionMode = (mode: string): mode is PermissionMode => permissionModeSchema.safeParse(mode).success;

const toProviderCapabilities = (provider: SdkProvider): ProviderCapabilities => ({
  id: provider.id,
  available: provider.available,
  permissionModes: provider.capabilities.permissionModes.filter(isPermissionMode),
});

export const makeWorkersLayer = (
  bb: BbPluginApi,
  resultRegistry: ResultRegistryInterface,
  options: WorkersOptions = {},
): Layer.Layer<Workers> =>
  Layer.effect(
    Workers,
    Effect.gen(function* () {
      const watcher = makeTurnWatcher(bb);
      const maxCorrections = options.maxCorrections ?? 2;
      const poll = options.retryDecisionPoll ?? { attempts: 4, interval: '500 millis' };
      const defaultTimeoutMs = options.defaultTimeoutMs ?? 60 * 60_000;

      const workerFailed = (
        reason: string,
        meta: { threadId?: string | null; providerId?: string; model?: string; isRateLimit?: boolean; resetAtMs?: number | null },
      ) =>
        new WorkerFailed({
          threadId: meta.threadId ?? null,
          providerId: meta.providerId ?? '',
          model: meta.model ?? '',
          reason,
          isRateLimit: meta.isRateLimit ?? RATE_LIMIT_PATTERN.test(reason),
          resetAtMs: meta.resetAtMs ?? null,
        });

      const sdkCall = <A>(operation: string, run: (signal: AbortSignal) => Promise<A>, meta: { threadId?: string | null } = {}) =>
        Effect.tryPromise({
          try: run,
          catch: (cause) => workerFailed(`${operation} failed: ${errorText(cause)}`, meta),
        });

      const providerCache = yield* Cache.makeWith(
        (environmentId: string) =>
          sdkCall('providers.list', (signal) =>
            bb.sdk.providers.list(environmentId === '' ? { signal } : { environmentId, signal }),
          ).pipe(
            Effect.map((providers): ReadonlyArray<ProviderCapabilities> => providers.map(toProviderCapabilities)),
          ),
        {
          capacity: 64,
          timeToLive: (exit) => (Exit.isSuccess(exit) ? (options.providersTtl ?? '60 seconds') : Duration.zero),
        },
      );

      const readRetryDiagnostic = (threadId: string) =>
        Effect.tryPromise((signal) =>
          bb.sdk.plugins.callRpc({
            pluginId: PROVIDER_RETRY_PLUGIN_ID,
            method: 'decision.get',
            input: { threadId },
            outputSchema: retryDiagnosticSchema,
            signal,
          }),
        );

      const checkRetryDecision: WorkersInterface['checkRetryDecision'] = (threadId) =>
        readRetryDiagnostic(threadId).pipe(
          Effect.map(toRetryDecision),
          Effect.orElseSucceed((): RetryDecision => ({ status: 'none', isRateLimit: false, resetAtMs: null, reason: null })),
        );

      /** Waits for provider-retry's decision about a failure observed at `failedAt`. */
      const awaitRetryDecision = Effect.fn('Workers.awaitRetryDecision')(function* (threadId: string, failedAt: number) {
        for (let attempt = 0; attempt < Math.max(1, poll.attempts); attempt += 1) {
          if (attempt > 0) yield* Effect.sleep(poll.interval);
          const diagnostic = yield* readRetryDiagnostic(threadId).pipe(Effect.orElseSucceed(() => undefined));
          if (diagnostic === undefined) break;
          if (diagnostic !== null && diagnostic.observedAt >= failedAt - 5_000) return toRetryDecision(diagnostic);
        }
        return { status: 'none', isRateLimit: false, resetAtMs: null, reason: null } satisfies RetryDecision;
      });

      interface TurnMeta {
        readonly threadId: string;
        readonly providerId: string;
        readonly model: string;
      }

      /** Next idle turn, riding through failures that provider-retry is retrying. */
      const awaitIdle = Effect.fn('Workers.awaitIdle')(function* (subscription: TurnSubscription, meta: TurnMeta) {
        while (true) {
          const end = yield* subscription.next;
          if (end.kind === 'idle') return end.text ?? '';
          if (end.kind === 'archived') {
            return yield* Effect.fail(
              workerFailed('The worker thread was archived before its turn finished.', { ...meta, isRateLimit: false }),
            );
          }
          const failedAt = yield* Clock.currentTimeMillis;
          const decision = yield* awaitRetryDecision(meta.threadId, failedAt);
          if (decision.status === 'retrying') continue;
          const reason = end.error ?? decision.reason ?? 'The worker turn failed.';
          return yield* Effect.fail(
            workerFailed(reason, {
              ...meta,
              isRateLimit: decision.isRateLimit || RATE_LIMIT_PATTERN.test(reason),
              resetAtMs: decision.resetAtMs,
            }),
          );
        }
      });

      const sendTurn = (threadId: string, text: string) =>
        sdkCall(
          'threads.send',
          () => bb.sdk.threads.send({ threadId, mode: 'queue-if-active', input: textInput(text) }),
          { threadId },
        ).pipe(Effect.asVoid);

      /** Awaits the turn, then drives corrective follow-ups until `bb_code_result` accepts a value. */
      const settleTurn = Effect.fn('Workers.settleTurn')(function* (args: {
        readonly subscription: TurnSubscription;
        readonly meta: TurnMeta;
        readonly callId: string;
        readonly label: string;
        readonly compiled: CompiledStructuredSchema | null;
      }) {
        let text = yield* awaitIdle(args.subscription, args.meta);
        if (args.compiled === null) return { threadId: args.meta.threadId, text } satisfies WorkerTurnResult;
        for (let correction = 0; ; correction += 1) {
          const accepted = resultRegistry.accepted(args.callId);
          if (accepted !== null) {
            return { threadId: args.meta.threadId, text, structuredValue: accepted.value } satisfies WorkerTurnResult;
          }
          const issues = resultRegistry.lastIssues(args.callId);
          if (correction >= maxCorrections) {
            return yield* Effect.fail(
              new SchemaInvalid({
                label: args.label,
                issues: issues.length > 0 ? [...issues] : [`The worker never called ${RESULT_TOOL_NAME}.`],
                lastOutput: text,
              }),
            );
          }
          yield* sendTurn(args.meta.threadId, correctionPrompt(issues));
          text = yield* awaitIdle(args.subscription, args.meta);
        }
      });

      const withTimeout = <A, E>(effect: Effect.Effect<A, E>, timeoutMs: number | undefined, meta: TurnMeta) =>
        effect.pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(timeoutMs ?? defaultTimeoutMs),
            orElse: () => Effect.fail(workerFailed(`Timed out after ${timeoutMs ?? defaultTimeoutMs} ms.`, { ...meta, isRateLimit: false })),
          }),
        );

      const resolveDefaults: WorkersInterface['resolveDefaults'] = Effect.fn('Workers.resolveDefaults')(function* (originThreadId) {
        const meta = { threadId: originThreadId };
        const thread = yield* sdkCall('threads.get', (signal) => bb.sdk.threads.get({ threadId: originThreadId, signal }), meta);
        const execution = yield* sdkCall(
          'threads.defaultExecutionOptions',
          (signal) => bb.sdk.threads.defaultExecutionOptions({ threadId: originThreadId, signal }),
          meta,
        );
        if (execution === null) {
          return yield* Effect.fail(
            workerFailed('The origin thread has no execution options yet.', { ...meta, providerId: thread.providerId }),
          );
        }
        const environmentId = thread.environmentId;
        const environment =
          environmentId === null
            ? null
            : yield* sdkCall('environments.get', (signal) => bb.sdk.environments.get({ environmentId, signal }), meta);
        return {
          providerId: thread.providerId,
          model: execution.model,
          reasoningLevel: execution.reasoningLevel === '' ? null : execution.reasoningLevel,
          permissionMode: execution.permissionMode,
          projectId: thread.projectId,
          environmentId: thread.environmentId,
          hostId: environment?.hostId ?? null,
          rootPath: environment?.path ?? null,
        };
      });

      const listProviders: WorkersInterface['listProviders'] = (environmentId) =>
        Cache.get(providerCache, environmentId ?? '');

      const spawnArmed = (args: SpawnArgs, meta: { providerId: string; model: string; permissionMode: PermissionMode }) =>
        Effect.tryPromise({
          try: () =>
            bb.sdk.threads.spawn(args).then((thread) => ({
              threadId: thread.id,
              // Events for a spawned thread are held until spawn returns, so opening here misses nothing.
              subscription: watcher.open(thread.id),
            })),
          catch: (cause): WorkerFailed | PermissionEscalation => {
            const reason = errorText(cause);
            const code = httpCodeOf(cause) ?? '';
            if (/permission/i.test(code) || /permission mode/i.test(reason)) {
              return new PermissionEscalation({
                requested: meta.permissionMode,
                origin: 'unknown',
                providerId: meta.providerId,
                reason,
              });
            }
            return workerFailed(`threads.spawn failed: ${reason}`, meta);
          },
        });

      interface PendingTurn {
        readonly subscription: TurnSubscription;
        readonly compiled: CompiledStructuredSchema | null;
        readonly callId: string;
      }

      /** First turns of spawned workers that `waitForTurn` has not taken yet. */
      const pendingTurns = new Map<string, PendingTurn>();

      const releasePendingTurn = (threadId: string, turn: PendingTurn): void => {
        if (pendingTurns.get(threadId) === turn) pendingTurns.delete(threadId);
        watcher.close(threadId, turn.subscription);
        if (turn.compiled !== null) resultRegistry.unregister(turn.callId);
      };

      const composeWorkerPrompt = (
        base: string,
        owns: ReadonlyArray<string> | undefined,
        compiled: CompiledStructuredSchema | null,
        reminder = false,
      ): string => {
        const extras = [
          formatOwnershipPrompt(owns ?? [], { reminder }),
          compiled === null ? '' : resultInstructions(compiled),
        ].filter((part) => part !== '');
        if (extras.length === 0) return base;
        return base === '' ? extras.join('\n') : `${base}\n${extras.join('\n')}`;
      };

      const spawnThread: WorkersInterface['spawnThread'] = (req) =>
        Effect.gen(function* () {
          const compiled = req.schema === null ? null : yield* compileOrFail(req.label, req.schema);
          const pluginSubmission =
            req.pluginSubmission === undefined ? undefined : toPluginSubmission(bb.pluginId, req.pluginSubmission);
          if (pluginSubmission === null) {
            return yield* Effect.fail(workerFailed('pluginSubmission is not JSON.', { providerId: req.providerId, model: req.model, isRateLimit: false }));
          }
          const args: SpawnArgs = {
            projectId: req.projectId,
            environment: { type: 'reuse', environmentId: req.environmentId },
            prompt: composeWorkerPrompt(req.prompt, req.owns, compiled),
            title: `Code Mode: ${req.label}`,
            parentThreadId: req.originThreadId,
            parentNotifications: 'off',
            visibility: 'visible',
            providerId: req.providerId,
            model: req.model,
            ...(req.reasoningLevel !== null ? { reasoningLevel: req.reasoningLevel } : {}),
            permissionMode: req.permissionMode,
            pluginMetadata: {
              bbCodemodeWorker: 1,
              runId: req.runId,
              callId: req.callId,
              depth: req.depth,
              structured: req.schema !== null,
            },
            ...(req.sessionOptions !== undefined ? { sessionOptions: toSessionOptions(req.sessionOptions) } : {}),
            ...(pluginSubmission !== undefined ? { pluginSubmission } : {}),
          };
          if (compiled !== null) resultRegistry.register(req.callId, compiled);
          const forgetResult = compiled === null ? Effect.void : Effect.sync(() => resultRegistry.unregister(req.callId));
          const { threadId, subscription } = yield* spawnArmed(args, req).pipe(Effect.tapError(() => forgetResult));
          if (compiled !== null) resultRegistry.bindThread(req.callId, threadId);
          pendingTurns.set(threadId, { subscription, compiled, callId: req.callId });
          return {
            threadId,
            callId: req.callId,
            label: req.label,
            providerId: req.providerId,
            model: req.model,
            reasoningLevel: req.reasoningLevel,
            schema: req.schema,
          } satisfies SpawnedWorker;
        }).pipe(Effect.withSpan('Workers.spawnThread'));

      const waitForTurn: WorkersInterface['waitForTurn'] = ({ worker, timeoutMs }) =>
        Effect.suspend(() => {
          const meta = { threadId: worker.threadId, providerId: worker.providerId, model: worker.model };
          const turn = pendingTurns.get(worker.threadId);
          if (turn === undefined) {
            return Effect.fail(workerFailed('The worker has no pending first turn to wait for.', { ...meta, isRateLimit: false }));
          }
          pendingTurns.delete(worker.threadId);
          return withTimeout(
            settleTurn({ subscription: turn.subscription, meta, callId: worker.callId, label: worker.label, compiled: turn.compiled }),
            timeoutMs,
            meta,
          ).pipe(
            Effect.onInterrupt(() => stopThread(worker.threadId)),
            Effect.ensuring(Effect.sync(() => releasePendingTurn(worker.threadId, turn))),
          );
        }).pipe(Effect.withSpan('Workers.waitForTurn'));

      const stopThread = (threadId: string) =>
        Effect.tryPromise((signal) => bb.sdk.threads.stop({ threadId, signal })).pipe(Effect.ignore);

      const sendAndWait: WorkersInterface['sendAndWait'] = (args) =>
        Effect.gen(function* () {
          const compiled = args.schema === null ? null : yield* compileOrFail(args.callId, args.schema);
          if (compiled !== null) {
            resultRegistry.register(args.callId, compiled);
            resultRegistry.bindThread(args.callId, args.threadId);
          }
          const meta = { threadId: args.threadId, providerId: '', model: '' };
          const subscription = watcher.open(args.threadId);
          return yield* Effect.gen(function* () {
            yield* sendTurn(args.threadId, composeWorkerPrompt(args.prompt, args.owns, compiled, true));
            return yield* withTimeout(
              settleTurn({ subscription, meta, callId: args.callId, label: args.callId, compiled }),
              args.timeoutMs,
              meta,
            );
          }).pipe(
            Effect.ensuring(Effect.sync(() => watcher.close(args.threadId, subscription))),
            Effect.onInterrupt(() => stopThread(args.threadId)),
          );
        }).pipe(
          Effect.ensuring(Effect.sync(() => (args.schema !== null ? resultRegistry.unregister(args.callId) : undefined))),
          Effect.withSpan('Workers.sendAndWait'),
        );

      const stopAndArchive: WorkersInterface['stopAndArchive'] = (threadId) =>
        Effect.suspend(() => {
          const leftover = pendingTurns.get(threadId);
          if (leftover !== undefined) releasePendingTurn(threadId, leftover);
          return stopAndArchiveThread(bb, threadId);
        });

      const notifyOrigin: WorkersInterface['notifyOrigin'] = ({ threadId, message }) =>
        sdkCall(
          'threads.send',
          () =>
            bb.sdk.threads.send({
              threadId,
              mode: 'steer-if-active',
              input: [{ type: 'text', text: message, mentions: [], visibility: 'agent-only' }],
            }),
          { threadId },
        ).pipe(
          Effect.map((response) => (response.delivery === 'queued' ? response.queuedMessage.id : null)),
          Effect.catch((error) =>
            Effect.sync(() => {
              bb.log.warn(`bb-codemode: notifying ${threadId} failed: ${error.reason}`);
              return null;
            }),
          ),
        );

      const cancelQueuedNotification: WorkersInterface['cancelQueuedNotification'] = ({
        threadId,
        queuedMessageId,
      }) =>
        Effect.tryPromise(() =>
          bb.sdk.threads.queuedMessages.delete({ threadId, queuedMessageId }),
        ).pipe(Effect.asVoid, Effect.ignore);

      return Workers.of({
        resolveDefaults,
        listProviders,
        spawnThread,
        waitForTurn,
        sendAndWait,
        stopAndArchive,
        checkRetryDecision,
        notifyOrigin,
        cancelQueuedNotification,
      });
    }),
  );

// ---------------------------------------------------------------------------
// WorkspaceHost
// ---------------------------------------------------------------------------

export type CodemodeHostClient = Pick<ExperimentalHostClient<typeof hostContract>, 'call'>;

export interface WorkspaceHostOptions {
  readonly hostClient?: CodemodeHostClient;
  readonly worktreePoll?: Duration.Input;
  readonly worktreeReadyTimeout?: Duration.Input;
  readonly worktreeDeleteTimeout?: Duration.Input;
}

/** Resolves `relPath` under `rootPath`; null when it escapes the root. */
export function resolveWithinRoot(rootPath: string, relPath: string): string | null {
  const root = posix.normalize(rootPath.replace(/\\/g, '/')).replace(/\/+$/, '') || '/';
  const candidate = relPath.replace(/\\/g, '/');
  if (candidate.includes('\0')) return null;
  const joined = posix.normalize(posix.isAbsolute(candidate) ? candidate : posix.join(root, candidate));
  const prefix = root === '/' ? '/' : `${root}/`;
  return joined === root || joined.startsWith(prefix) ? joined : null;
}

const spillFileName = (runId: string): string => `${runId.replace(/[^A-Za-z0-9_-]/g, '_')}.json`;

const isEnvironmentGone = (error: unknown): boolean => {
  const status = httpStatusOf(error);
  return status === 404 || /not found/i.test(errorText(error));
};

export interface WorktreeDeleteTiming {
  readonly pollInterval?: Duration.Input;
  readonly deleteTimeout?: Duration.Input;
}

/** Polls until the environment is destroyed. True when it is gone, false on timeout or a failed poll. */
const awaitEnvironmentDeleted = (
  bb: BbPluginApi,
  environmentId: string,
  pollInterval: Duration.Input,
  deleteTimeout: Duration.Input,
): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    while (true) {
      const check = yield* Effect.tryPromise({
        try: (signal) => bb.sdk.environments.get({ environmentId, signal }),
        catch: (cause) => cause,
      }).pipe(Effect.result);
      if (check._tag === 'Failure') {
        if (isEnvironmentGone(check.failure)) return true;
        bb.log.warn(`bb-codemode: polling worktree ${environmentId} deletion failed: ${errorText(check.failure)}`);
        return false;
      }
      if (check.success.status === 'destroyed') return true;
      yield* Effect.sleep(pollInterval);
    }
  }).pipe(
    Effect.timeoutOrElse({
      duration: deleteTimeout,
      orElse: () =>
        Effect.sync(() => {
          bb.log.warn(`bb-codemode: worktree ${environmentId} still deleting after timeout`);
          return false;
        }),
    }),
  );

/**
 * Deletes a worktree environment, retrying `409` conflicts, and waits for it to be destroyed.
 * True only when the environment is confirmed gone.
 */
export const deleteWorktreeEnvironment = (
  bb: BbPluginApi,
  environmentId: string,
  timing: WorktreeDeleteTiming = {},
): Effect.Effect<boolean> => {
  const pollInterval = timing.pollInterval ?? '500 millis';
  const deleteTimeout = timing.deleteTimeout ?? '15 seconds';
  return Effect.tryPromise({
    try: () => bb.sdk.environments.delete({ environmentId }),
    catch: (cause) => cause,
  }).pipe(
    Effect.retry({ schedule: Schedule.spaced(pollInterval), times: CONFLICT_RETRY_TIMES, while: isConflict }),
    Effect.matchEffect({
      onFailure: (cause) =>
        Effect.sync(() => {
          if (isEnvironmentGone(cause)) return true;
          bb.log.warn(`bb-codemode: deleting worktree ${environmentId} failed: ${errorText(cause)}`);
          return false;
        }),
      onSuccess: () => awaitEnvironmentDeleted(bb, environmentId, pollInterval, deleteTimeout),
    }),
  );
};

/**
 * Worktree records are written by the engine, which knows the run, and removed here once the environment is gone.
 * A record whose deletion failed stays behind for the boot-time orphan sweep.
 */
export const makeWorkspaceHostLayer = (
  bb: BbPluginApi,
  options: WorkspaceHostOptions = {},
): Layer.Layer<WorkspaceHost, never, Ledger> =>
  Layer.effect(
    WorkspaceHost,
    Effect.gen(function* () {
      const ledger = yield* Ledger;
      let client: CodemodeHostClient | undefined = options.hostClient;
      const hostClient = (): CodemodeHostClient => (client ??= bb.hosts.experimental_client({ contract: hostContract }));
      const pollInterval = options.worktreePoll ?? '500 millis';
      const readyTimeout = options.worktreeReadyTimeout ?? '60 seconds';
      const deleteTimeout = options.worktreeDeleteTimeout ?? '15 seconds';

      const hostFailed = (operation: string) => (cause: unknown) =>
        new HostExecFailed({ operation, reason: errorText(cause) });

      const confined = (operation: string, target: WorkspaceTarget, relPath: string) => {
        if (relPath.length === 0) {
          return Effect.fail(new HostExecFailed({ operation, reason: 'Path must not be empty.' }));
        }
        const absolute = resolveWithinRoot(target.rootPath, relPath);
        return absolute === null
          ? Effect.fail(new HostExecFailed({ operation, reason: `Path '${relPath}' escapes the workspace root.` }))
          : Effect.succeed(absolute);
      };

      const readFromHost = (target: WorkspaceTarget, relPath: string) =>
        Effect.gen(function* () {
          yield* confined('read', target, relPath);
          return yield* Effect.tryPromise({
            try: (signal) =>
              hostClient().call('readFile', { rootPath: target.rootPath, path: relPath }, { hostId: target.hostId, signal }),
            catch: hostFailed('read'),
          });
        });

      const read: WorkspaceHostInterface['read'] = Effect.fn('WorkspaceHost.read')(function* (target, relPath) {
        const file = yield* readFromHost(target, relPath);
        if (!file.exists) {
          return yield* Effect.fail(new HostExecFailed({ operation: 'read', reason: `Path does not exist: ${relPath}` }));
        }
        return file.content;
      });

      const readOptional: WorkspaceHostInterface['readOptional'] = Effect.fn('WorkspaceHost.readOptional')(function* (
        target,
        relPath,
      ) {
        const file = yield* readFromHost(target, relPath);
        return file.exists ? file.content : null;
      });

      const exists: WorkspaceHostInterface['exists'] = Effect.fn('WorkspaceHost.exists')(function* (target, relPath) {
        yield* confined('exists', target, relPath);
        const result = yield* Effect.tryPromise({
          try: (signal) =>
            hostClient().call('fileExists', { rootPath: target.rootPath, path: relPath }, { hostId: target.hostId, signal }),
          catch: hostFailed('exists'),
        });
        return result.exists;
      });

      const list: WorkspaceHostInterface['list'] = Effect.fn('WorkspaceHost.list')(function* (target, query, limit) {
        const result = yield* Effect.tryPromise({
          try: (signal) =>
            hostClient().call(
              'listFiles',
              {
                rootPath: target.rootPath,
                ...(query !== undefined ? { query } : {}),
                ...(limit !== undefined ? { limit } : {}),
              },
              { hostId: target.hostId, signal },
            ),
          catch: hostFailed('list'),
        });
        return result.files;
      });

      const write: WorkspaceHostInterface['write'] = (target, relPath, content) =>
        Effect.tryPromise({
          try: (signal) =>
            hostClient().call('writeFile', { rootPath: target.rootPath, path: relPath, content }, { hostId: target.hostId, signal }),
          catch: hostFailed('write'),
        });

      const grep: WorkspaceHostInterface['grep'] = (target, pattern, glob, limit) =>
        Effect.tryPromise({
          try: (signal) =>
            hostClient().call(
              'grep',
              {
                rootPath: target.rootPath,
                pattern,
                ...(glob !== undefined ? { glob } : {}),
                ...(limit !== undefined ? { limit } : {}),
              },
              { hostId: target.hostId, signal },
            ),
          catch: hostFailed('grep'),
        });

      const clampExecBound = (value: number, min: number, max: number): number =>
        Math.min(max, Math.max(min, Math.floor(value)));

      const exec: WorkspaceHostInterface['exec'] = (target, cmd, opts = {}) => {
        const timeoutMs =
          opts.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs)
            ? clampExecBound(opts.timeoutMs, MIN_EXEC_TIMEOUT_MS, MAX_EXEC_TIMEOUT_MS)
            : undefined;
        const maxOutputBytes =
          opts.maxOutputBytes !== undefined && Number.isFinite(opts.maxOutputBytes)
            ? clampExecBound(opts.maxOutputBytes, MIN_EXEC_OUTPUT_BYTES, MAX_EXEC_OUTPUT_BYTES)
            : undefined;
        return Effect.tryPromise({
          try: (signal) =>
            hostClient().call(
              'exec',
              {
                rootPath: target.rootPath,
                cmd,
                ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
                ...(timeoutMs !== undefined ? { timeoutMs } : {}),
                ...(maxOutputBytes !== undefined ? { maxOutputBytes } : {}),
              },
              { hostId: target.hostId, signal, timeoutMs: (timeoutMs ?? 120_000) + 15_000 },
            ),
          catch: hostFailed('exec'),
        });
      };

      const diff: WorkspaceHostInterface['diff'] = (target, onlyPath) =>
        Effect.tryPromise({
          try: (signal) => hostClient().call(
            'diff',
            { rootPath: target.rootPath, ...(onlyPath ? { onlyPath } : {}) },
            { hostId: target.hostId, signal },
          ),
          catch: hostFailed('diff'),
        });

      const releaseWorktree = (environmentId: string) =>
        deleteWorktreeEnvironment(bb, environmentId, { pollInterval, deleteTimeout }).pipe(
          Effect.flatMap((gone) => (gone ? ledger.deleteWorktreeRecord(environmentId) : Effect.void)),
        );

      const awaitReady = (environmentId: string) =>
        Effect.gen(function* () {
          while (true) {
            const environment = yield* Effect.tryPromise({
              try: (signal) => bb.sdk.environments.get({ environmentId, signal }),
              catch: (cause) => new WorktreeFailed({ phase: 'ready', environmentId, reason: errorText(cause) }),
            });
            if (environment.status === 'ready') return environment;
            if (environment.status === 'error' || environment.status === 'destroyed') {
              return yield* Effect.fail(
                new WorktreeFailed({
                  phase: 'ready',
                  environmentId,
                  reason: environment.statusMessage ?? `Worktree ended in status '${environment.status}'.`,
                }),
              );
            }
            yield* Effect.sleep(pollInterval);
          }
        }).pipe(
          Effect.timeoutOrElse({
            duration: readyTimeout,
            orElse: () =>
              Effect.fail(
                new WorktreeFailed({
                  phase: 'ready',
                  environmentId,
                  reason: `Worktree was not ready within ${Duration.format(Duration.fromInputUnsafe(readyTimeout))}.`,
                }),
              ),
          }),
        );

      const acquireWorktree: WorkspaceHostInterface['acquireWorktree'] = Effect.fn('WorkspaceHost.acquireWorktree')(
        function* (args) {
          const created = yield* Effect.acquireRelease(
            Effect.tryPromise({
              try: (signal) =>
                bb.sdk.environments.experimental_create({
                  projectId: args.projectId,
                  hostId: args.hostId,
                  provider: {
                    id: GIT_WORKTREE_PROVIDER_ID,
                    inputs: {
                      branch: args.baseBranch !== undefined ? { kind: 'named', name: args.baseBranch } : { kind: 'default' },
                    },
                  },
                  name: args.label,
                  // `hold: 'plugin'` would make BB refuse to spawn worker threads into the worktree.
                  hold: 'user',
                  signal,
                }),
              catch: (cause) => new WorktreeFailed({ phase: 'create', environmentId: null, reason: errorText(cause) }),
            }),
            // Worker threads in the worktree are archived before the scope closes.
            (environment) => releaseWorktree(environment.id),
          );
          const ready = created.status === 'ready' ? created : yield* awaitReady(created.id);
          if (ready.path === null) {
            return yield* Effect.fail(
              new WorktreeFailed({ phase: 'ready', environmentId: ready.id, reason: 'Ready worktree has no path.' }),
            );
          }
          return {
            environmentId: ready.id,
            hostId: ready.hostId,
            path: ready.path,
            branchName: ready.branchName ?? '',
          } satisfies WorktreeLease;
        },
      );

      const spillToThreadStorage: WorkspaceHostInterface['spillToThreadStorage'] = Effect.fn(
        'WorkspaceHost.spillToThreadStorage',
      )(function* ({ originThreadId, runId, content }) {
        const location = yield* Effect.tryPromise({
          try: (signal) => bb.sdk.threads.storageLocation({ threadId: originThreadId, signal }),
          catch: hostFailed('spill'),
        });
        const path = `${location.storageRootPath.replace(/\/+$/, '')}/bb-codemode/${spillFileName(runId)}`;
        const written = yield* Effect.tryPromise({
          try: () => bb.sdk.files.write({ hostId: location.hostId, path, content, createParents: true }),
          catch: hostFailed('spill'),
        });
        if (written.outcome !== 'written') {
          return yield* Effect.fail(new HostExecFailed({ operation: 'spill', reason: `Write to ${path} reported ${written.outcome}.` }));
        }
        return path;
      });

      return WorkspaceHost.of({ read, readOptional, exists, write, list, grep, exec, diff, acquireWorktree, spillToThreadStorage });
    }),
  );

// ---------------------------------------------------------------------------
// Synth
// ---------------------------------------------------------------------------

export interface SynthConfig {
  /** Tier 1: OpenAI-compatible endpoint, such as `https://api.openai.com/v1`. */
  readonly synthBaseUrl?: string;
  readonly synthApiKey?: string;
  readonly synthModel?: string;
  /** Tier 1 `reasoning_effort`. Dropped automatically when the endpoint rejects it. */
  readonly synthReasoningEffort?: string;
  /** Tier 2: BB `provider/model#effort` spec for the hidden synth thread. Defaults to the origin's provider. */
  readonly synthProfile?: string;
}

export interface SynthOptions {
  readonly fetch?: typeof fetch;
  /** Tier 1 repair attempts after an invalid reply. */
  readonly maxHttpRepairs?: number;
  readonly httpTimeoutMs?: number;
  readonly threadTimeoutMs?: number;
}

const DEFAULT_SYNTH_SYSTEM =
  'You are a stateless text function inside a script. You have no tools and must not try to use any. ' +
  'Answer from the prompt and input alone.';

/** Item types that are not tool use. Every other `item/started` item is a tool call. */
const NON_TOOL_ITEMS = new Set(['agentMessage', 'reasoning', 'userMessage', 'contextCompaction', 'plan', 'planSteps']);

/** Names of the tools a thread's `item/started` events show it used. */
export function toolCallsInEvents(rows: ReadonlyArray<{ readonly type: string; readonly data: unknown }>): string[] {
  const tools: string[] = [];
  for (const row of rows) {
    if (row.type !== 'item/started' || !isPlainRecord(row.data)) continue;
    const item = row.data['item'];
    if (!isPlainRecord(item) || typeof item['type'] !== 'string') continue;
    if (NON_TOOL_ITEMS.has(item['type'])) continue;
    const name = typeof item['tool'] === 'string' ? item['tool'] : item['type'];
    tools.push(name);
  }
  return tools;
}

const synthUserPrompt = (request: SynthRequest, compiled: CompiledStructuredSchema | null): string => {
  const parts = [request.prompt];
  if (request.input !== undefined) parts.push('', 'Input:', '```json', JSON.stringify(request.input, null, 2), '```');
  if (compiled !== null) {
    parts.push(
      '',
      'Reply with only JSON, no prose, matching this JSON Schema:',
      '```json',
      JSON.stringify(valueSchemaOf(compiled), null, 2),
      '```',
    );
  }
  return parts.join('\n');
};

const repairPrompt = (issues: ReadonlyArray<string>): string =>
  ['Your reply did not match the schema:', ...issues.map((i) => `- ${i}`), 'Reply again with only the corrected JSON.'].join('\n');

type Settled = { readonly ok: true; readonly value: JsonValue | string } | { readonly ok: false; readonly issues: string[] };

const settleReply = (text: string, compiled: CompiledStructuredSchema | null): Settled => {
  if (compiled === null) return { ok: true, value: text.trim() };
  const parsed = parseJsonReply(text);
  if (!parsed.ok) return { ok: false, issues: [parsed.issue] };
  const result = compiled.validate(parsed.value);
  return result.ok ? { ok: true, value: result.value } : { ok: false, issues: result.issues };
};

interface ChatMessage {
  readonly role: 'system' | 'user' | 'assistant';
  readonly content: string;
}

export const makeSynthLayer = (
  bb: BbPluginApi,
  getConfig: () => SynthConfig | Promise<SynthConfig>,
  options: SynthOptions = {},
): Layer.Layer<Synth> =>
  Layer.sync(
    Synth,
    () => {
      const watcher = makeTurnWatcher(bb);
      const doFetch = options.fetch ?? globalThis.fetch;
      const maxHttpRepairs = options.maxHttpRepairs ?? 2;
      const httpTimeoutMs = options.httpTimeoutMs ?? 120_000;
      const threadTimeoutMs = options.threadTimeoutMs ?? 10 * 60_000;
      let reasoningUnsupported = false;

      const loadConfig = Effect.tryPromise({
        try: async () => getConfig(),
        catch: (cause) => new SynthUnavailable({ reason: `Reading synth settings failed: ${errorText(cause)}` }),
      });

      // ---------------- Tier 1: stateless HTTP ----------------

      interface PostChatArgs {
        readonly config: Required<Pick<SynthConfig, 'synthBaseUrl' | 'synthApiKey'>> & Pick<SynthConfig, 'synthReasoningEffort'>;
        readonly model: string;
        readonly messages: ReadonlyArray<ChatMessage>;
        readonly maxTokens: number | undefined;
        readonly timeoutMs: number;
      }

      const postChat = ({ config, model, messages, maxTokens, timeoutMs }: PostChatArgs) =>
        Effect.gen(function* () {
          const send = (withReasoning: boolean) =>
            Effect.tryPromise({
              try: async (signal) => {
                const response = await doFetch(`${config.synthBaseUrl.replace(/\/+$/, '')}/chat/completions`, {
                  method: 'POST',
                  headers: { 'content-type': 'application/json', authorization: `Bearer ${config.synthApiKey}` },
                  body: JSON.stringify({
                    model,
                    messages,
                    ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
                    ...(withReasoning ? { reasoning_effort: config.synthReasoningEffort ?? 'low' } : {}),
                  }),
                  signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
                });
                return { status: response.status, headers: response.headers, body: await response.text() };
              },
              catch: (cause) => new SynthUnavailable({ reason: `Synth request failed: ${errorText(cause)}` }),
            });

          let response = yield* send(!reasoningUnsupported);
          if (!reasoningUnsupported && response.status === 400 && /reasoning/i.test(response.body)) {
            reasoningUnsupported = true;
            response = yield* send(false);
          }
          if (response.status === 429) {
            const retryAfter = Number(response.headers.get('retry-after'));
            const now = yield* Clock.currentTimeMillis;
            return yield* Effect.fail(
              new WorkerFailed({
                threadId: null,
                providerId: 'synth-http',
                model,
                reason: `Synth endpoint rate limited: ${response.body.slice(0, 300)}`,
                isRateLimit: true,
                resetAtMs: Number.isFinite(retryAfter) && retryAfter > 0 ? now + retryAfter * 1000 : null,
              }),
            );
          }
          if (response.status < 200 || response.status >= 300) {
            return yield* Effect.fail(
              new SynthUnavailable({ reason: `Synth endpoint answered ${response.status}: ${response.body.slice(0, 300)}` }),
            );
          }
          const parsed = parseJsonReply(response.body);
          const content = parsed.ok ? chatContent(parsed.value) : null;
          if (content === null) {
            return yield* Effect.fail(new SynthUnavailable({ reason: 'Synth endpoint returned no message content.' }));
          }
          return content;
        });

      const httpComplete = Effect.fn('Synth.httpComplete')(function* (
        request: SynthRequest,
        config: Required<Pick<SynthConfig, 'synthBaseUrl' | 'synthApiKey' | 'synthModel'>> & Pick<SynthConfig, 'synthReasoningEffort'>,
        model: string,
        compiled: CompiledStructuredSchema | null,
      ) {
        const messages: ChatMessage[] = [
          { role: 'system', content: request.system ?? DEFAULT_SYNTH_SYSTEM },
          { role: 'user', content: synthUserPrompt(request, compiled) },
        ];
        let text = '';
        let issues: string[] = [];
        const effectiveTimeoutMs = request.timeoutMs ?? httpTimeoutMs;
        for (let attempt = 0; attempt <= maxHttpRepairs; attempt += 1) {
          text = yield* postChat({
            config,
            model,
            messages,
            maxTokens: request.maxTokens,
            timeoutMs: effectiveTimeoutMs,
          });
          const settled = settleReply(text, compiled);
          if (settled.ok) return settled.value;
          issues = settled.issues;
          messages.push({ role: 'assistant', content: text }, { role: 'user', content: repairPrompt(issues) });
        }
        return yield* Effect.fail(new SchemaInvalid({ label: request.label, issues, lastOutput: text }));
      });

      // ---------------- Tier 2: fresh hidden thread ----------------

      const sdk = <A>(operation: string, run: (signal: AbortSignal) => Promise<A>, threadId: string | null, providerId = '') =>
        Effect.tryPromise({
          try: run,
          catch: (cause) =>
            new WorkerFailed({
              threadId,
              providerId,
              model: '',
              reason: `${operation} failed: ${errorText(cause)}`,
              isRateLimit: false,
              resetAtMs: null,
            }),
        });

      const toolsUsedSince = (threadId: string, afterSeq: number) =>
        Effect.gen(function* () {
          const tools: string[] = [];
          let cursor = afterSeq;
          for (let page = 0; page < 20; page += 1) {
            const rows = yield* sdk(
              'threads.events.list',
              (signal) =>
                bb.sdk.threads.events.list({ threadId, types: ['item/started'], afterSeq: cursor, limit: 100, order: 'asc', signal }),
              threadId,
            );
            tools.push(...toolCallsInEvents(rows));
            if (rows.length < 100) break;
            cursor = rows[rows.length - 1]!.seq;
          }
          const lastSeq = yield* sdk(
            'threads.events.list',
            (signal) => bb.sdk.threads.events.list({ threadId, limit: 1, order: 'desc', signal }),
            threadId,
          ).pipe(Effect.map((rows) => rows[0]?.seq ?? cursor));
          return { tools, lastSeq };
        });

      const turnFailureReason = (end: Exclude<TurnEnd, { kind: 'idle' }>): string =>
        end.kind === 'archived' ? 'The synth thread was archived before its turn finished.' : end.error ?? 'The synth turn failed.';

      const threadTurn = (threadId: string, subscription: TurnSubscription, providerId: string, model: string) =>
        subscription.next.pipe(
          Effect.flatMap((end) => {
            if (end.kind === 'idle') return Effect.succeed(end.text ?? '');
            const reason = turnFailureReason(end);
            return Effect.fail(
              new WorkerFailed({
                threadId,
                providerId,
                model,
                reason,
                isRateLimit: end.kind === 'failed' && RATE_LIMIT_PATTERN.test(reason),
                resetAtMs: null,
              }),
            );
          }),
        );

      /** Synth threads sit one level below the run's origin thread. */
      const synthDepthOf = (originThreadId: string) =>
        sdk('threads.getPluginMetadata', (signal) => bb.sdk.threads.getPluginMetadata({ threadId: originThreadId, signal }), originThreadId).pipe(
          Effect.flatMap((raw) => {
            const parsed = parseThreadMetadata(raw);
            switch (parsed.kind) {
              case 'origin':
                return Effect.succeed(1);
              case 'worker':
                return Effect.succeed(parsed.meta.depth + 1);
              case 'synth':
                return Effect.fail(new SynthUnavailable({ reason: 'A synth thread cannot start another synth thread.' }));
              case 'invalid':
                return Effect.fail(new SynthUnavailable({ reason: `Origin thread metadata is invalid: ${parsed.reason}` }));
            }
          }),
        );

      const sendRepair = (threadId: string, providerId: string, issues: ReadonlyArray<string>) =>
        sdk(
          'threads.send',
          () => bb.sdk.threads.send({ threadId, mode: 'queue-if-active', input: textInput(repairPrompt(issues)) }),
          threadId,
          providerId,
        );

      const archiveSynth = (spawned: { readonly threadId: string; readonly subscription: TurnSubscription }) =>
        Effect.suspend(() => {
          watcher.close(spawned.threadId, spawned.subscription);
          return stopAndArchiveThread(bb, spawned.threadId);
        });

      interface SynthTurnsArgs {
        readonly threadId: string;
        readonly subscription: TurnSubscription;
        readonly providerId: string;
        readonly model: string;
        readonly compiled: CompiledStructuredSchema | null;
        readonly label: string;
      }

      const synthTurnsUntimed = Effect.fn('Synth.turns')(function* (args: SynthTurnsArgs) {
        const { threadId, subscription, providerId, model, compiled } = args;
        let text = yield* threadTurn(threadId, subscription, providerId, model);
        let scan = yield* toolsUsedSince(threadId, 0);
        if (scan.tools.length > 0) return yield* Effect.fail(new SynthToolUse({ threadId, toolsCalled: scan.tools }));
        let settled = settleReply(text, compiled);
        if (settled.ok) return settled.value;
        yield* sendRepair(threadId, providerId, settled.issues);
        text = yield* threadTurn(threadId, subscription, providerId, model);
        scan = yield* toolsUsedSince(threadId, scan.lastSeq);
        if (scan.tools.length > 0) return yield* Effect.fail(new SynthToolUse({ threadId, toolsCalled: scan.tools }));
        settled = settleReply(text, compiled);
        if (settled.ok) return settled.value;
        return yield* Effect.fail(new SchemaInvalid({ label: args.label, issues: settled.issues, lastOutput: text }));
      });

      const synthTurns = (args: SynthTurnsArgs & { readonly timeoutMs: number }) =>
        synthTurnsUntimed(args).pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(args.timeoutMs),
            orElse: () =>
              Effect.fail(
                new WorkerFailed({
                  threadId: args.threadId,
                  providerId: args.providerId,
                  model: args.model,
                  reason: `Synth thread timed out after ${args.timeoutMs} ms.`,
                  isRateLimit: false,
                  resetAtMs: null,
                }),
              ),
          }),
        );

      const threadComplete = Effect.fn('Synth.threadComplete')(function* (
        request: SynthRequest,
        config: SynthConfig,
        compiled: CompiledStructuredSchema | null,
      ) {
        const origin = yield* sdk('threads.get', (signal) => bb.sdk.threads.get({ threadId: request.originThreadId, signal }), request.originThreadId);
        const requested = request.model !== undefined ? parseModelSpec(request.model) : {};
        const profile = config.synthProfile !== undefined && config.synthProfile.trim() !== '' ? parseModelSpec(config.synthProfile) : {};
        const providerId = requested.providerId ?? profile.providerId ?? origin.providerId;
        let model = requested.model ?? (requested.providerId === undefined ? profile.model : undefined);
        let reasoningLevel = requested.reasoningLevel ?? profile.reasoningLevel;
        if (model === undefined && providerId === origin.providerId) {
          const execution = yield* sdk(
            'threads.defaultExecutionOptions',
            (signal) => bb.sdk.threads.defaultExecutionOptions({ threadId: request.originThreadId, signal }),
            request.originThreadId,
          );
          model = execution?.model;
          reasoningLevel ??= execution?.reasoningLevel || undefined;
        }
        const projectId = request.projectId ?? origin.projectId;
        const environmentId = request.environmentId ?? origin.environmentId;
        const depth = yield* synthDepthOf(request.originThreadId);
        const system = request.system ?? DEFAULT_SYNTH_SYSTEM;
        const spawnArgs: SpawnArgs = {
          projectId,
          environment: environmentId !== null ? { type: 'reuse', environmentId } : { type: 'project-default' },
          prompt: `${system}\nDo not call any tools, read files or run commands.\n\n${synthUserPrompt(request, compiled)}`,
          title: `Code Mode llm: ${request.label}`,
          visibility: 'hidden',
          lifecycleOwnerThreadId: request.originThreadId,
          providerId,
          ...(model !== undefined ? { model } : {}),
          ...(reasoningLevel !== undefined ? { reasoningLevel } : {}),
          permissionMode: 'accept-edits',
          pluginMetadata: { bbCodemodeSynth: 1, runId: request.runId, depth },
        };
        const spawnSynth = Effect.tryPromise({
          try: () =>
            bb.sdk.threads.spawn(spawnArgs).then((thread) => ({
              threadId: thread.id,
              subscription: watcher.open(thread.id),
            })),
          catch: (cause) => new SynthUnavailable({ reason: `Starting a synth thread failed: ${errorText(cause)}` }),
        });
        // The spawn is the uninterruptible acquire; the turns stay interruptible and the release archives.
        return yield* Effect.acquireRelease(spawnSynth, archiveSynth).pipe(
          Effect.tap(({ threadId }) =>
            request.onThreadSpawned !== undefined
              ? request.onThreadSpawned(threadId).pipe(Effect.ignore)
              : Effect.void,
          ),
          Effect.flatMap(({ threadId, subscription }) =>
            synthTurns({
              threadId,
              subscription,
              providerId,
              model: model ?? '',
              compiled,
              label: request.label,
              timeoutMs: request.timeoutMs ?? threadTimeoutMs,
            }),
          ),
          Effect.scoped,
        );
      });

      const complete: SynthInterface['complete'] = Effect.fn('Synth.complete')(function* (request) {
        const compiled = request.schema === null ? null : yield* compileOrFail(request.label, request.schema);
        const config = yield* loadConfig;
        const requested = request.model !== undefined ? parseModelSpec(request.model) : {};
        const { synthBaseUrl, synthApiKey, synthModel } = config;
        const httpReady =
          requested.providerId === undefined &&
          synthBaseUrl !== undefined && synthBaseUrl !== '' &&
          synthApiKey !== undefined && synthApiKey !== '' &&
          synthModel !== undefined && synthModel !== '';
        if (httpReady) {
          const model = requested.model ?? synthModel;
          return yield* httpComplete(
            request,
            {
              synthBaseUrl,
              synthApiKey,
              synthModel,
              ...(config.synthReasoningEffort !== undefined ? { synthReasoningEffort: config.synthReasoningEffort } : {}),
            },
            model,
            compiled,
          );
        }
        return yield* threadComplete(request, config, compiled);
      });

      return Synth.of({ complete });
    },
  );

const chatContent = (body: unknown): string | null => {
  if (!isPlainRecord(body) || !Array.isArray(body['choices'])) return null;
  const choice: unknown = body['choices'][0];
  if (!isPlainRecord(choice) || !isPlainRecord(choice['message'])) return null;
  const content = choice['message']['content'];
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part: unknown) => (isPlainRecord(part) && typeof part['text'] === 'string' ? part['text'] : ''))
      .join('');
  }
  return null;
};

// ---------------------------------------------------------------------------
// McpBridge: Executor's non-blocking script-call RPCs
// ---------------------------------------------------------------------------

const scriptInteractionSchema = z.object({
  kind: z.enum(['approval', 'input']),
  title: z.string(),
  rendererId: z.string(),
  payload: z.record(z.string(), jsonValueSchema),
  timeoutMs: z.number(),
});

const scriptCallOutcomeSchema = z.union([
  z.object({
    status: z.literal('done'),
    ok: z.literal(true),
    value: jsonValueSchema.optional(),
    view: viewSchema.optional(),
  }),
  z.object({ status: z.literal('done'), ok: z.literal(false), error: z.string() }),
  z.object({ status: z.literal('needs-input'), callId: z.string(), interaction: scriptInteractionSchema }),
  z.object({ status: z.literal('running'), callId: z.string() }),
]);
type ScriptCallOutcome = z.infer<typeof scriptCallOutcomeSchema>;

export type ScriptCallDecision =
  | { readonly kind: 'approve'; readonly scope: 'once' | 'session' }
  | { readonly kind: 'deny' }
  | { readonly kind: 'submit'; readonly values: Record<string, unknown> }
  | { readonly kind: 'cancel' };

/**
 * Maps a submitted approval form to Executor's script decision.
 * Accepts the `executor-approval` renderer's `action` replies and direct `kind` decisions.
 */
export function toScriptDecision(value: unknown): ScriptCallDecision {
  if (!isPlainRecord(value)) return { kind: 'cancel' };
  switch (value['kind']) {
    case 'approve':
      return { kind: 'approve', scope: value['scope'] === 'session' ? 'session' : 'once' };
    case 'deny':
      return { kind: 'deny' };
    case 'cancel':
      return { kind: 'cancel' };
    case 'submit':
      return isPlainRecord(value['values']) ? { kind: 'submit', values: value['values'] } : { kind: 'cancel' };
  }
  switch (value['action']) {
    case 'allow-once':
      return { kind: 'approve', scope: 'once' };
    case 'allow-thread':
    case 'always-allow':
      return { kind: 'approve', scope: 'session' };
    case 'deny':
      return { kind: 'deny' };
    case 'submit':
      return isPlainRecord(value['content']) ? { kind: 'submit', values: value['content'] } : { kind: 'cancel' };
  }
  return { kind: 'cancel' };
}

const decisionTitle = (decision: ScriptCallDecision): string => {
  switch (decision.kind) {
    case 'approve':
      return decision.scope === 'session' ? 'Allowed for this run' : 'Allowed once';
    case 'deny':
      return 'Denied';
    case 'submit':
      return 'Submitted';
    case 'cancel':
      return 'Cancelled';
  }
};

export interface McpBridgeOptions {
  /** Renderer id passed to `bb.ui.requestInput`. Defaults to the interaction's own id (`executor-approval`). */
  readonly approvalRendererId?: string;
  /** Guards against an Executor that never settles. */
  readonly maxSteps?: number;
}

export const makeMcpBridgeLayer = (bb: BbPluginApi, options: McpBridgeOptions = {}): Layer.Layer<McpBridge> =>
  Layer.sync(
    McpBridge,
    () => {
      const maxSteps = options.maxSteps ?? 500;

      const rpc = (operation: string, method: string, input: Record<string, unknown>) =>
        isJsonValue(input)
          ? Effect.tryPromise({
              try: (signal) =>
                bb.sdk.plugins.callRpc({
                  pluginId: EXECUTOR_PLUGIN_ID,
                  method,
                  input,
                  outputSchema: scriptCallOutcomeSchema,
                  signal,
                }),
              catch: (cause) => new ExecutorBridgeError({ operation, reason: `${method} failed: ${errorText(cause)}` }),
            })
          : Effect.fail(new ExecutorBridgeError({ operation, reason: `${method} input is not a JSON value.` }));

      const ask = (originThreadId: string, interaction: z.infer<typeof scriptInteractionSchema>) =>
        Effect.tryPromise({
          try: (signal) =>
            bb.ui.requestInput(
              {
                threadId: originThreadId,
                rendererId: options.approvalRendererId ?? interaction.rendererId,
                title: interaction.title,
                payload: interaction.payload,
                timeoutMs: interaction.timeoutMs,
                describeSubmission: (value) => ({ title: decisionTitle(toScriptDecision(value)) }),
              },
              { signal },
            ),
          catch: (cause) => new ExecutorBridgeError({ operation: 'approval', reason: `Asking for approval failed: ${errorText(cause)}` }),
        }).pipe(
          Effect.map((result): ScriptCallDecision => (result.outcome === 'submitted' ? toScriptDecision(result.value) : { kind: 'cancel' })),
        );

      const cancelScriptCall = (callId: string) =>
        Effect.tryPromise(() =>
          bb.sdk.plugins.callRpc({
            pluginId: EXECUTOR_PLUGIN_ID,
            method: 'scriptCallCancel',
            input: { callId },
            outputSchema: z.object({ cancelled: z.boolean() }),
          }),
        ).pipe(Effect.ignore);

      const run = (
        operation: string,
        { originThreadId, projectId, onView }: McpCallContext,
        args: Record<string, unknown>,
      ) => {
        let activeCallId: string | null = null;
        return Effect.gen(function* () {
          let outcome: ScriptCallOutcome = yield* rpc(operation, 'scriptCallStart', {
            threadId: originThreadId,
            projectId,
            toolName: operation,
            args,
          });
          for (let step = 0; step < maxSteps; step += 1) {
            switch (outcome.status) {
              case 'done':
                activeCallId = null;
                if (outcome.ok) {
                  if (outcome.view) onView?.(outcome.view);
                  return outcome.value ?? null;
                }
                return yield* Effect.fail(new ExecutorBridgeError({ operation, reason: outcome.error }));
              case 'running':
                activeCallId = outcome.callId;
                outcome = yield* rpc(operation, 'scriptCallWait', { callId: outcome.callId });
                break;
              case 'needs-input': {
                activeCallId = outcome.callId;
                const decision = yield* ask(originThreadId, outcome.interaction);
                outcome = yield* rpc(operation, 'scriptCallRespond', { callId: outcome.callId, decision });
                break;
              }
            }
          }
          return yield* Effect.fail(new ExecutorBridgeError({ operation, reason: `Executor did not settle after ${maxSteps} steps.` }));
        }).pipe(
          Effect.onInterrupt(() =>
            Effect.suspend(() => {
              const callId = activeCallId;
              return callId === null ? Effect.void : cancelScriptCall(callId);
            }),
          ),
          Effect.withSpan(`McpBridge.${operation}`),
        );
      };

      return McpBridge.of({
        search: ({ query, namespace, limit, ...context }) =>
          run('search', context, {
            ...(query !== undefined ? { query } : {}),
            ...(namespace !== undefined ? { namespace } : {}),
            ...(limit !== undefined ? { limit } : {}),
          }),
        describe: ({ paths, ...context }) => run('describe', context, { paths: [...paths] }),
        call: ({ path, input, ...context }) => run('call', context, { calls: { path, input } }),
        execute: ({ code, ...context }) => run('execute', context, { code }),
      });
    },
  );
