import { randomUUID } from 'node:crypto';
import { experimental_PluginRpcRefusal, type BbPluginApi } from '@get-bb/plugin-sdk';
import type {
  BotCardView,
  BotDetailView,
  BotSummaryView,
  ConcreteExecutorChoice,
  CreateBotInput,
  ExecutorConnectionView,
  UpdateBotInput,
} from '../contracts.ts';
import {
  buildBootstrapPrompt,
  buildVerificationPrompt,
  type BotThreads,
  type RotateProviderInput,
} from './bot-threads.ts';
import { PROVISIONAL_BOT_NAME } from './constants.ts';
import {
  ADMISSIONS_WINDOW_MS,
  DEFAULT_OPEN_REVIEW_MS,
  computeNextWakeAt,
  formatScheduleLabel,
  formatStatusHeadline,
  parseBlockerJson,
  parseTimestampInput,
  parseWakeupsJson,
} from './engine.ts';
import {
  getLiveThreadExecution,
  parseEnvironmentJson,
  resolveOriginProjectId,
  resolvePersonalProjectId,
  resolveSpawnExecution,
  type CreateThreadEnvironmentArgs,
} from './execution.ts';
import {
  listExecutorConnections,
  parseExecutorChoiceJson,
  resolveExecutorForThread,
  setThreadExecutorChoice,
} from './executor.ts';
import {
  decideLifecycle,
  validateSchedule,
  type LifecycleDecision,
} from './lifecycle.ts';
import {
  getNotificationStatus,
  toDeferredPushJson,
  type NotificationDispatcher,
} from './notifier.ts';
import type { BotScheduler, RunnerFailureArgs, TickResult } from './scheduler.ts';
import type { BotStore, UpdateBotRecordInput } from './store.ts';
import type {
  BotBlocker,
  BotRecord,
  BotReviewAction,
  BotRunStatus,
  BotWakeup,
  ExecutorThreadChoice,
  NotificationSettings,
} from './types.ts';

const MAX_WAKEUPS_PER_BOT = 20;
const DEFAULT_VERIFICATION_WAIT_MS = 25_000;

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed JSON and return empty object.
  }
  return {};
}

export function normaliseWakeupsInput(
  items: ReadonlyArray<{ id?: string; at: number | string; label?: string }>,
): { ok: true; wakeups: BotWakeup[] } | { ok: false; error: string } {
  const result: BotWakeup[] = [];
  for (const item of items.slice(0, MAX_WAKEUPS_PER_BOT)) {
    const at = parseTimestampInput(item.at);
    if (at === null) {
      return {
        ok: false,
        error: `Invalid wakeup timestamp "${String(item.at)}". Use ISO-8601 or epoch milliseconds.`,
      };
    }
    result.push({
      id: item.id?.trim() || `wkp_${randomUUID().slice(0, 8)}`,
      at,
      label: (item.label ?? 'Follow-up').trim().slice(0, 120),
    });
  }
  result.sort((a, b) => a.at - b.at);
  return { ok: true, wakeups: result };
}

function sanitiseHttpLink(
  raw: string | undefined,
): { ok: true; link: string | null } | { ok: false; error: string } {
  if (!raw || !raw.trim()) return { ok: true, link: null };
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: 'Link must use http:// or https://.' };
    }
    return { ok: true, link: parsed.toString() };
  } catch {
    return { ok: false, error: `Invalid URL "${raw}".` };
  }
}

export function getExecutorConnectionNameMap(
  connections: readonly ExecutorConnectionView[],
): Map<string, string> {
  return new Map(connections.map(conn => [conn.id, conn.name]));
}

export interface ReportOutcomeParams {
  outcome: 'ready' | 'blocked' | 'quiet' | 'alert' | 'done';
  summary: string;
  headline?: string;
  sources?: string[];
  blocker?: {
    code: string;
    summary: string;
    missing?: string[];
    fix: BotBlocker['fix'];
  };
  title?: string;
  draft?: string;
  link?: string;
  urgent?: boolean;
  dedupeKey?: string;
}

export interface RememberStateParams {
  state?: Record<string, unknown>;
  statusSummary?: string | null;
  wakeAt?: number | string;
  wakeLabel?: string;
  clearWakeups?: boolean | string[];
}

export interface ConfigureFromChatParams {
  name?: string;
  agreement?: string;
  scheduleCron?: string | null;
  timezone?: string;
  wakeups?: Array<{ id?: string; at: number | string; label?: string }>;
  reviewAt?: number | string | null;
  onReview?: BotReviewAction | null;
  statusSummary?: string | null;
}

function resolveReviewPolicy(args: {
  cron: string | null;
  requestedReviewAt?: number | null;
  requestedOnReview?: BotReviewAction | null;
  currentReviewAt: number | null;
  currentOnReview: BotReviewAction | null;
  nowMs: number;
}): { reviewAt: number | null; onReview: BotReviewAction | null } {
  if (args.requestedReviewAt !== undefined) {
    const reviewAt = args.requestedReviewAt;
    const onReview =
      reviewAt === null
        ? null
        : (args.requestedOnReview ?? args.currentOnReview ?? 'done');
    return { reviewAt, onReview };
  }
  if (args.cron && args.currentReviewAt === null) {
    return {
      reviewAt: args.nowMs + DEFAULT_OPEN_REVIEW_MS,
      onReview: args.requestedOnReview ?? args.currentOnReview ?? 'pause',
    };
  }
  return {
    reviewAt: args.currentReviewAt,
    onReview: args.requestedOnReview !== undefined ? args.requestedOnReview : args.currentOnReview,
  };
}

export interface BotServiceDeps {
  bb: BbPluginApi;
  store: BotStore;
  threads: BotThreads;
  scheduler: BotScheduler;
  notifier: NotificationDispatcher;
  getNotificationSettings: () => Promise<NotificationSettings>;
  defaultTimezone: string;
  publishChanged: (botId?: string) => void;
  verificationWaitTimeoutMs?: number;
  now?: () => number;
}

export function createBotService(deps: BotServiceDeps) {
  const { bb, store, threads, scheduler, notifier, defaultTimezone, publishChanged } = deps;
  const nowFn = deps.now ?? Date.now;
  const verificationWaitTimeoutMs = deps.verificationWaitTimeoutMs ?? DEFAULT_VERIFICATION_WAIT_MS;
  const verificationWaiters = new Map<string, Set<() => void>>();

  const notifyVerificationSettled = (botId: string) => {
    const waiters = verificationWaiters.get(botId);
    if (!waiters) return;
    verificationWaiters.delete(botId);
    for (const resolve of waiters) {
      resolve();
    }
  };

  const assertValidSchedule = (args: {
    cron: string | null;
    timezone: string;
    nowMs: number;
    reviewAt?: number | null;
  }) => {
    const checked = validateSchedule(args);
    if (!checked.ok) {
      throw new experimental_PluginRpcRefusal({
        code: 'invalid',
        message: checked.error,
      });
    }
    return checked;
  };

  const applyLifecycleDecision = async (args: {
    bot: BotRecord;
    decision: LifecycleDecision;
    activeRunId: string | null;
    nowMs: number;
    extraPatch?: UpdateBotRecordInput;
  }): Promise<{ bot: BotRecord; runId: string | null }> => {
    const { bot, decision, activeRunId, nowMs, extraPatch } = args;
    let runId = activeRunId;
    if (decision.run.kind === 'finish' && activeRunId) {
      store.finishRun(activeRunId, {
        status: decision.run.status,
        ...(decision.run.summary !== undefined ? { summary: decision.run.summary } : {}),
        ...(decision.run.error !== undefined ? { error: decision.run.error } : {}),
        finishedAt: nowMs,
        ...(decision.run.onlyIfRunning ? { onlyIfRunning: true } : {}),
      });
    } else if (decision.run.kind === 'create') {
      const createdRun = store.createRun({
        botId: bot.id,
        trigger: decision.run.trigger,
        kind: 'llm_turn',
        status: decision.run.status,
        ...(decision.run.summary !== undefined ? { summary: decision.run.summary } : {}),
        ...(decision.run.error !== undefined ? { error: decision.run.error } : {}),
        startedAt: decision.run.startedAt ?? nowMs,
        finishedAt: nowMs,
      });
      runId = createdRun.id;
    }

    const patch: UpdateBotRecordInput = extraPatch
      ? { ...decision.patch, ...extraPatch }
      : decision.patch;
    const updated =
      Object.keys(patch).length > 0 ? (store.updateBot(bot.id, patch, nowMs) ?? bot) : bot;

    for (const effect of decision.effects) {
      if (effect === 'settle_verification') {
        notifyVerificationSettled(bot.id);
      } else if (effect === 'wake_scheduler') {
        scheduler.wake();
      } else if (effect === 'mark_quiet_read' && bot.threadId) {
        await threads.markQuietRead(bot.threadId);
      }
    }

    publishChanged(bot.id);
    return { bot: updated, runId };
  };

  const buildBotSummary = (
    bot: BotRecord,
    opts: {
      connectionNames?: ReadonlyMap<string, string>;
      latestRunStatuses?: ReadonlyMap<string, BotRunStatus>;
      admissionsByBotId?: ReadonlyMap<string, number>;
    } = {},
  ): BotSummaryView => {
    const nowMs = nowFn();
    const lastRunStatus = opts.latestRunStatuses
      ? (opts.latestRunStatuses.get(bot.id) ?? null)
      : (store.getLatestRun(bot.id)?.status ?? null);
    const admissions7d = opts.admissionsByBotId
      ? (opts.admissionsByBotId.get(bot.id) ?? 0)
      : (store.countAdmissionsByBotId(nowMs - ADMISSIONS_WINDOW_MS).get(bot.id) ?? 0);
    const executorChoice = parseExecutorChoiceJson(bot.executorChoiceJson);
    const executorConnectionName =
      executorChoice.kind === 'connection'
        ? (opts.connectionNames?.get(executorChoice.id) ?? executorChoice.id)
        : null;
    const wakeups = parseWakeupsJson(bot.wakeupsJson);
    const blocker = parseBlockerJson(bot.blockerJson);
    const live = threads.liveFacts(bot.id);
    const needsYou =
      bot.status !== 'archived' &&
      (bot.status === 'blocked' || bot.attentionAt !== null || live.hasPendingInteraction);

    return {
      id: bot.id,
      name: bot.name,
      status: bot.status,
      threadId: bot.threadId,
      threadGeneration: bot.threadGeneration,
      scheduleLabel: formatScheduleLabel(bot.cron, {
        timezone: bot.timezone,
        localTimezone: defaultTimezone,
        wakeups,
        nowMs,
      }),
      cron: bot.cron,
      timezone: bot.timezone,
      wakeups,
      blocker,
      statusSummary: bot.statusSummary,
      attentionSummary: bot.attentionSummary,
      attentionAt: bot.attentionAt,
      executorChoice,
      executorConnectionName,
      pushEnabled: bot.pushEnabled,
      unreadRunCount: bot.unreadRunCount,
      hasPendingInteraction: live.hasPendingInteraction,
      isRunning: live.isRunning,
      needsYou,
      lastCheckedAt: bot.lastCheckedAt,
      lastAttemptAt: bot.lastAttemptAt,
      lastRunStatus,
      nextRunAt: bot.nextRunAt,
      reviewAt: bot.reviewAt,
      onReview: bot.onReview,
      consecutiveFailures: bot.consecutiveFailures,
      admissions7d,
      updatedAt: bot.updatedAt,
    };
  };

  const buildBotDetail = (
    bot: BotRecord,
    connectionNames?: ReadonlyMap<string, string>,
  ): BotDetailView => ({
    ...buildBotSummary(bot, { connectionNames }),
    projectId: bot.projectId,
    originThreadId: bot.originThreadId,
    originProjectId: bot.originProjectId,
    providerId: bot.providerId,
    agreement: bot.agreement,
    state: parseJsonObject(bot.stateJson),
    createdAt: bot.createdAt,
  });

  const buildBotCard = async (
    bot: BotRecord,
    connectionNames?: ReadonlyMap<string, string>,
  ): Promise<BotCardView> => {
    const summary = buildBotSummary(bot, { connectionNames });
    const liveExec = await getLiveThreadExecution(bb, bot.threadId);
    const readOnlyNote =
      summary.executorChoice.kind === 'connection'
        ? `Won't send · prompt-enforced (${summary.executorConnectionName ?? summary.executorChoice.id} account is write-capable)`
        : null;
    return {
      id: summary.id,
      name: summary.name,
      status: summary.status,
      statusSummary: summary.statusSummary,
      attentionSummary: summary.attentionSummary,
      blocker: summary.blocker,
      scheduleLabel: summary.scheduleLabel,
      executorChoice: summary.executorChoice,
      executorConnectionName: summary.executorConnectionName,
      providerId: bot.providerId,
      model: liveExec.model,
      needsYou: summary.needsYou,
      lastCheckedAt: summary.lastCheckedAt,
      nextRunAt: summary.nextRunAt,
      panelPath: `/plugins/bots/bots/${bot.id}`,
      readOnlyNote,
    };
  };

  const triggerVerificationCheck = async (bot: BotRecord, reason: string): Promise<void> => {
    if (!bot.threadId || bot.status === 'paused' || bot.status === 'archived') {
      return;
    }
    const startedAt = nowFn();
    const run = store.createRun({
      botId: bot.id,
      trigger: 'manual',
      kind: 'llm_turn',
      status: 'running',
      startedAt,
    });
    threads.setActiveRun(bot.threadId, run.id);
    try {
      await bb.sdk.threads.send({
        threadId: bot.threadId,
        mode: 'queue-if-active',
        input: [
          {
            type: 'text',
            text: buildVerificationPrompt(bot, reason),
            mentions: [],
            visibility: 'agent-only',
          },
        ],
      });
      store.updateBot(bot.id, { lastAttemptAt: nowFn() }, nowFn());
    } catch (err) {
      threads.clearActiveRun(bot.threadId);
      const message = err instanceof Error ? err.message : String(err);
      store.finishRun(run.id, {
        status: 'failed',
        error: message,
        finishedAt: nowFn(),
      });
      bb.log.warn(`Verification check send failed for bot ${bot.id}: ${message}`);
    }
  };

  const createBot = async (
    input: CreateBotInput,
  ): Promise<{
    summary: BotSummaryView;
    bot: BotRecord;
    model: string | null;
    executorConnectionName: string | null;
  }> => {
    const trimmedName = input.name?.trim() ?? '';
    const openingPrompt = input.initialPrompt?.trim() ?? '';
    if (!trimmedName && !openingPrompt) {
      throw new experimental_PluginRpcRefusal({
        code: 'invalid',
        message: 'Provide either a bot name or an initial prompt.',
      });
    }
    const botName = trimmedName || PROVISIONAL_BOT_NAME;

    const nowMs = nowFn();
    const timezone = input.timezone?.trim() || defaultTimezone;
    const cron = input.cron?.trim() || null;
    const wakeups = input.wakeups ?? [];
    const review = resolveReviewPolicy({
      cron,
      requestedReviewAt: input.reviewAt,
      requestedOnReview: input.onReview,
      currentReviewAt: null,
      currentOnReview: null,
      nowMs,
    });

    assertValidSchedule({ cron, timezone, nowMs, reviewAt: review.reviewAt });

    const agreement = input.agreement ?? '';
    const pushEnabled = input.pushEnabled ?? true;

    const { projectId: originResolvedProjectId, originThreadProviderId } =
      await resolveOriginProjectId(bb, {
        requestedProjectId: input.projectId,
        originThreadId: input.originThreadId,
        originProjectId: input.originProjectId,
      });

    const projectId =
      input.originThreadId && input.workspace !== 'project'
        ? await resolvePersonalProjectId(bb)
        : originResolvedProjectId;

    const environment: CreateThreadEnvironmentArgs = input.originThreadId
      ? { type: 'project-default' }
      : (input.environment ?? { type: 'project-default' });

    const execution = await resolveSpawnExecution(
      bb,
      {
        projectId: originResolvedProjectId,
        originThreadId: input.originThreadId,
        providerId: input.providerId,
        model: input.model,
        reasoningLevel: input.reasoningLevel,
        serviceTier: input.serviceTier,
        permissionMode: input.permissionMode,
      },
      originThreadProviderId,
    );

    let concreteExecutorChoice: ConcreteExecutorChoice;
    let resolvedConnName: string | null = null;
    if (input.executorChoice && input.executorChoice.kind !== 'default') {
      concreteExecutorChoice = input.executorChoice;
    } else {
      const snapshot = await resolveExecutorForThread(bb, {
        threadId: input.originThreadId ?? null,
        projectId: originResolvedProjectId,
      });
      concreteExecutorChoice = snapshot.choice;
      resolvedConnName = snapshot.connectionName;
    }

    const botId = `bot_${randomUUID().slice(0, 12)}`;
    const bindingName = await threads.refreshExecutorContext(botId, concreteExecutorChoice);
    const executorConnectionName = bindingName ?? resolvedConnName;

    const draftBot = store.createBot({
      id: botId,
      name: botName,
      status: 'checking',
      threadId: null,
      threadGeneration: 1,
      projectId,
      originThreadId: input.originThreadId ?? null,
      originProjectId:
        input.originProjectId ?? (input.originThreadId ? originResolvedProjectId : null),
      environmentJson: JSON.stringify(environment),
      providerId: execution.providerId,
      executorChoiceJson: JSON.stringify(concreteExecutorChoice),
      agreement,
      cron,
      timezone,
      wakeupsJson: JSON.stringify(wakeups),
      pushEnabled,
      nextRunAt: null,
      reviewAt: review.reviewAt,
      onReview: review.onReview,
      nowMs,
    });

    try {
      const spawned = await threads.spawnBotThread({
        botId,
        title: draftBot.name,
        generation: 1,
        projectId,
        environment,
        execution,
        executorChoice: concreteExecutorChoice,
        ...(openingPrompt
          ? { openingPrompt }
          : { agentPrompt: buildBootstrapPrompt(draftBot) }),
        ...(input.originThreadId
          ? {
              copyConnectorsFrom: {
                sourceThreadId: input.originThreadId,
                sourceProjectId: input.originProjectId ?? projectId,
              },
            }
          : {}),
      });

      const bound = store.updateBot(botId, { threadId: spawned.id }, nowFn()) ?? draftBot;
      const nameMap =
        concreteExecutorChoice.kind === 'connection' && executorConnectionName
          ? new Map([[concreteExecutorChoice.id, executorConnectionName]])
          : undefined;

      publishChanged(botId);
      scheduler.wake();
      return {
        summary: buildBotSummary(bound, { connectionNames: nameMap }),
        bot: bound,
        model: execution.model ?? null,
        executorConnectionName,
      };
    } catch (err) {
      threads.clearBotRuntime(botId, null);
      store.deleteBot(botId);
      throw err;
    }
  };

  const setExecutor = async (
    botId: string,
    choice: ConcreteExecutorChoice,
    opts: { recheck?: boolean } = {},
  ): Promise<BotDetailView> => {
    const existing = store.getBot(botId);
    if (!existing) {
      throw new experimental_PluginRpcRefusal({
        code: 'not_found',
        message: `Bot ${botId} not found.`,
      });
    }

    const discovery = await listExecutorConnections(bb);
    const nameMap = getExecutorConnectionNameMap(discovery.connections);
    if (choice.kind === 'connection' && discovery.available) {
      if (!discovery.connections.some(c => c.id === choice.id)) {
        throw new experimental_PluginRpcRefusal({
          code: 'invalid',
          message: `Unknown Executor connection "${choice.id}".`,
        });
      }
    }

    if (existing.threadId) {
      await setThreadExecutorChoice(bb, existing.threadId, choice);
    }

    await threads.refreshExecutorContext(existing.id, choice);

    const nowMs = nowFn();
    const shouldCheck = existing.status !== 'paused' && existing.status !== 'archived';
    const updated = store.updateBot(
      existing.id,
      {
        executorChoiceJson: JSON.stringify(choice),
        ...(shouldCheck
          ? {
              status: 'checking',
              blockerJson: null,
              nextRunAt: null,
            }
          : {}),
      },
      nowMs,
    )!;

    publishChanged(updated.id);

    if (shouldCheck && opts.recheck !== false && updated.threadId) {
      const label =
        choice.kind === 'connection'
          ? `Executor switched to ${nameMap.get(choice.id) ?? choice.id}`
          : 'Executor turned off';
      await triggerVerificationCheck(updated, label);
    }

    return buildBotDetail(updated, nameMap);
  };

  const setStatus = async (
    botId: string,
    status: 'watching' | 'paused' | 'done' | 'archived',
  ): Promise<BotSummaryView> => {
    const existing = store.getBot(botId);
    if (!existing) {
      throw new experimental_PluginRpcRefusal({
        code: 'not_found',
        message: `Bot ${botId} not found.`,
      });
    }
    const nowMs = nowFn();
    const decision = decideLifecycle(
      existing,
      { type: 'set_status', status },
      { activeRunId: null },
      nowMs,
    );
    if (!decision.ok) {
      throw new experimental_PluginRpcRefusal({ code: 'invalid', message: decision.error });
    }
    const applied = await applyLifecycleDecision({
      bot: existing,
      decision,
      activeRunId: null,
      nowMs,
    });
    return buildBotSummary(applied.bot);
  };

  const rotateProvider = async (botId: string, input: RotateProviderInput) => {
    const rotated = await threads.rotateBotThread(botId, input, () => scheduler.wake());
    const executor = await listExecutorConnections(bb);
    const nameMap = getExecutorConnectionNameMap(executor.connections);
    return {
      bot: buildBotDetail(rotated.bot, nameMap),
      previousThreadId: rotated.previousThreadId,
      threadId: rotated.threadId,
      generation: rotated.generation,
    };
  };

  const updateBot = async (
    input: UpdateBotInput & { providerId?: string },
    opts: { recheckOnExecutorChange?: boolean } = {},
  ): Promise<BotDetailView> => {
    const existing = store.getBot(input.botId);
    if (!existing) {
      throw new experimental_PluginRpcRefusal({
        code: 'not_found',
        message: `Bot ${input.botId} not found.`,
      });
    }

    const nowMs = nowFn();
    const nextTimezone = input.timezone?.trim() || existing.timezone;
    const nextCron = input.cron !== undefined ? input.cron?.trim() || null : existing.cron;
    const nextWakeups =
      input.wakeups !== undefined ? input.wakeups : parseWakeupsJson(existing.wakeupsJson);
    const nextStatus = input.status ?? existing.status;

    const review = resolveReviewPolicy({
      cron: nextCron,
      requestedReviewAt: input.reviewAt,
      requestedOnReview: input.onReview,
      currentReviewAt: existing.reviewAt,
      currentOnReview: existing.onReview,
      nowMs,
    });
    const shouldRollReviewOnResume =
      input.status === 'watching' &&
      input.reviewAt === undefined &&
      nextCron !== null &&
      (review.onReview ?? 'pause') === 'pause' &&
      (review.reviewAt === null || review.reviewAt <= nowMs);
    const finalReviewAt = shouldRollReviewOnResume
      ? nowMs + DEFAULT_OPEN_REVIEW_MS
      : review.reviewAt;
    const finalOnReview = shouldRollReviewOnResume ? 'pause' : review.onReview;

    const scheduleChanged =
      input.cron !== undefined ||
      input.timezone !== undefined ||
      input.wakeups !== undefined ||
      input.reviewAt !== undefined ||
      input.onReview !== undefined ||
      input.status !== undefined;

    let nextRunAt = existing.nextRunAt;
    if (scheduleChanged) {
      assertValidSchedule({ cron: nextCron, timezone: nextTimezone, nowMs, reviewAt: finalReviewAt });
      nextRunAt = computeNextWakeAt({
        status: nextStatus,
        cron: nextCron,
        timezone: nextTimezone,
        wakeups: nextWakeups,
        nowMs,
      });
    }

    const nextAgreement = input.agreement !== undefined ? input.agreement : existing.agreement;
    const isProviderRotation = Boolean(
      input.providerId && input.providerId.trim() !== existing.providerId,
    );

    const shouldUpdateThread =
      !isProviderRotation &&
      existing.threadId !== null &&
      (input.name !== undefined || input.model !== undefined || input.reasoningLevel !== undefined);
    if (shouldUpdateThread && existing.threadId) {
      try {
        await bb.sdk.threads.update({
          threadId: existing.threadId,
          ...(input.name !== undefined ? { title: input.name.trim() } : {}),
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(input.reasoningLevel !== undefined ? { reasoningLevel: input.reasoningLevel } : {}),
        });
      } catch (err) {
        bb.log.warn(`threads.update failed for bot ${existing.id}: ${String(err)}`);
      }
    }

    let updated = store.updateBot(
      existing.id,
      {
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        agreement: nextAgreement,
        cron: nextCron,
        timezone: nextTimezone,
        wakeupsJson: JSON.stringify(nextWakeups),
        ...(input.pushEnabled !== undefined ? { pushEnabled: input.pushEnabled } : {}),
        ...(input.status !== undefined
          ? {
              status: nextStatus,
              ...(nextStatus === 'watching'
                ? {
                    unreadRunCount: 0,
                    busyRetryCount: 0,
                    consecutiveFailures: 0,
                    blockerJson: null,
                    attentionSummary: null,
                    attentionAt: null,
                    deferredPushJson: null,
                  }
                : {}),
            }
          : {}),
        reviewAt: finalReviewAt,
        onReview: finalOnReview,
        nextRunAt,
      },
      nowMs,
    )!;

    if (isProviderRotation && input.providerId) {
      const rotated = await threads.rotateBotThread(
        updated.id,
        {
          providerId: input.providerId.trim(),
          ...(input.model ? { model: input.model } : {}),
          ...(input.reasoningLevel ? { reasoningLevel: input.reasoningLevel } : {}),
        },
        () => scheduler.wake(),
      );
      updated = rotated.bot;
    }

    if (input.executorChoice !== undefined) {
      let concreteChoice: ConcreteExecutorChoice;
      if (input.executorChoice.kind === 'default') {
        const resolved = await resolveExecutorForThread(bb, {
          threadId: updated.originThreadId,
          projectId: updated.projectId,
        });
        concreteChoice = resolved.choice;
      } else {
        concreteChoice = input.executorChoice;
      }
      const prevChoice = parseExecutorChoiceJson(existing.executorChoiceJson);
      const executorActuallyChanged =
        JSON.stringify(prevChoice) !== JSON.stringify(concreteChoice);
      if (executorActuallyChanged || opts.recheckOnExecutorChange) {
        return setExecutor(updated.id, concreteChoice, {
          recheck: opts.recheckOnExecutorChange ?? executorActuallyChanged,
        });
      }
    }

    const discovery = await listExecutorConnections(bb);
    const nameMap = getExecutorConnectionNameMap(discovery.connections);
    publishChanged(updated.id);
    if (scheduleChanged) scheduler.wake();
    return buildBotDetail(updated, nameMap);
  };

  const waitForVerification = async (
    botId: string,
    threadId: string,
    signal?: AbortSignal,
  ): Promise<BotRecord | null> => {
    const initial = store.getBot(botId);
    if (!initial || initial.status !== 'checking' || verificationWaitTimeoutMs <= 0) {
      return initial;
    }

    await new Promise<void>(resolve => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = () => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', finish);
        const set = verificationWaiters.get(botId);
        if (set) {
          set.delete(finish);
          if (set.size === 0) verificationWaiters.delete(botId);
        }
        resolve();
      };

      let set = verificationWaiters.get(botId);
      if (!set) {
        set = new Set();
        verificationWaiters.set(botId, set);
      }
      set.add(finish);

      timer = setTimeout(finish, verificationWaitTimeoutMs);
      if (signal) {
        if (signal.aborted) {
          finish();
          return;
        }
        signal.addEventListener('abort', finish, { once: true });
      }

      void bb.sdk.threads
        .wait({
          threadId,
          status: 'idle',
          timeoutMs: verificationWaitTimeoutMs,
          ...(signal ? { signal } : {}),
        })
        .then(
          res => {
            if (res?.matched) {
              setTimeout(finish, 25);
            }
          },
          () => {
            // Ignore timeout/unsupported errors; waiter or timeout settles cleanly.
          },
        );
    });

    return store.getBot(botId);
  };

  const markRead = (botId: string): void => {
    const bot = store.getBot(botId);
    if (!bot) {
      throw new experimental_PluginRpcRefusal({
        code: 'not_found',
        message: `Bot ${botId} not found.`,
      });
    }
    if (store.clearBotAttention(bot.id, nowFn())) {
      publishChanged(bot.id);
    }
  };

  const markUnread = (botId: string, summary?: string): void => {
    const bot = store.getBot(botId);
    if (!bot) {
      throw new experimental_PluginRpcRefusal({
        code: 'not_found',
        message: `Bot ${botId} not found.`,
      });
    }
    const nowMs = nowFn();
    store.updateBot(
      bot.id,
      {
        attentionSummary: formatStatusHeadline(summary ?? bot.statusSummary ?? 'Marked unread', 100),
        attentionAt: nowMs,
      },
      nowMs,
    );
    publishChanged(bot.id);
  };

  const runBotNow = async (botId: string): Promise<TickResult> => {
    const bot = store.getBot(botId);
    if (!bot) {
      throw new experimental_PluginRpcRefusal({
        code: 'not_found',
        message: `Bot ${botId} not found.`,
      });
    }
    if (!bot.threadId) {
      throw new experimental_PluginRpcRefusal({
        code: 'conflict',
        message: `Bot "${bot.name}" has no active thread. Recreate its thread first.`,
      });
    }
    return scheduler.executeBotTick({ botId, trigger: 'manual' });
  };

  const resetBotContext = async (botId: string): Promise<void> => {
    const bot = store.getBot(botId);
    if (!bot || !bot.threadId) {
      throw new experimental_PluginRpcRefusal({
        code: 'not_found',
        message: `Bot ${botId} or its thread was not found.`,
      });
    }
    try {
      await bb.sdk.threads.clearContext({ threadId: bot.threadId });
    } catch (err) {
      throw new experimental_PluginRpcRefusal({
        code: 'conflict',
        message:
          err instanceof Error ? err.message : 'Unable to reset context while thread is busy.',
      });
    }
    publishChanged(bot.id);
  };

  const recreateBotThread = async (botId: string): Promise<BotDetailView> => {
    const bot = store.getBot(botId);
    if (!bot) {
      throw new experimental_PluginRpcRefusal({
        code: 'not_found',
        message: `Bot ${botId} not found.`,
      });
    }
    const oldThreadId = bot.threadId;
    if (oldThreadId) {
      try {
        const existingThread = await bb.sdk.threads.get({ threadId: oldThreadId });
        if (!existingThread.deletedAt) {
          throw new experimental_PluginRpcRefusal({
            code: 'conflict',
            message: `Bot "${bot.name}" already has an active thread.`,
          });
        }
      } catch (err) {
        if (err instanceof experimental_PluginRpcRefusal) throw err;
      }
      const retiredAt = nowFn();
      store.retireBotThread(oldThreadId, retiredAt);
      store.updateBot(bot.id, { threadId: null }, retiredAt);
    }

    let executorChoice: ExecutorThreadChoice = parseExecutorChoiceJson(bot.executorChoiceJson);
    if (executorChoice.kind === 'default') {
      const snapshot = await resolveExecutorForThread(bb, {
        threadId: bot.originThreadId,
        projectId: bot.projectId,
      });
      executorChoice = snapshot.choice;
    }
    await threads.refreshExecutorContext(bot.id, executorChoice);
    const environment = parseEnvironmentJson(bot.environmentJson);
    const nextGen = bot.threadGeneration + 1;
    const execution = await resolveSpawnExecution(bb, {
      projectId: bot.projectId,
      providerId: bot.providerId,
    });

    const spawned = await threads.spawnBotThread({
      botId: bot.id,
      title: bot.name,
      generation: nextGen,
      projectId: bot.projectId,
      environment,
      execution,
      executorChoice,
      agentPrompt: buildBootstrapPrompt(bot),
    });

    const updated = store.updateBot(
      bot.id,
      {
        threadId: spawned.id,
        threadGeneration: nextGen,
        providerId: execution.providerId,
        executorChoiceJson: JSON.stringify(executorChoice),
        status: 'checking',
        blockerJson: null,
        nextRunAt: null,
      },
      nowFn(),
    )!;

    publishChanged(bot.id);
    scheduler.wake();
    return buildBotDetail(updated);
  };

  const deleteBot = async (botId: string, archiveThread = true): Promise<void> => {
    const bot = store.getBot(botId);
    if (!bot) {
      throw new experimental_PluginRpcRefusal({
        code: 'not_found',
        message: `Bot ${botId} not found.`,
      });
    }

    if (bot.threadId && archiveThread) {
      await threads.retireAndArchiveThread(bot.threadId, { stopFirst: true });
    }

    threads.clearBotRuntime(bot.id, bot.threadId);
    store.deleteBot(bot.id);
    publishChanged(bot.id);
  };

  const testNotify = async (botId?: string) => {
    const bot = botId ? store.getBot(botId) : null;
    const outcome = await notifier.testNotify({
      bot: bot
        ? {
            id: bot.id,
            name: bot.name,
            threadId: bot.threadId,
            pushEnabled: bot.pushEnabled,
          }
        : null,
    });
    return {
      policy: outcome.policy,
      delivered: outcome.delivered,
      results: outcome.results,
    };
  };

  const bootstrap = async () => {
    const [executor, notifSettings] = await Promise.all([
      listExecutorConnections(bb),
      deps.getNotificationSettings(),
    ]);
    const nameMap = getExecutorConnectionNameMap(executor.connections);
    const latestStatuses = store.listLatestRunStatuses();
    const admissionsByBotId = store.countAdmissionsByBotId(nowFn() - ADMISSIONS_WINDOW_MS);
    const bots = store
      .listBots({ includeArchived: false })
      .map(bot =>
        buildBotSummary(bot, {
          connectionNames: nameMap,
          latestRunStatuses: latestStatuses,
          admissionsByBotId,
        }),
      );
    return {
      bots,
      needsYouCount: bots.filter(b => b.needsYou).length,
      executorAvailable: executor.available,
      executorConnections: executor.connections,
      notifications: getNotificationStatus(notifSettings),
      defaultTimezone,
    };
  };

  const listBots = (includeArchived: boolean, connectionNames?: ReadonlyMap<string, string>) => {
    const latestStatuses = store.listLatestRunStatuses();
    const admissionsByBotId = store.countAdmissionsByBotId(nowFn() - ADMISSIONS_WINDOW_MS);
    return store
      .listBots({ includeArchived })
      .map(bot =>
        buildBotSummary(bot, {
          connectionNames,
          latestRunStatuses: latestStatuses,
          admissionsByBotId,
        }),
      );
  };

  const listBotsWithMeta = async (includeArchived: boolean) => {
    const executor = await listExecutorConnections(bb);
    const nameMap = getExecutorConnectionNameMap(executor.connections);
    const latestStatuses = store.listLatestRunStatuses();
    const admissionsByBotId = store.countAdmissionsByBotId(nowFn() - ADMISSIONS_WINDOW_MS);
    return store.listBots({ includeArchived }).map(bot => ({
      bot,
      summary: buildBotSummary(bot, {
        connectionNames: nameMap,
        latestRunStatuses: latestStatuses,
        admissionsByBotId,
      }),
    }));
  };

  const getBotDetailBundle = async (botId: string) => {
    const bot = store.getBot(botId);
    if (!bot) {
      throw new experimental_PluginRpcRefusal({
        code: 'not_found',
        message: `Bot ${botId} not found.`,
      });
    }
    const [executor, liveExec] = await Promise.all([
      listExecutorConnections(bb),
      getLiveThreadExecution(bb, bot.threadId),
    ]);
    const nameMap = getExecutorConnectionNameMap(executor.connections);

    let threadStatus: string | null = null;
    if (bot.threadId) {
      try {
        const thread = await bb.sdk.threads.get({ threadId: bot.threadId });
        threadStatus = thread.status;
      } catch {
        threadStatus = null;
      }
    }

    return {
      bot: buildBotDetail(bot, nameMap),
      runs: store.listRuns(bot.id, 50),
      threads: store.listBotThreads(bot.id),
      threadStatus,
      model: liveExec.model,
      reasoningLevel: liveExec.reasoningLevel,
    };
  };

  const getBotCard = async (botId: string) => {
    const bot = store.getBot(botId);
    if (!bot) return { bot: null };
    const executor = await listExecutorConnections(bb);
    const nameMap = getExecutorConnectionNameMap(executor.connections);
    return { bot: await buildBotCard(bot, nameMap) };
  };

  const getBotDraft = (draftId: string) => ({ draft: store.getDraft(draftId) });

  const listLinkedBots = async (originThreadId: string) => {
    const executor = await listExecutorConnections(bb);
    const nameMap = getExecutorConnectionNameMap(executor.connections);
    const latestStatuses = store.listLatestRunStatuses();
    const admissionsByBotId = store.countAdmissionsByBotId(nowFn() - ADMISSIONS_WINDOW_MS);
    const bots = store
      .listLinkedBots(originThreadId, { includeArchived: false })
      .map(bot =>
        buildBotSummary(bot, {
          connectionNames: nameMap,
          latestRunStatuses: latestStatuses,
          admissionsByBotId,
        }),
      );
    return {
      bots,
      needsYouCount: bots.filter(b => b.needsYou).length,
    };
  };

  const getActiveBotByThreadId = (threadId: string): BotRecord | null => {
    const bot = store.getBotByThreadId(threadId);
    if (!bot || bot.status === 'archived') return null;
    return bot;
  };

  const reportOutcome = async (
    bot: BotRecord,
    params: ReportOutcomeParams,
  ): Promise<{ ok: true; payload: Record<string, unknown> } | { ok: false; error: string }> => {
    const nowMs = nowFn();
    const activeRunId = bot.threadId ? threads.getActiveRunId(bot.threadId) : null;

    if (params.outcome === 'done' || params.outcome === 'alert') {
      const checkedLink = sanitiseHttpLink(params.link);
      if (!checkedLink.ok) return { ok: false, error: checkedLink.error };

      if (params.outcome === 'done') {
        const decision = decideLifecycle(
          bot,
          {
            type: 'report_done',
            summary: params.summary,
            ...(params.headline !== undefined ? { headline: params.headline } : {}),
            ...(params.title !== undefined ? { title: params.title } : {}),
          },
          { activeRunId },
          nowMs,
        );
        if (!decision.ok) return { ok: false, error: decision.error };

        const doneTitle = params.title ?? 'Completed';
        const pushEvent = {
          botId: bot.id,
          botName: bot.name,
          threadId: bot.threadId,
          title: `${bot.name}: ${doneTitle}`,
          body: formatStatusHeadline(params.summary, 180),
          urgent: Boolean(params.urgent),
          dedupeKey: params.dedupeKey ?? `done:${bot.id}`,
        };
        const outcome = await notifier.notify(bot.pushEnabled, pushEvent);
        await applyLifecycleDecision({
          bot,
          decision,
          activeRunId,
          nowMs,
          extraPatch: { deferredPushJson: toDeferredPushJson(outcome, pushEvent) },
        });

        return {
          ok: true,
          payload: {
            ok: true,
            outcome: 'done',
            status: 'done',
            delivered: outcome.delivered,
            ...(outcome.deferredUntil ? { deferredUntil: outcome.deferredUntil } : {}),
            ...(outcome.suppressedReason ? { suppressedReason: outcome.suppressedReason } : {}),
          },
        };
      }

      const decision = decideLifecycle(
        bot,
        {
          type: 'report_alert',
          summary: params.summary,
          ...(params.headline !== undefined ? { headline: params.headline } : {}),
          ...(params.title !== undefined ? { title: params.title } : {}),
        },
        { activeRunId },
        nowMs,
      );
      if (!decision.ok) return { ok: false, error: decision.error };

      const hasDraft = Boolean(params.draft && params.draft.trim().length > 0);
      const headline = decision.headline ?? formatStatusHeadline(params.summary, 100);
      const pushTitle = `${bot.name}: ${params.title ?? (hasDraft ? 'Draft ready' : headline)}`;

      const savedDraft = hasDraft
        ? store.createDraft({
            botId: bot.id,
            title: params.title ?? 'Draft',
            body: params.draft!.trim(),
            link: checkedLink.link,
            createdAt: nowMs,
          })
        : null;

      const pushEvent = {
        botId: bot.id,
        botName: bot.name,
        threadId: bot.threadId,
        title: pushTitle,
        body: formatStatusHeadline(params.summary, 180),
        urgent: Boolean(params.urgent),
        dedupeKey: params.dedupeKey,
      };
      const outcome = await notifier.notify(bot.pushEnabled, pushEvent);
      await applyLifecycleDecision({
        bot,
        decision,
        activeRunId,
        nowMs,
        extraPatch: { deferredPushJson: toDeferredPushJson(outcome, pushEvent) },
      });

      return {
        ok: true,
        payload: {
          ok: true,
          outcome: 'alert',
          attentionSummary: headline,
          ...(savedDraft
            ? {
                draftId: savedDraft.id,
                directive: `::bot-draft{id="${savedDraft.id}"}`,
                instruction:
                  'Emit the directive verbatim on its own line in your reply so the user sees an inline copyable draft card; do not paste the draft body a second time.',
              }
            : {}),
          delivered: outcome.delivered,
          ...(outcome.deferredUntil ? { deferredUntil: outcome.deferredUntil } : {}),
          ...(outcome.suppressedReason ? { suppressedReason: outcome.suppressedReason } : {}),
        },
      };
    }

    if (params.outcome === 'ready') {
      const decision = decideLifecycle(
        bot,
        {
          type: 'report_ready',
          summary: params.summary,
          ...(params.headline !== undefined ? { headline: params.headline } : {}),
          ...(params.sources !== undefined ? { sources: params.sources } : {}),
        },
        { activeRunId },
        nowMs,
      );
      if (!decision.ok) return { ok: false, error: decision.error };
      const applied = await applyLifecycleDecision({ bot, decision, activeRunId, nowMs });
      return {
        ok: true,
        payload: {
          ok: true,
          outcome: 'ready',
          status: applied.bot.status,
          sources: params.sources ?? [],
          lastCheckedAt: applied.bot.lastCheckedAt,
          nextRunAt: applied.bot.nextRunAt,
        },
      };
    }

    if (params.outcome === 'blocked') {
      const decision = decideLifecycle(
        bot,
        {
          type: 'report_blocked',
          summary: params.summary,
          ...(params.headline !== undefined ? { headline: params.headline } : {}),
          ...(params.blocker !== undefined ? { blocker: params.blocker } : {}),
        },
        { activeRunId },
        nowMs,
      );
      if (!decision.ok) return { ok: false, error: decision.error };
      const blocker = decision.resolvedBlocker!;
      const alertTitle = params.title ?? 'Blocked: needs your attention';
      const outcome = await notifier.notify(bot.pushEnabled, {
        botId: bot.id,
        botName: bot.name,
        threadId: bot.threadId,
        title: `${bot.name}: ${alertTitle}`,
        body: blocker.summary.slice(0, 180),
        urgent: true,
        dedupeKey: params.dedupeKey ?? `blocked:${blocker.code}`,
      });
      await applyLifecycleDecision({ bot, decision, activeRunId, nowMs });
      return {
        ok: true,
        payload: {
          ok: true,
          outcome: 'blocked',
          status: 'blocked',
          blocker,
          delivered: outcome.delivered,
          ...(outcome.suppressedReason ? { suppressedReason: outcome.suppressedReason } : {}),
        },
      };
    }

    // outcome === 'quiet'
    const decision = decideLifecycle(
      bot,
      { type: 'report_quiet', summary: params.summary },
      { activeRunId },
      nowMs,
    );
    if (!decision.ok) return { ok: false, error: decision.error };
    await applyLifecycleDecision({ bot, decision, activeRunId, nowMs });
    return {
      ok: true,
      payload: {
        ok: true,
        outcome: 'quiet',
        status: 'nothing_to_do',
        summary: params.summary,
      },
    };
  };

  const rememberState = (
    bot: BotRecord,
    params: RememberStateParams,
  ): { ok: true; payload: Record<string, unknown> } | { ok: false; error: string } => {
    const nowMs = nowFn();
    let wakeups = parseWakeupsJson(bot.wakeupsJson);
    let wakeupsChanged = false;

    if (params.clearWakeups === true) {
      wakeups = [];
      wakeupsChanged = true;
    } else if (Array.isArray(params.clearWakeups) && params.clearWakeups.length > 0) {
      const drop = new Set(params.clearWakeups);
      wakeups = wakeups.filter(w => !drop.has(w.id));
      wakeupsChanged = true;
    }

    if (params.wakeAt !== undefined) {
      const at = parseTimestampInput(params.wakeAt);
      if (at === null) {
        return {
          ok: false,
          error: `Invalid wakeAt "${String(params.wakeAt)}". Use an ISO-8601 timestamp or epoch milliseconds.`,
        };
      }
      wakeups.push({
        id: `wkp_${randomUUID().slice(0, 8)}`,
        at,
        label: (params.wakeLabel ?? 'Follow-up').trim().slice(0, 120),
      });
      wakeups.sort((a, b) => a.at - b.at);
      if (wakeups.length > MAX_WAKEUPS_PER_BOT) {
        wakeups = wakeups.slice(0, MAX_WAKEUPS_PER_BOT);
      }
      wakeupsChanged = true;
    }

    const nextRunAt = wakeupsChanged
      ? computeNextWakeAt({
          status: bot.status,
          cron: bot.cron,
          timezone: bot.timezone,
          wakeups,
          nowMs,
        })
      : undefined;

    const merged = store.mergeBotState(bot.id, {
      ...(params.state !== undefined ? { patch: params.state } : {}),
      ...(params.statusSummary !== undefined
        ? {
            statusSummary:
              params.statusSummary === null
                ? null
                : formatStatusHeadline(params.statusSummary, 120) || null,
          }
        : {}),
      ...(wakeupsChanged ? { wakeupsJson: JSON.stringify(wakeups) } : {}),
      ...(nextRunAt !== undefined ? { nextRunAt } : {}),
      nowMs,
    });

    if (!merged.ok) {
      return { ok: false, error: merged.error };
    }

    publishChanged(bot.id);
    if (wakeupsChanged) scheduler.wake();

    return {
      ok: true,
      payload: {
        ok: true,
        status: merged.bot.status,
        statusSummary: merged.bot.statusSummary,
        state: merged.state,
        wakeups: parseWakeupsJson(merged.bot.wakeupsJson),
        nextRunAt: merged.bot.nextRunAt,
      },
    };
  };

  const configureFromChat = async (
    bot: BotRecord,
    threadId: string,
    params: ConfigureFromChatParams,
  ): Promise<{ ok: true; payload: Record<string, unknown> } | { ok: false; error: string }> => {
    if (threads.getActiveRunId(threadId) !== null) {
      return {
        ok: false,
        error:
          'bot_configure is restricted to human-initiated turns and cannot be called during unattended scheduled ticks. Use bot_remember for memory or deadline wakeups.',
      };
    }

    const nowMs = nowFn();
    const nextName = params.name !== undefined ? params.name : bot.name;
    const nextAgreement = params.agreement !== undefined ? params.agreement : bot.agreement;
    const nextTimezone = params.timezone !== undefined ? params.timezone : bot.timezone;
    const nextCron = params.scheduleCron !== undefined ? params.scheduleCron || null : bot.cron;
    const nextStatusSummary =
      params.statusSummary !== undefined
        ? params.statusSummary === null
          ? null
          : params.statusSummary || null
        : bot.statusSummary;

    let nextWakeups = parseWakeupsJson(bot.wakeupsJson);
    if (params.wakeups !== undefined) {
      const parsedWakeups = normaliseWakeupsInput(params.wakeups);
      if (!parsedWakeups.ok) return { ok: false, error: parsedWakeups.error };
      nextWakeups = parsedWakeups.wakeups;
    }

    let requestedReviewAt: number | null | undefined;
    if (params.reviewAt !== undefined) {
      if (params.reviewAt === null) {
        requestedReviewAt = null;
      } else {
        const parsedReviewAt = parseTimestampInput(params.reviewAt);
        if (parsedReviewAt === null) {
          return {
            ok: false,
            error: `Invalid reviewAt "${String(params.reviewAt)}". Use ISO-8601 or epoch milliseconds.`,
          };
        }
        requestedReviewAt = parsedReviewAt;
      }
    }

    const review = resolveReviewPolicy({
      cron: nextCron,
      requestedReviewAt,
      requestedOnReview: params.onReview,
      currentReviewAt: bot.reviewAt,
      currentOnReview: bot.onReview,
      nowMs,
    });

    const scheduleChanged =
      params.scheduleCron !== undefined ||
      params.timezone !== undefined ||
      params.wakeups !== undefined ||
      params.reviewAt !== undefined ||
      params.onReview !== undefined;

    let nextRunAt = bot.nextRunAt;
    if (scheduleChanged) {
      const checked = validateSchedule({
        cron: nextCron,
        timezone: nextTimezone,
        nowMs,
        reviewAt: review.reviewAt,
      });
      if (!checked.ok) return { ok: false, error: checked.error };
      nextRunAt = computeNextWakeAt({
        status: bot.status,
        cron: nextCron,
        timezone: nextTimezone,
        wakeups: nextWakeups,
        nowMs,
      });
    }

    if (params.name !== undefined && bot.threadId) {
      try {
        await bb.sdk.threads.update({ threadId: bot.threadId, title: nextName });
      } catch (err) {
        bb.log.warn(`threads.update failed during bot_configure for ${bot.id}: ${String(err)}`);
      }
    }

    const updated = store.updateBot(
      bot.id,
      {
        ...(params.name !== undefined ? { name: nextName } : {}),
        ...(params.agreement !== undefined ? { agreement: nextAgreement } : {}),
        ...(params.statusSummary !== undefined ? { statusSummary: nextStatusSummary } : {}),
        ...(scheduleChanged
          ? {
              cron: nextCron,
              timezone: nextTimezone,
              wakeupsJson: JSON.stringify(nextWakeups),
              reviewAt: review.reviewAt,
              onReview: review.onReview,
              nextRunAt,
            }
          : {}),
      },
      nowMs,
    )!;

    publishChanged(updated.id);
    if (scheduleChanged) scheduler.wake();

    return {
      ok: true,
      payload: {
        ok: true,
        botId: updated.id,
        name: updated.name,
        scheduleCron: updated.cron,
        scheduleLabel: formatScheduleLabel(updated.cron, {
          timezone: updated.timezone,
          localTimezone: defaultTimezone,
          wakeups: nextWakeups,
          nowMs,
        }),
        timezone: updated.timezone,
        wakeups: nextWakeups,
        statusSummary: updated.statusSummary,
        nextRunAt: updated.nextRunAt,
      },
    };
  };

  const handleThreadIdle = async (args: {
    bot: BotRecord;
    activeRunId: string | null;
    nowMs: number;
  }): Promise<void> => {
    const existingRun = args.activeRunId ? store.getRun(args.activeRunId) : null;
    const decision = decideLifecycle(
      args.bot,
      { type: 'thread_idle', existingRunTrigger: existingRun?.trigger ?? null },
      { activeRunId: args.activeRunId },
      args.nowMs,
    );
    if (!decision.ok) return;

    await applyLifecycleDecision({
      bot: args.bot,
      decision,
      activeRunId: args.activeRunId,
      nowMs: args.nowMs,
    });

    if (decision.resolvedBlocker?.code === 'unverified_setup') {
      await notifier.safeNotify(args.bot.pushEnabled, {
        botId: args.bot.id,
        botName: args.bot.name,
        threadId: args.bot.threadId,
        title: `${args.bot.name}: setup unverified`,
        body: decision.resolvedBlocker.summary.slice(0, 180),
        urgent: true,
        dedupeKey: `unverified-setup:${args.bot.id}`,
      });
    }
  };

  const handleThreadFailed = async (args: {
    bot: BotRecord;
    activeRunId: string | null;
    message: string;
    nowMs: number;
  }): Promise<void> => {
    const decision = decideLifecycle(
      args.bot,
      { type: 'thread_failed', message: args.message },
      { activeRunId: args.activeRunId },
      args.nowMs,
    );
    if (!decision.ok) return;

    await applyLifecycleDecision({
      bot: args.bot,
      decision,
      activeRunId: args.activeRunId,
      nowMs: args.nowMs,
    });
    await notifier.safeNotify(args.bot.pushEnabled, {
      botId: args.bot.id,
      botName: args.bot.name,
      threadId: args.bot.threadId,
      title: decision.trippedFailureBreaker
        ? `${args.bot.name}: paused after 3 failures`
        : `${args.bot.name}: run failed`,
      body: (decision.resolvedBlocker?.summary ?? args.message).slice(0, 180),
      urgent: true,
      dedupeKey: decision.trippedFailureBreaker
        ? `consecutive-failures:${args.bot.id}`
        : `thread-failed:${args.message.slice(0, 60)}`,
    });
  };

  const handleRunnerFailed = async (args: RunnerFailureArgs): Promise<string | null> => {
    const decision = decideLifecycle(
      args.bot,
      {
        type: 'runner_failed',
        message: args.message,
        trigger: args.trigger,
        startedAt: args.startedAt,
      },
      { activeRunId: args.activeRunId },
      args.nowMs,
    );
    if (!decision.ok) return args.activeRunId;

    const applied = await applyLifecycleDecision({
      bot: args.bot,
      decision,
      activeRunId: args.activeRunId,
      nowMs: args.nowMs,
    });
    await notifier.safeNotify(args.bot.pushEnabled, {
      botId: args.bot.id,
      botName: args.bot.name,
      threadId: args.bot.threadId,
      title: decision.trippedFailureBreaker
        ? `${args.bot.name}: paused after 3 failures`
        : `${args.bot.name}: check failed`,
      body: (decision.resolvedBlocker?.summary ?? args.message).slice(0, 180),
      urgent: true,
      dedupeKey: decision.trippedFailureBreaker
        ? `consecutive-failures:${args.bot.id}`
        : `${args.dedupePrefix}:${args.message.slice(0, 60)}`,
    });
    return applied.runId;
  };

  const handleReviewDue = async (args: { bot: BotRecord; nowMs: number }): Promise<void> => {
    const decision = decideLifecycle(
      args.bot,
      { type: 'review_due' },
      { activeRunId: null },
      args.nowMs,
    );
    if (!decision.ok) return;

    const isDone = decision.reviewAction === 'done';
    const pushEvent = {
      botId: args.bot.id,
      botName: args.bot.name,
      threadId: args.bot.threadId,
      title: isDone ? `${args.bot.name}: completed` : `Still want ${args.bot.name}?`,
      body: isDone
        ? 'Reached its scheduled end date. Open the bot to reopen if needed.'
        : 'Paused for its check-in. Open the bot to resume or archive.',
      urgent: false,
      dedupeKey: `review-due:${args.bot.id}:${args.bot.reviewAt ?? args.nowMs}`,
    };
    const outcome = await notifier.safeNotify(args.bot.pushEnabled, pushEvent);
    await applyLifecycleDecision({
      bot: args.bot,
      decision,
      activeRunId: null,
      nowMs: args.nowMs,
      ...(outcome ? { extraPatch: { deferredPushJson: toDeferredPushJson(outcome, pushEvent) } } : {}),
    });
  };

  const handleThreadArchived = (args: { bot: BotRecord; nowMs: number }): void => {
    store.updateBot(args.bot.id, { status: 'paused', nextRunAt: null }, args.nowMs);
    publishChanged(args.bot.id);
  };

  const handleThreadDeleted = (args: { bot: BotRecord; nowMs: number }): void => {
    store.updateBot(args.bot.id, { status: 'archived', threadId: null, nextRunAt: null }, args.nowMs);
    publishChanged(args.bot.id);
  };

  const handleInteractionPending = async (args: {
    bot: BotRecord;
    threadId: string;
  }): Promise<void> => {
    await notifier.safeNotify(args.bot.pushEnabled, {
      botId: args.bot.id,
      botName: args.bot.name,
      threadId: args.bot.threadId,
      title: `${args.bot.name}: needs your input`,
      body: 'Open the bot thread in BB to respond.',
      urgent: true,
      dedupeKey: `interaction:${args.threadId}`,
    });
    publishChanged(args.bot.id);
  };

  const handleHumanRead = (args: { bot: BotRecord; nowMs: number }): void => {
    if (store.clearBotAttention(args.bot.id, args.nowMs)) {
      publishChanged(args.bot.id);
    }
  };

  const getExecutorConnections = () => listExecutorConnections(bb);

  const getBotRecord = (botId: string) => store.getBot(botId);

  return {
    bootstrap,
    listBots,
    listBotsWithMeta,
    getBotRecord,
    getBotDetailBundle,
    getBotCard,
    getBotDraft,
    listLinkedBots,
    getExecutorConnections,
    getActiveBotByThreadId,
    createBot,
    waitForVerification,
    updateBot,
    setExecutor,
    rotateProvider,
    setStatus,
    markRead,
    markUnread,
    runBotNow,
    resetBotContext,
    recreateBotThread,
    deleteBot,
    testNotify,
    reportOutcome,
    rememberState,
    configureFromChat,
    handleThreadIdle,
    handleThreadFailed,
    handleRunnerFailed,
    handleReviewDue,
    handleThreadArchived,
    handleThreadDeleted,
    handleInteractionPending,
    handleHumanRead,
  };
}

export type BotService = ReturnType<typeof createBotService>;
