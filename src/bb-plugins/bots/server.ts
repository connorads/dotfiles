import { randomUUID } from 'node:crypto';
import {
  experimental_PluginRpcRefusal,
  PluginCliError,
  type BbPluginApi,
} from '@get-bb/plugin-sdk';
import { z } from 'zod';
import {
  rpcContract,
  type BotCardView,
  type BotDetailView,
  type BotDraftView,
  type BotRunView,
  type BotSummaryView,
  type BotThreadView,
  type ConcreteExecutorChoice,
  type CreateBotInput,
  type ExecutorConnectionView,
  type UpdateBotInput,
} from './contracts.ts';
import { registerBotsCli, type BotsCliUpdateInput } from './src/cli.ts';
import {
  BOTS_CHANGED_CHANNEL,
  BOTS_SKILL_NAME,
  BOT_TOOL_NAMES,
  CONFIRM_EXECUTOR_RENDERER_ID,
  ORDINARY_THREAD_TOOL_NAMES,
  PROVISIONAL_BOT_NAME,
} from './src/constants.ts';
import {
  computeNextWakeAt,
  formatScheduleLabel,
  formatStatusHeadline,
  getSystemTimezone,
  isValidHHMM,
  isValidTimezone,
  parseBlockerJson,
  parseWakeupsJson,
  shouldAutoPauseRunaway,
  validateCron,
} from './src/engine.ts';
import {
  getLiveThreadExecution,
  resolveOriginProjectId,
  resolvePersonalProjectId,
  resolveSpawnExecution,
} from './src/execution.ts';
import {
  buildExecutorPluginSubmission,
  copyClaudeConnectorsOverride,
  formatExecutorBindingForInstructions,
  getExecutorBindingSummary,
  listExecutorConnections,
  parseExecutorChoiceJson,
  resolveExecutorForThread,
  setThreadExecutorChoice,
} from './src/executor.ts';
import { BOTS_MIGRATIONS } from './src/migrations.ts';
import {
  createNotificationDispatcher,
  getNotificationStatus,
} from './src/notifier.ts';
import { createBotRotator } from './src/rotation.ts';
import {
  buildBootstrapPrompt,
  buildBotInstructions,
  buildVerificationPrompt,
  createBotRunner,
} from './src/runner.ts';
import { createBotStore } from './src/store.ts';
import type {
  BotBlocker,
  BotDeferredPush,
  BotDraftRecord,
  BotRecord,
  BotRunRecord,
  BotThreadRecord,
  BotWakeup,
  ExecutorThreadChoice,
  NotificationSettings,
  Sql,
} from './src/types.ts';

type CreateThreadEnvironmentArgs = Parameters<BbPluginApi['sdk']['threads']['spawn']>[0]['environment'];

const SCHEDULER_POLL_MS = 15_000;
const PING_PONG_WINDOW_MS = 10 * 60_000;
const PING_PONG_LIMIT = 3;
const MAX_WAKEUPS_PER_BOT = 20;
const DEFAULT_VERIFICATION_WAIT_MS = 25_000;
const EXECUTOR_CONFIRM_TIMEOUT_MS = 5 * 60_000;

const sendNotificationOutputSchema = z.object({
  ok: z.literal(true),
  channels: z.array(z.enum(['web', 'desktop', 'mobile'])),
});

const wakeupInputSchema = z.object({
  id: z.string().min(1).max(64).optional(),
  at: z.union([z.number().finite(), z.string().trim().min(1)]),
  label: z.string().trim().max(120).optional(),
});

export interface BotsPluginTestOptions {
  now?: () => number;
  pollIntervalMs?: number;
  openSql?: () => Sql;
  verificationWaitTimeoutMs?: number;
}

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

function parseEnvironmentJson(raw: string): CreateThreadEnvironmentArgs {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && 'type' in parsed) {
      const obj = parsed as { type?: unknown; environmentId?: unknown };
      if (obj.type === 'reuse' && typeof obj.environmentId === 'string' && obj.environmentId) {
        return { type: 'reuse', environmentId: obj.environmentId };
      }
    }
  } catch {
    // Fall back to project-default.
  }
  return { type: 'project-default' };
}

function parseTimestampInput(value: number | string): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^\d+$/u.test(trimmed)) {
    const asNum = Number(trimmed);
    return Number.isFinite(asNum) ? asNum : null;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function normaliseWakeupsInput(
  items: ReadonlyArray<z.infer<typeof wakeupInputSchema>>,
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

function sanitiseHttpLink(raw: string | undefined): { ok: true; link: string | null } | { ok: false; error: string } {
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

function extractMetaGeneration(meta: Record<string, unknown>): number | null {
  if (typeof meta['generation'] === 'number' && Number.isInteger(meta['generation'])) {
    return meta['generation'];
  }
  if (typeof meta['gen'] === 'number' && Number.isInteger(meta['gen'])) {
    return meta['gen'];
  }
  return null;
}

function isInteractionApproved(value: unknown): boolean {
  if (value === true) return true;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (obj['approved'] === true) return true;
    if (obj['action'] === 'approve' || obj['action'] === 'allow') return true;
  }
  return false;
}

function mapRunView(run: BotRunRecord): BotRunView {
  return {
    id: run.id,
    botId: run.botId,
    trigger: run.trigger,
    kind: run.kind,
    status: run.status,
    summary: run.summary,
    error: run.error,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
  };
}

function mapThreadView(thread: BotThreadRecord): BotThreadView {
  return {
    threadId: thread.threadId,
    botId: thread.botId,
    generation: thread.generation,
    providerId: thread.providerId,
    createdAt: thread.createdAt,
    retiredAt: thread.retiredAt,
  };
}

function mapDraftView(draft: BotDraftRecord): BotDraftView {
  return {
    id: draft.id,
    botId: draft.botId,
    title: draft.title,
    body: draft.body,
    link: draft.link,
    createdAt: draft.createdAt,
  };
}

export function createBotsPlugin(options: BotsPluginTestOptions = {}) {
  return function plugin(bb: BbPluginApi) {
    const nowFn = options.now ?? Date.now;
    const pollIntervalMs = options.pollIntervalMs ?? SCHEDULER_POLL_MS;
    const verificationWaitTimeoutMs =
      options.verificationWaitTimeoutMs ?? DEFAULT_VERIFICATION_WAIT_MS;
    const defaultTimezone = getSystemTimezone();

    const settingsHandle = bb.settings.define({
      bbPushEnabled: {
        type: 'boolean',
        label: 'Notify via BB push',
        description: 'Deliver bot alerts through BB push-notifications.',
        default: true,
      },
      quietHoursStart: {
        type: 'string',
        label: 'Quiet hours start',
        description: 'Local start time in HH:MM (e.g. 22:00). Non-urgent pushes defer until quiet hours end.',
        default: '',
      },
      quietHoursEnd: {
        type: 'string',
        label: 'Quiet hours end',
        description: 'Local end time in HH:MM (e.g. 07:30).',
        default: '',
      },
      quietHoursTimezone: {
        type: 'string',
        label: 'Quiet hours timezone',
        description: 'IANA timezone (defaults to server timezone when blank).',
        default: '',
      },
    });

    const sql: Sql = options.openSql
      ? options.openSql()
      : (() => {
          const db = bb.storage.database();
          bb.storage.migrate(db, BOTS_MIGRATIONS);
          return {
            exec: statement => db.exec(statement),
            prepare: statement => db.prepare<unknown[]>(statement),
          };
        })();
    const store = createBotStore(sql);

    const activeRunByThreadId = new Map<string, string>();
    const runningBotIds = new Set<string>();
    const liveActiveBotIds = new Set<string>();
    const pendingInteractionBotIds = new Set<string>();
    const spawningBotGenerations = new Map<string, number>();
    const retiringThreadIds = new Set<string>();
    const executorInstructionContextByBotId = new Map<string, string>();
    const verificationWaiters = new Map<string, Set<() => void>>();
    const botToBotHistory = new Map<string, number[]>();
    let wakeWaiter: (() => void) | null = null;

    const wakeScheduler = () => {
      const fn = wakeWaiter;
      wakeWaiter = null;
      fn?.();
    };

    const notifyVerificationSettled = (botId: string) => {
      const waiters = verificationWaiters.get(botId);
      if (!waiters) return;
      verificationWaiters.delete(botId);
      for (const resolve of waiters) {
        resolve();
      }
    };

    const publishChanged = (botId?: string) => {
      bb.realtime.publish(BOTS_CHANGED_CHANNEL, botId ? { botId } : {});
    };

    const buildBotPanelPath = (botId: string): string => `/plugins/bots/bots/${botId}`;
    const buildBotCardDirective = (botId: string): string => `::bot-card{id="${botId}"}`;
    const buildBotDraftDirective = (draftId: string): string => `::bot-draft{id="${draftId}"}`;

    const getNotificationSettings = async (): Promise<NotificationSettings> => {
      const s = await settingsHandle.get();
      return {
        bbPushEnabled: s.bbPushEnabled,
        quietHoursStart: s.quietHoursStart,
        quietHoursEnd: s.quietHoursEnd,
        quietHoursTimezone: s.quietHoursTimezone,
      };
    };

    const sendBbPush = async (args: {
      title: string;
      body: string;
      threadId?: string;
    }): Promise<string[]> => {
      try {
        const res = await bb.sdk.plugins.callRpc({
          pluginId: 'push-notifications',
          method: 'notifications.send',
          input: {
            title: args.title.slice(0, 80),
            ...(args.body ? { body: args.body.slice(0, 180) } : {}),
            ...(args.threadId ? { threadId: args.threadId } : {}),
          },
          outputSchema: sendNotificationOutputSchema,
        });
        return res.channels;
      } catch (err) {
        bb.log.warn(`push-notifications.send failed: ${String(err)}`);
        return [];
      }
    };

    const notifier = createNotificationDispatcher({
      getSettings: getNotificationSettings,
      sendBbPush,
      now: nowFn,
      defaultTimezone,
      logWarn: msg => bb.log.warn(msg),
    });

    const runner = createBotRunner({
      bb,
      store,
      notifier,
      activeRunByThreadId,
      runningBotIds,
      publishChanged,
      now: nowFn,
    });

    const rotator = createBotRotator({
      bb,
      store,
      activeRunByThreadId,
      runningBotIds,
      liveActiveBotIds,
      spawningBotGenerations,
      retiringThreadIds,
      publishChanged,
      wakeScheduler,
      now: nowFn,
    });

    const maybeAutoPauseRunaway = (bot: BotRecord, nowMs: number, hadFailure = false): void => {
      if (bot.status !== 'watching') return;
      const hasUnresolvedAttention = hadFailure || bot.attentionAt !== null;
      if (!hasUnresolvedAttention) return;
      const nextUnread = bot.unreadRunCount + 1;
      if (shouldAutoPauseRunaway(nextUnread, true)) {
        store.updateBot(
          bot.id,
          {
            status: 'paused',
            nextRunAt: null,
            unreadRunCount: nextUnread,
            statusSummary: 'Paused while away (unread alerts waiting)',
          },
          nowMs,
        );
      } else {
        store.updateBot(bot.id, { unreadRunCount: nextUnread }, nowMs);
      }
    };

    const getExecutorConnectionNameMap = (
      connections: readonly ExecutorConnectionView[],
    ): Map<string, string> => new Map(connections.map(conn => [conn.id, conn.name]));

    const buildBotSummary = (
      bot: BotRecord,
      connectionNames?: ReadonlyMap<string, string>,
    ): BotSummaryView => {
      const latestRun = store.getLatestRun(bot.id);
      const executorChoice = parseExecutorChoiceJson(bot.executorChoiceJson);
      const executorConnectionName =
        executorChoice.kind === 'connection'
          ? (connectionNames?.get(executorChoice.id) ?? executorChoice.id)
          : null;
      const wakeups = parseWakeupsJson(bot.wakeupsJson);
      const blocker = parseBlockerJson(bot.blockerJson);
      const hasPendingInteraction = pendingInteractionBotIds.has(bot.id);
      const isRunning = runningBotIds.has(bot.id) || liveActiveBotIds.has(bot.id);
      const lastRunStatus = latestRun?.status ?? null;
      const needsYou =
        bot.status !== 'archived' &&
        (bot.status === 'blocked' || bot.attentionAt !== null || hasPendingInteraction);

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
          nowMs: nowFn(),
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
        hasPendingInteraction,
        isRunning,
        needsYou,
        lastCheckedAt: bot.lastCheckedAt,
        lastAttemptAt: bot.lastAttemptAt,
        lastRunStatus,
        nextRunAt: bot.nextRunAt,
        updatedAt: bot.updatedAt,
      };
    };

    const buildBotDetail = (
      bot: BotRecord,
      connectionNames?: ReadonlyMap<string, string>,
    ): BotDetailView => ({
      ...buildBotSummary(bot, connectionNames),
      projectId: bot.projectId,
      originThreadId: bot.originThreadId,
      originProjectId: bot.originProjectId,
      providerId: bot.providerId,
      agreement: bot.agreement,
      state: parseJsonObject(bot.stateJson),
      activeHoursStart: bot.activeHoursStart,
      activeHoursEnd: bot.activeHoursEnd,
      snoozedUntil: bot.snoozedUntil,
      createdAt: bot.createdAt,
    });

    const buildBotCard = async (
      bot: BotRecord,
      connectionNames?: ReadonlyMap<string, string>,
    ): Promise<BotCardView> => {
      const summary = buildBotSummary(bot, connectionNames);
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
        panelPath: buildBotPanelPath(bot.id),
        readOnlyNote,
      };
    };

    const validateScheduleFields = (args: {
      cron: string | null;
      timezone: string;
      activeHoursStart: string | null;
      activeHoursEnd: string | null;
      nowMs: number;
    }): { nextRunAt: number | null } => {
      if (!isValidTimezone(args.timezone)) {
        throw new experimental_PluginRpcRefusal({
          code: 'invalid',
          message: `Invalid timezone "${args.timezone}". Use an IANA timezone such as Europe/London.`,
        });
      }
      if (Boolean(args.activeHoursStart) !== Boolean(args.activeHoursEnd)) {
        throw new experimental_PluginRpcRefusal({
          code: 'invalid',
          message: 'Set both active hours start and end, or leave both blank.',
        });
      }
      if (args.activeHoursStart && !isValidHHMM(args.activeHoursStart)) {
        throw new experimental_PluginRpcRefusal({
          code: 'invalid',
          message: `Invalid active hours start "${args.activeHoursStart}". Use HH:MM.`,
        });
      }
      if (args.activeHoursEnd && !isValidHHMM(args.activeHoursEnd)) {
        throw new experimental_PluginRpcRefusal({
          code: 'invalid',
          message: `Invalid active hours end "${args.activeHoursEnd}". Use HH:MM.`,
        });
      }
      if (!args.cron) {
        return { nextRunAt: null };
      }
      const checked = validateCron(args.cron, args.timezone, args.nowMs);
      if (!checked.ok) {
        throw new experimental_PluginRpcRefusal({
          code: 'invalid',
          message: checked.error,
        });
      }
      return { nextRunAt: checked.nextRunAt };
    };

    const refreshExecutorInstructionContext = async (
      botId: string,
      choice: ExecutorThreadChoice,
    ): Promise<string | null> => {
      const binding = await getExecutorBindingSummary(bb, choice);
      const formatted = formatExecutorBindingForInstructions(choice, binding);
      if (formatted) {
        executorInstructionContextByBotId.set(botId, formatted);
      } else {
        executorInstructionContextByBotId.delete(botId);
      }
      return binding?.connectionName ?? null;
    };

    const hydrateExecutorInstructionContexts = async (): Promise<void> => {
      const discovery = await listExecutorConnections(bb);
      const byId = new Map(discovery.connections.map(conn => [conn.id, conn]));
      for (const bot of store.listBots({ includeArchived: false })) {
        const choice = parseExecutorChoiceJson(bot.executorChoiceJson);
        const conn = choice.kind === 'connection' ? byId.get(choice.id) : undefined;
        const binding = conn
          ? {
              connectionId: conn.id,
              connectionName: conn.name,
              healthState: conn.health.state,
              webUrl: conn.webUrl,
              apps: conn.health.apps,
            }
          : null;
        const formatted = formatExecutorBindingForInstructions(choice, binding);
        if (formatted) {
          executorInstructionContextByBotId.set(bot.id, formatted);
        }
      }
    };

    const createAndSpawnBot = async (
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
      const activeHoursStart = input.activeHoursStart?.trim() || null;
      const activeHoursEnd = input.activeHoursEnd?.trim() || null;
      const wakeups = input.wakeups ?? [];

      validateScheduleFields({
        cron,
        timezone,
        activeHoursStart,
        activeHoursEnd,
        nowMs,
      });

      const agreement = input.agreement ?? '';
      const pushEnabled = input.pushEnabled ?? true;

      const { projectId: originResolvedProjectId, originThreadProviderId } =
        await resolveOriginProjectId(bb, {
          requestedProjectId: input.projectId,
          originThreadId: input.originThreadId,
          originProjectId: input.originProjectId,
        });

      // Delegated bots default to the lightweight personal workspace (0 MB / no git worktree)
      // while still inheriting Executor, model, and provenance from the origin project.
      // Pass `workspace: 'project'` explicitly when a delegated bot genuinely needs repo files.
      const projectId =
        input.originThreadId && input.workspace !== 'project'
          ? await resolvePersonalProjectId(bb)
          : originResolvedProjectId;

      // Delegated bots never reuse the origin checkout/worktree.
      const environment: CreateThreadEnvironmentArgs = input.originThreadId
        ? { type: 'project-default' }
        : (input.environment ?? { type: 'project-default' });

      const exec = await resolveSpawnExecution(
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

      // Snapshot a concrete Executor choice (`connection` or `off`), NEVER `{ kind: 'default' }`.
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
      const bindingName = await refreshExecutorInstructionContext(botId, concreteExecutorChoice);
      const executorConnectionName = bindingName ?? resolvedConnName;

      // Bots start in `checking` with `nextRunAt: null` until Turn 1 proves source access via `bot_report(ready)`.
      const draftBot = store.createBot({
        id: botId,
        name: botName,
        status: 'checking',
        threadId: null,
        threadGeneration: 1,
        projectId,
        originThreadId: input.originThreadId ?? null,
        originProjectId: input.originProjectId ?? (input.originThreadId ? originResolvedProjectId : null),
        environmentJson: JSON.stringify(environment),
        providerId: exec.providerId,
        executorChoiceJson: JSON.stringify(concreteExecutorChoice),
        agreement,
        cron,
        timezone,
        activeHoursStart,
        activeHoursEnd,
        wakeupsJson: JSON.stringify(wakeups),
        pushEnabled,
        nextRunAt: null,
        nowMs,
      });

      const pluginSubmission = buildExecutorPluginSubmission(concreteExecutorChoice);

      spawningBotGenerations.set(botId, 1);
      try {
        const thread = await bb.sdk.threads.spawn({
          projectId,
          environment,
          ...(openingPrompt
            ? { prompt: openingPrompt }
            : {
                input: [
                  {
                    type: 'text',
                    text: buildBootstrapPrompt(draftBot),
                    mentions: [],
                    visibility: 'agent-only',
                  },
                ],
              }),
          title: draftBot.name,
          providerId: exec.providerId,
          ...(exec.model ? { model: exec.model } : {}),
          ...(exec.reasoningLevel ? { reasoningLevel: exec.reasoningLevel } : {}),
          ...(exec.serviceTier ? { serviceTier: exec.serviceTier } : {}),
          permissionMode: exec.permissionMode,
          visibility: 'hidden',
          parentNotifications: 'off',
          pluginMetadata: { botId, generation: 1, gen: 1 },
          ...(pluginSubmission ? { pluginSubmission } : {}),
        });

        const bound = store.updateBot(botId, { threadId: thread.id }, nowFn()) ?? draftBot;
        if (thread.status === 'active' || thread.status === 'starting') {
          liveActiveBotIds.add(botId);
        }

        // Preserve any explicit claude-connectors override from the origin thread (best-effort).
        if (input.originThreadId) {
          await copyClaudeConnectorsOverride(bb, {
            sourceThreadId: input.originThreadId,
            sourceProjectId: input.originProjectId ?? projectId,
            targetThreadId: thread.id,
          });
        }

        const nameMap =
          concreteExecutorChoice.kind === 'connection' && executorConnectionName
            ? new Map([[concreteExecutorChoice.id, executorConnectionName]])
            : undefined;

        publishChanged(botId);
        wakeScheduler();
        return {
          summary: buildBotSummary(bound, nameMap),
          bot: bound,
          model: exec.model ?? null,
          executorConnectionName,
        };
      } catch (err) {
        executorInstructionContextByBotId.delete(botId);
        store.deleteBot(botId);
        throw err;
      } finally {
        spawningBotGenerations.delete(botId);
      }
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
      activeRunByThreadId.set(bot.threadId, run.id);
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
        activeRunByThreadId.delete(bot.threadId);
        const message = err instanceof Error ? err.message : String(err);
        store.finishRun(run.id, {
          status: 'failed',
          error: message,
          finishedAt: nowFn(),
        });
        bb.log.warn(`Verification check send failed for bot ${bot.id}: ${message}`);
      }
    };

    const applyExecutorChange = async (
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

      await refreshExecutorInstructionContext(existing.id, choice);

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
      const wakeups = parseWakeupsJson(existing.wakeupsJson);
      const nextRunAt = computeNextWakeAt({
        status,
        cron: existing.cron,
        timezone: existing.timezone,
        wakeups,
        nowMs,
      });
      const updated = store.updateBot(
        botId,
        {
          status,
          nextRunAt,
          ...(status === 'watching'
            ? {
                snoozedUntil: null,
                unreadRunCount: 0,
                busyRetryCount: 0,
                blockerJson: null,
                attentionSummary: null,
                attentionAt: null,
                deferredPushJson: null,
              }
            : {}),
        },
        nowMs,
      )!;
      publishChanged(botId);
      if (status === 'watching') wakeScheduler();
      return buildBotSummary(updated);
    };

    const updateExistingBot = async (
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
      const nextCron = input.cron !== undefined ? (input.cron?.trim() || null) : existing.cron;
      const nextActiveStart =
        input.activeHoursStart !== undefined
          ? (input.activeHoursStart?.trim() || null)
          : existing.activeHoursStart;
      const nextActiveEnd =
        input.activeHoursEnd !== undefined
          ? (input.activeHoursEnd?.trim() || null)
          : existing.activeHoursEnd;
      const nextWakeups =
        input.wakeups !== undefined ? input.wakeups : parseWakeupsJson(existing.wakeupsJson);
      const nextStatus = input.status ?? existing.status;

      const scheduleChanged =
        input.cron !== undefined ||
        input.timezone !== undefined ||
        input.activeHoursStart !== undefined ||
        input.activeHoursEnd !== undefined ||
        input.wakeups !== undefined ||
        input.status !== undefined;

      let nextRunAt = existing.nextRunAt;
      if (scheduleChanged) {
        validateScheduleFields({
          cron: nextCron,
          timezone: nextTimezone,
          activeHoursStart: nextActiveStart,
          activeHoursEnd: nextActiveEnd,
          nowMs,
        });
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

      // Same-provider name/model/reasoning update via threads.update (never calls clearContext).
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
          activeHoursStart: nextActiveStart,
          activeHoursEnd: nextActiveEnd,
          wakeupsJson: JSON.stringify(nextWakeups),
          ...(input.pushEnabled !== undefined ? { pushEnabled: input.pushEnabled } : {}),
          ...(input.status !== undefined
            ? {
                status: nextStatus,
                ...(nextStatus === 'watching'
                  ? {
                      snoozedUntil: null,
                      unreadRunCount: 0,
                      busyRetryCount: 0,
                      blockerJson: null,
                      attentionSummary: null,
                      attentionAt: null,
                      deferredPushJson: null,
                    }
                  : {}),
              }
            : {}),
          nextRunAt,
        },
        nowMs,
      )!;

      // Cross-provider rotation if providerId changed.
      if (isProviderRotation && input.providerId) {
        const rotated = await rotator.rotateBotThread(updated.id, {
          providerId: input.providerId.trim(),
          ...(input.model ? { model: input.model } : {}),
          ...(input.reasoningLevel ? { reasoningLevel: input.reasoningLevel } : {}),
        });
        updated = rotated.bot;
      }

      // Executor switch (never clears context; moves back to checking & triggers verification check).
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
          return applyExecutorChange(updated.id, concreteChoice, {
            recheck: opts.recheckOnExecutorChange ?? executorActuallyChanged,
          });
        }
      }

      const discovery = await listExecutorConnections(bb);
      const nameMap = getExecutorConnectionNameMap(discovery.connections);
      publishChanged(updated.id);
      if (scheduleChanged) wakeScheduler();
      return buildBotDetail(updated, nameMap);
    };

    const waitForBotVerification = async (
      botId: string,
      threadId: string,
      timeoutMs: number,
      signal?: AbortSignal,
    ): Promise<BotRecord | null> => {
      const initial = store.getBot(botId);
      if (!initial || initial.status !== 'checking' || timeoutMs <= 0) {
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

        timer = setTimeout(finish, timeoutMs);
        if (signal) {
          if (signal.aborted) {
            finish();
            return;
          }
          signal.addEventListener('abort', finish, { once: true });
        }

        // Also await BB's native threads.wait so Turn-1 completion settles promptly.
        void bb.sdk.threads
          .wait({
            threadId,
            status: 'idle',
            timeoutMs,
            ...(signal ? { signal } : {}),
          })
          .then(
            res => {
              if (res?.matched) {
                // Allow any in-flight thread.idle lifecycle listener to run first.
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

    // --- Agent Tools (3-Tool Bot Core + 6 Ordinary Human Thread Tools) ---

    const requireBotForTool = (threadId: string) => {
      const bot = store.getBotByThreadId(threadId);
      if (!bot || bot.status === 'archived') {
        return null;
      }
      return bot;
    };

    const notBotThreadResult = () => ({
      isError: true as const,
      content: [{ type: 'text' as const, text: 'Not an active bot thread' }],
    });

    const requireOrdinaryThreadForTool = async (threadId: string): Promise<boolean> => {
      if (store.getBotByThreadId(threadId) || store.getBotThread(threadId)) {
        return false;
      }
      try {
        const thread = await bb.sdk.threads.get({ threadId });
        if (
          thread.parentThreadId !== null ||
          thread.originPluginId !== null ||
          thread.originKind !== null ||
          thread.visibility === 'hidden' ||
          thread.deletedAt !== null
        ) {
          return false;
        }
        return true;
      } catch {
        return false;
      }
    };

    const notOrdinaryThreadResult = () => ({
      isError: true as const,
      content: [
        {
          type: 'text' as const,
          text: 'This tool is only available in ordinary top-level BB threads.',
        },
      ],
    });

    const confirmDifferentExecutorAccount = async (args: {
      callerThreadId: string;
      callerProjectId: string;
      signal: AbortSignal;
      botName: string;
      targetConnectionId: string;
      targetConnectionName: string;
      currentConnectionName: string | null;
    }): Promise<{ allowed: true } | { allowed: false; message: string }> => {
      const callerResolved = await resolveExecutorForThread(bb, {
        threadId: args.callerThreadId,
        projectId: args.callerProjectId,
      });
      if (
        callerResolved.choice.kind === 'connection' &&
        callerResolved.choice.id === args.targetConnectionId
      ) {
        return { allowed: true };
      }

      const reply = await bb.ui.requestInput(
        {
          threadId: args.callerThreadId,
          rendererId: CONFIRM_EXECUTOR_RENDERER_ID,
          title: `Bind "${args.botName}" to Executor "${args.targetConnectionName}"?`,
          payload: {
            botName: args.botName,
            targetConnectionId: args.targetConnectionId,
            targetConnectionName: args.targetConnectionName,
            currentConnectionName: args.currentConnectionName,
            callerConnectionName: callerResolved.connectionName,
          },
          timeoutMs: EXECUTOR_CONFIRM_TIMEOUT_MS,
          presentation: {
            label: {
              pending: `Waiting to confirm Executor "${args.targetConnectionName}"`,
              completed: `Reviewed Executor "${args.targetConnectionName}"`,
            },
          },
          describeSubmission: value => ({
            title: isInteractionApproved(value)
              ? `Confirmed Executor "${args.targetConnectionName}"`
              : `Declined Executor "${args.targetConnectionName}"`,
          }),
        },
        { signal: args.signal },
      );

      if (reply.outcome !== 'submitted' || !isInteractionApproved(reply.value)) {
        return {
          allowed: false,
          message:
            reply.outcome === 'cancelled'
              ? `Switching Executor to "${args.targetConnectionName}" was cancelled (${reply.reason}).`
              : `User declined binding Executor "${args.targetConnectionName}".`,
        };
      }

      return { allowed: true };
    };

    // 1. bot_report (ready | blocked | quiet | alert | done)
    bb.agents.registerTool({
      name: 'bot_report',
      description:
        'Report the outcome of a bot verification or check: "ready" (sources verified, checking -> watching), "blocked" (missing access/sign-in), "quiet" (nothing to do, marks read, zero push - rejected while checking), "alert" (marks bot unread in Needs you, sends push, and if draft is passed returns a ::bot-draft directive to emit inline), or "done" (marks finite bot complete, stops future ticks, and notifies the user with a Reopen option).',
      presentation: {
        label: { pending: 'Reporting bot status', completed: 'Reported bot status' },
      },
      parameters: z
        .object({
          outcome: z.enum(['ready', 'blocked', 'quiet', 'alert', 'done']),
          summary: z.string().trim().min(1).max(500),
          headline: z.string().trim().min(1).max(120).optional(),
          sources: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
          blocker: z
            .object({
              code: z.string().trim().min(1).max(80).default('access_blocked'),
              summary: z.string().trim().min(1).max(400),
              missing: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
              fix: z.enum(['switch_account', 'sign_in', 'recheck', 'open_chat']).default('switch_account'),
            })
            .optional(),
          title: z.string().trim().min(1).max(100).optional(),
          draft: z.string().max(16_000).optional(),
          link: z.string().trim().max(2_000).optional(),
          urgent: z.boolean().optional(),
          dedupeKey: z.string().max(80).optional(),
        })
        .strict(),
      async execute(params, ctx) {
        const bot = requireBotForTool(ctx.threadId);
        if (!bot) return notBotThreadResult();

        const nowMs = nowFn();
        const activeRunId = activeRunByThreadId.get(ctx.threadId) ?? null;

        if (params.outcome === 'ready') {
          if (bot.status === 'paused') {
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: 'Cannot reactivate a paused bot from a tool; the user must resume it.',
                },
              ],
            };
          }
          const wakeups = parseWakeupsJson(bot.wakeupsJson);
          const nextRunAt = computeNextWakeAt({
            status: 'watching',
            cron: bot.cron,
            timezone: bot.timezone,
            wakeups,
            nowMs,
          });
          const sourcesNote =
            params.sources && params.sources.length > 0
              ? `${params.summary} (verified: ${params.sources.join(', ')})`
              : params.summary;

          if (activeRunId) {
            store.finishRun(activeRunId, {
              status: 'done',
              summary: sourcesNote.slice(0, 500),
              finishedAt: nowMs,
            });
          } else {
            store.createRun({
              botId: bot.id,
              trigger: 'manual',
              kind: 'llm_turn',
              status: 'done',
              summary: sourcesNote.slice(0, 500),
              startedAt: nowMs,
              finishedAt: nowMs,
            });
          }

          const updated = store.updateBot(
            bot.id,
            {
              status: 'watching',
              blockerJson: null,
              statusSummary: formatStatusHeadline(params.headline ?? params.summary, 120),
              lastCheckedAt: nowMs,
              lastAttemptAt: nowMs,
              busyRetryCount: 0,
              nextRunAt,
            },
            nowMs,
          )!;

          notifyVerificationSettled(bot.id);
          publishChanged(bot.id);
          wakeScheduler();

          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ok: true,
                  outcome: 'ready',
                  status: updated.status,
                  sources: params.sources ?? [],
                  lastCheckedAt: updated.lastCheckedAt,
                  nextRunAt: updated.nextRunAt,
                }),
              },
            ],
          };
        }

        if (params.outcome === 'blocked') {
          const blocker: BotBlocker = params.blocker
            ? {
                code: params.blocker.code,
                summary: params.blocker.summary,
                ...(params.blocker.missing && params.blocker.missing.length > 0
                  ? { missing: params.blocker.missing }
                  : {}),
                fix: params.blocker.fix,
              }
            : {
                code: 'blocked',
                summary: params.summary,
                fix: 'open_chat',
              };

          if (activeRunId) {
            store.finishRun(activeRunId, {
              status: 'failed',
              summary: params.summary,
              error: blocker.summary,
              finishedAt: nowMs,
            });
          } else {
            store.createRun({
              botId: bot.id,
              trigger: 'manual',
              kind: 'llm_turn',
              status: 'failed',
              summary: params.summary,
              error: blocker.summary,
              startedAt: nowMs,
              finishedAt: nowMs,
            });
          }

          store.updateBot(
            bot.id,
            {
              status: 'blocked',
              blockerJson: JSON.stringify(blocker),
              statusSummary: formatStatusHeadline(params.headline ?? blocker.summary, 120),
              lastAttemptAt: nowMs,
              busyRetryCount: 0,
              nextRunAt: null,
            },
            nowMs,
          );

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

          notifyVerificationSettled(bot.id);
          publishChanged(bot.id);

          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ok: true,
                  outcome: 'blocked',
                  status: 'blocked',
                  blocker,
                  delivered: outcome.delivered,
                  ...(outcome.suppressedReason ? { suppressedReason: outcome.suppressedReason } : {}),
                }),
              },
            ],
          };
        }

        if (params.outcome === 'quiet') {
          if (bot.status === 'checking') {
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: 'Cannot report outcome "quiet" while verifying initial access (status is "checking"). Verify your sources and call bot_report with outcome "ready" or "blocked" first.',
                },
              ],
            };
          }

          if (activeRunId) {
            store.finishRun(activeRunId, {
              status: 'nothing_to_do',
              summary: params.summary,
              finishedAt: nowMs,
            });
          } else {
            store.createRun({
              botId: bot.id,
              trigger: 'schedule',
              kind: 'llm_turn',
              status: 'nothing_to_do',
              summary: params.summary,
              startedAt: nowMs,
              finishedAt: nowMs,
            });
          }

          store.updateBot(
            bot.id,
            { lastCheckedAt: nowMs, lastAttemptAt: nowMs, busyRetryCount: 0 },
            nowMs,
          );

          try {
            await bb.sdk.threads.markRead({ threadId: ctx.threadId });
          } catch (err) {
            bb.log.debug(`threads.markRead skipped for ${ctx.threadId}: ${String(err)}`);
          }

          publishChanged(bot.id);
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ok: true,
                  outcome: 'quiet',
                  status: 'nothing_to_do',
                  summary: params.summary,
                }),
              },
            ],
          };
        }

        if (params.outcome === 'done') {
          if (bot.status === 'paused') {
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: 'Cannot complete a paused bot from a tool; the user must resume or close it.',
                },
              ],
            };
          }

          const checkedLink = sanitiseHttpLink(params.link);
          if (!checkedLink.ok) {
            return {
              isError: true,
              content: [{ type: 'text', text: checkedLink.error }],
            };
          }

          if (activeRunId) {
            store.finishRun(activeRunId, {
              status: 'done',
              summary: params.summary,
              finishedAt: nowMs,
            });
          } else {
            store.createRun({
              botId: bot.id,
              trigger: 'manual',
              kind: 'llm_turn',
              status: 'done',
              summary: params.summary,
              startedAt: nowMs,
              finishedAt: nowMs,
            });
          }

          const doneTitle = params.title ?? 'Completed';
          const outcome = await notifier.notify(bot.pushEnabled, {
            botId: bot.id,
            botName: bot.name,
            threadId: bot.threadId,
            title: `${bot.name}: ${doneTitle}`,
            body: formatStatusHeadline(params.summary, 180),
            urgent: Boolean(params.urgent),
            dedupeKey: params.dedupeKey ?? `done:${bot.id}`,
          });

          const deferredPush: BotDeferredPush | null =
            outcome.suppressedReason === 'quiet_hours_deferred' && outcome.deferredUntil
              ? {
                  title: `${bot.name}: ${doneTitle}`,
                  body: formatStatusHeadline(params.summary, 180),
                  urgent: Boolean(params.urgent),
                  deliverAfter: outcome.deferredUntil,
                }
              : null;

          store.updateBot(
            bot.id,
            {
              status: 'done',
              blockerJson: null,
              statusSummary: formatStatusHeadline(params.headline ?? params.summary, 120),
              attentionSummary: formatStatusHeadline(params.headline ?? doneTitle, 100),
              attentionAt: nowMs,
              deferredPushJson: deferredPush ? JSON.stringify(deferredPush) : null,
              wakeupsJson: '[]',
              nextRunAt: null,
              lastCheckedAt: nowMs,
              lastAttemptAt: nowMs,
              busyRetryCount: 0,
            },
            nowMs,
          );

          notifyVerificationSettled(bot.id);
          publishChanged(bot.id);
          wakeScheduler();

          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ok: true,
                  outcome: 'done',
                  status: 'done',
                  delivered: outcome.delivered,
                  ...(outcome.deferredUntil ? { deferredUntil: outcome.deferredUntil } : {}),
                  ...(outcome.suppressedReason ? { suppressedReason: outcome.suppressedReason } : {}),
                }),
              },
            ],
          };
        }

        // outcome === 'alert'
        const checkedLink = sanitiseHttpLink(params.link);
        if (!checkedLink.ok) {
          return {
            isError: true,
            content: [{ type: 'text', text: checkedLink.error }],
          };
        }

        const hasDraft = Boolean(params.draft && params.draft.trim().length > 0);
        const headline = formatStatusHeadline(params.headline ?? params.title ?? params.summary, 100);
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

        const outcome = await notifier.notify(bot.pushEnabled, {
          botId: bot.id,
          botName: bot.name,
          threadId: bot.threadId,
          title: pushTitle,
          body: formatStatusHeadline(params.summary, 180),
          urgent: Boolean(params.urgent),
          dedupeKey: params.dedupeKey,
        });

        const deferredPush: BotDeferredPush | null =
          outcome.suppressedReason === 'quiet_hours_deferred' && outcome.deferredUntil
            ? {
                title: pushTitle,
                body: formatStatusHeadline(params.summary, 180),
                urgent: Boolean(params.urgent),
                deliverAfter: outcome.deferredUntil,
              }
            : null;

        if (activeRunId) {
          store.finishRun(activeRunId, {
            status: 'done',
            summary: params.summary,
            finishedAt: nowMs,
          });
        }

        store.updateBot(
          bot.id,
          {
            attentionSummary: headline,
            attentionAt: nowMs,
            deferredPushJson: deferredPush ? JSON.stringify(deferredPush) : null,
            ...(bot.status !== 'checking'
              ? {
                  statusSummary: formatStatusHeadline(params.headline ?? params.summary, 120),
                  lastCheckedAt: nowMs,
                  lastAttemptAt: nowMs,
                  busyRetryCount: 0,
                }
              : {}),
          },
          nowMs,
        );

        publishChanged(bot.id);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                outcome: 'alert',
                attentionSummary: headline,
                ...(savedDraft
                  ? {
                      draftId: savedDraft.id,
                      directive: buildBotDraftDirective(savedDraft.id),
                      instruction:
                        'Emit the directive verbatim on its own line in your reply so the user sees an inline copyable draft card; do not paste the draft body a second time.',
                    }
                  : {}),
                delivered: outcome.delivered,
                ...(outcome.deferredUntil ? { deferredUntil: outcome.deferredUntil } : {}),
                ...(outcome.suppressedReason ? { suppressedReason: outcome.suppressedReason } : {}),
              }),
            },
          ],
        };
      },
    });

    // 2. bot_remember (allowed on any bot turn)
    bb.agents.registerTool({
      name: 'bot_remember',
      description:
        'Persist structured memory JSON, update the 1-line sidebar status summary, or manage one-shot deadline wakeups. Allowed on any bot turn.',
      presentation: {
        label: { pending: 'Saving bot memory', completed: 'Saved bot memory' },
      },
      parameters: z
        .object({
          state: z.record(z.string(), z.unknown()).optional(),
          statusSummary: z.string().trim().max(120).nullable().optional(),
          wakeAt: z.union([z.number().finite(), z.string().trim().min(1)]).optional(),
          wakeLabel: z.string().trim().max(120).optional(),
          clearWakeups: z.union([z.boolean(), z.array(z.string().min(1))]).optional(),
        })
        .strict(),
      async execute(params, ctx) {
        const bot = requireBotForTool(ctx.threadId);
        if (!bot) return notBotThreadResult();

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
              isError: true,
              content: [
                {
                  type: 'text',
                  text: `Invalid wakeAt "${String(params.wakeAt)}". Use an ISO-8601 timestamp or epoch milliseconds.`,
                },
              ],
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
          return {
            isError: true,
            content: [{ type: 'text', text: merged.error }],
          };
        }

        publishChanged(bot.id);
        if (wakeupsChanged) wakeScheduler();

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                status: merged.bot.status,
                statusSummary: merged.bot.statusSummary,
                state: merged.state,
                wakeups: parseWakeupsJson(merged.bot.wakeupsJson),
                nextRunAt: merged.bot.nextRunAt,
              }),
            },
          ],
        };
      },
    });

    // 3. bot_configure (HUMAN-TURN ONLY - rejected during unattended scheduled ticks!)
    bb.agents.registerTool({
      name: 'bot_configure',
      description:
        'Update this bot\'s display name, standing agreement, schedule cron, timezone, or wakeups. Allowed ONLY during human-initiated turns (rejected on unattended scheduled ticks). Never mutates Executor scope, model, or paused status.',
      presentation: {
        label: { pending: 'Updating bot settings', completed: 'Updated bot settings' },
      },
      parameters: z
        .object({
          name: z.string().trim().min(1).max(80).optional(),
          agreement: z.string().max(16_000).optional(),
          scheduleCron: z.string().trim().max(120).nullable().optional(),
          timezone: z.string().trim().min(1).max(80).optional(),
          wakeups: z.array(wakeupInputSchema).max(MAX_WAKEUPS_PER_BOT).optional(),
          statusSummary: z.string().trim().max(120).nullable().optional(),
        })
        .strict(),
      async execute(params, ctx) {
        const bot = requireBotForTool(ctx.threadId);
        if (!bot) return notBotThreadResult();

        // Security boundary: block agreement/schedule rewrites during unattended scheduled ticks!
        if (activeRunByThreadId.has(ctx.threadId)) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: 'bot_configure is restricted to human-initiated turns and cannot be called during unattended scheduled ticks. Use bot_remember for memory or deadline wakeups.',
              },
            ],
          };
        }

        const nowMs = nowFn();
        const nextName = params.name !== undefined ? params.name : bot.name;
        const nextAgreement =
          params.agreement !== undefined ? params.agreement : bot.agreement;
        const nextTimezone = params.timezone !== undefined ? params.timezone : bot.timezone;
        const nextCron =
          params.scheduleCron !== undefined ? (params.scheduleCron || null) : bot.cron;
        const nextStatusSummary =
          params.statusSummary !== undefined
            ? params.statusSummary === null
              ? null
              : params.statusSummary || null
            : bot.statusSummary;

        let nextWakeups = parseWakeupsJson(bot.wakeupsJson);
        if (params.wakeups !== undefined) {
          const parsedWakeups = normaliseWakeupsInput(params.wakeups);
          if (!parsedWakeups.ok) {
            return {
              isError: true,
              content: [{ type: 'text', text: parsedWakeups.error }],
            };
          }
          nextWakeups = parsedWakeups.wakeups;
        }

        const scheduleChanged =
          params.scheduleCron !== undefined ||
          params.timezone !== undefined ||
          params.wakeups !== undefined;

        let nextRunAt = bot.nextRunAt;
        if (scheduleChanged) {
          try {
            validateScheduleFields({
              cron: nextCron,
              timezone: nextTimezone,
              activeHoursStart: bot.activeHoursStart,
              activeHoursEnd: bot.activeHoursEnd,
              nowMs,
            });
            nextRunAt = computeNextWakeAt({
              status: bot.status,
              cron: nextCron,
              timezone: nextTimezone,
              wakeups: nextWakeups,
              nowMs,
            });
          } catch (err) {
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: err instanceof Error ? err.message : 'Invalid schedule configuration.',
                },
              ],
            };
          }
        }

        if (params.name !== undefined && bot.threadId) {
          try {
            await bb.sdk.threads.update({
              threadId: bot.threadId,
              title: nextName,
            });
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
                  nextRunAt,
                }
              : {}),
          },
          nowMs,
        )!;

        publishChanged(updated.id);
        if (scheduleChanged) wakeScheduler();
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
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
              }),
            },
          ],
        };
      },
    });

    // --- Ordinary Top-Level Human Thread Tools ---

    bb.agents.registerTool({
      name: 'bots_create',
      description:
        'Create and spawn a delegated BB bot inheriting this thread\'s project, provider/model, and Executor connection. Waits briefly for Turn-1 source verification and returns a ::bot-card directive to embed verbatim.',
      presentation: {
        label: { pending: 'Creating bot', completed: 'Created bot' },
      },
      parameters: z
        .object({
          prompt: z.string().trim().min(1).max(8_000),
          name: z.string().trim().min(1).max(80).optional(),
          agreement: z.string().max(16_000).optional(),
          scheduleCron: z.string().trim().max(120).nullable().optional(),
          timezone: z.string().trim().min(1).max(80).optional(),
          wakeAt: z.union([z.number().finite(), z.string().trim().min(1)]).optional(),
          wakeLabel: z.string().trim().max(120).optional(),
          providerId: z.string().trim().min(1).max(120).optional(),
          model: z.string().trim().min(1).max(200).optional(),
          reasoningLevel: z.string().trim().min(1).max(60).optional(),
          executorConnectionId: z.string().trim().min(1).max(120).optional(),
          workspace: z.enum(['personal', 'project']).optional(),
          waitForVerification: z.boolean().optional(),
        })
        .strict(),
      async execute(params, ctx) {
        if (!(await requireOrdinaryThreadForTool(ctx.threadId))) {
          return notOrdinaryThreadResult();
        }

        let wakeups: BotWakeup[] | undefined;
        if (params.wakeAt !== undefined) {
          const at = parseTimestampInput(params.wakeAt);
          if (at === null) {
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: `Invalid wakeAt "${String(params.wakeAt)}". Use ISO-8601 or epoch milliseconds.`,
                },
              ],
            };
          }
          wakeups = [
            {
              id: `wkp_${randomUUID().slice(0, 8)}`,
              at,
              label: (params.wakeLabel ?? 'Follow-up').trim().slice(0, 120),
            },
          ];
        }

        let explicitExecutorChoice: ConcreteExecutorChoice | undefined;
        if (params.executorConnectionId !== undefined) {
          if (params.executorConnectionId === 'off') {
            explicitExecutorChoice = { kind: 'off' };
          } else {
            const executor = await listExecutorConnections(bb);
            if (!executor.available) {
              return {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: 'Executor is not available; cannot bind executorConnectionId.',
                  },
                ],
              };
            }
            const matched = executor.connections.find(conn => conn.id === params.executorConnectionId);
            if (!matched) {
              const available = executor.connections.map(conn => `${conn.id} (${conn.name})`).join(', ');
              return {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: `Unknown Executor connection "${params.executorConnectionId}". Available: ${available || 'none'}.`,
                  },
                ],
              };
            }
            const confirmed = await confirmDifferentExecutorAccount({
              callerThreadId: ctx.threadId,
              callerProjectId: ctx.projectId,
              signal: ctx.signal,
              botName: params.name?.trim() || PROVISIONAL_BOT_NAME,
              targetConnectionId: matched.id,
              targetConnectionName: matched.name,
              currentConnectionName: null,
            });
            if (!confirmed.allowed) {
              return {
                isError: true,
                content: [{ type: 'text', text: confirmed.message }],
              };
            }
            explicitExecutorChoice = { kind: 'connection', id: matched.id };
          }
        }

        try {
          const created = await createAndSpawnBot({
            ...(params.name !== undefined ? { name: params.name } : {}),
            initialPrompt: params.prompt,
            ...(params.agreement !== undefined ? { agreement: params.agreement } : {}),
            ...(params.scheduleCron !== undefined ? { cron: params.scheduleCron } : {}),
            ...(params.timezone !== undefined ? { timezone: params.timezone } : {}),
            ...(wakeups ? { wakeups } : {}),
            ...(params.providerId !== undefined ? { providerId: params.providerId } : {}),
            ...(params.model !== undefined ? { model: params.model } : {}),
            ...(params.reasoningLevel !== undefined ? { reasoningLevel: params.reasoningLevel } : {}),
            ...(explicitExecutorChoice ? { executorChoice: explicitExecutorChoice } : {}),
            ...(params.workspace !== undefined ? { workspace: params.workspace } : {}),
            originThreadId: ctx.threadId,
            originProjectId: ctx.projectId ?? null,
          });

          let finalBot = created.bot;
          if (
            params.waitForVerification !== false &&
            finalBot.status === 'checking' &&
            finalBot.threadId
          ) {
            const settled = await waitForBotVerification(
              finalBot.id,
              finalBot.threadId,
              verificationWaitTimeoutMs,
              ctx.signal,
            );
            if (settled) {
              finalBot = settled;
            }
          }

          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  botId: finalBot.id,
                  name: finalBot.name,
                  status: finalBot.status,
                  statusSummary: finalBot.statusSummary,
                  blocker: parseBlockerJson(finalBot.blockerJson),
                  executorConnectionName: created.executorConnectionName,
                  providerId: finalBot.providerId,
                  model: created.model,
                  threadId: finalBot.threadId,
                  panelPath: buildBotPanelPath(finalBot.id),
                  directive: buildBotCardDirective(finalBot.id),
                }),
              },
            ],
          };
        } catch (err) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: err instanceof Error ? err.message : 'Failed to create bot.',
              },
            ],
          };
        }
      },
    });

    bb.agents.registerTool({
      name: 'bots_list',
      description: 'List configured BB bots with status, pending needs, schedule, and panel link.',
      presentation: {
        label: { pending: 'Listing bots', completed: 'Listed bots' },
      },
      parameters: z
        .object({
          includeArchived: z.boolean().optional(),
        })
        .strict(),
      async execute(params, ctx) {
        if (!(await requireOrdinaryThreadForTool(ctx.threadId))) {
          return notOrdinaryThreadResult();
        }

        const executor = await listExecutorConnections(bb);
        const nameMap = getExecutorConnectionNameMap(executor.connections);
        const bots = store
          .listBots({ includeArchived: Boolean(params.includeArchived) })
          .map(bot => {
            const summary = buildBotSummary(bot, nameMap);
            return {
              id: summary.id,
              name: summary.name,
              status: summary.status,
              needsYou: summary.needsYou,
              pushEnabled: summary.pushEnabled,
              statusSummary: summary.statusSummary,
              blocker: summary.blocker,
              scheduleLabel: summary.scheduleLabel,
              scheduleCron: summary.cron,
              wakeups: summary.wakeups,
              executorConnectionName: summary.executorConnectionName,
              providerId: bot.providerId,
              originThreadId: bot.originThreadId,
              nextRunAt: summary.nextRunAt,
              lastCheckedAt: summary.lastCheckedAt,
              panelPath: buildBotPanelPath(summary.id),
            };
          });

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ bots }),
            },
          ],
        };
      },
    });

    bb.agents.registerTool({
      name: 'bots_get',
      description: 'Inspect one BB bot in detail including agreement, memory, blocker, attention state, and recent runs.',
      presentation: {
        label: { pending: 'Inspecting bot', completed: 'Inspected bot' },
      },
      parameters: z
        .object({
          botId: z.string().min(1),
        })
        .strict(),
      async execute({ botId }, ctx) {
        if (!(await requireOrdinaryThreadForTool(ctx.threadId))) {
          return notOrdinaryThreadResult();
        }

        const bot = store.getBot(botId);
        if (!bot) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Bot ${botId} not found.` }],
          };
        }

        const [executor, liveExec] = await Promise.all([
          listExecutorConnections(bb),
          getLiveThreadExecution(bb, bot.threadId),
        ]);
        const nameMap = getExecutorConnectionNameMap(executor.connections);
        const detail = buildBotDetail(bot, nameMap);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                bot: detail,
                model: liveExec.model,
                reasoningLevel: liveExec.reasoningLevel,
                recentRuns: store.listRuns(bot.id, 10).map(mapRunView),
                threads: store.listBotThreads(bot.id).map(mapThreadView),
                panelPath: buildBotPanelPath(bot.id),
                directive: buildBotCardDirective(bot.id),
              }),
            },
          ],
        };
      },
    });

    bb.agents.registerTool({
      name: 'bots_update',
      description:
        'Update an existing BB bot in place without wiping its chat: name, agreement, schedule, wakeups, push, status, same-provider model, cross-provider rotation, or Executor account (switches to a different Executor account than this thread\'s require user confirmation).',
      presentation: {
        label: { pending: 'Updating bot', completed: 'Updated bot' },
      },
      parameters: z
        .object({
          botId: z.string().min(1),
          name: z.string().trim().min(1).max(80).optional(),
          agreement: z.string().max(16_000).optional(),
          scheduleCron: z.string().trim().max(120).nullable().optional(),
          timezone: z.string().trim().min(1).max(80).optional(),
          wakeups: z.array(wakeupInputSchema).max(MAX_WAKEUPS_PER_BOT).optional(),
          pushEnabled: z.boolean().optional(),
          status: z.enum(['paused', 'watching', 'done', 'archived']).optional(),
          providerId: z.string().trim().min(1).max(120).optional(),
          model: z.string().trim().min(1).max(200).optional(),
          reasoningLevel: z.string().trim().min(1).max(60).optional(),
          executorConnectionId: z.string().trim().min(1).max(120).optional(),
        })
        .strict(),
      async execute(params, ctx) {
        if (!(await requireOrdinaryThreadForTool(ctx.threadId))) {
          return notOrdinaryThreadResult();
        }

        const existing = store.getBot(params.botId);
        if (!existing) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Bot ${params.botId} not found.` }],
          };
        }

        let wakeups: BotWakeup[] | undefined;
        if (params.wakeups !== undefined) {
          const parsed = normaliseWakeupsInput(params.wakeups);
          if (!parsed.ok) {
            return {
              isError: true,
              content: [{ type: 'text', text: parsed.error }],
            };
          }
          wakeups = parsed.wakeups;
        }

        let executorChoice: ConcreteExecutorChoice | undefined;
        if (params.executorConnectionId !== undefined) {
          if (params.executorConnectionId === 'off') {
            executorChoice = { kind: 'off' };
          } else {
            const executor = await listExecutorConnections(bb);
            if (!executor.available) {
              return {
                isError: true,
                content: [{ type: 'text', text: 'Executor is not available.' }],
              };
            }
            const matched = executor.connections.find(c => c.id === params.executorConnectionId);
            if (!matched) {
              const available = executor.connections.map(c => `${c.id} (${c.name})`).join(', ');
              return {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: `Unknown Executor connection "${params.executorConnectionId}". Available: ${available || 'none'}.`,
                  },
                ],
              };
            }
            const nameMap = getExecutorConnectionNameMap(executor.connections);
            const currentChoice = parseExecutorChoiceJson(existing.executorChoiceJson);
            const currentConnName =
              currentChoice.kind === 'connection'
                ? (nameMap.get(currentChoice.id) ?? currentChoice.id)
                : null;

            const confirmed = await confirmDifferentExecutorAccount({
              callerThreadId: ctx.threadId,
              callerProjectId: ctx.projectId,
              signal: ctx.signal,
              botName: existing.name,
              targetConnectionId: matched.id,
              targetConnectionName: matched.name,
              currentConnectionName: currentConnName,
            });
            if (!confirmed.allowed) {
              return {
                isError: true,
                content: [{ type: 'text', text: confirmed.message }],
              };
            }
            executorChoice = { kind: 'connection', id: matched.id };
          }
        }

        try {
          const updated = await updateExistingBot(
            {
              botId: params.botId,
              ...(params.name !== undefined ? { name: params.name } : {}),
              ...(params.agreement !== undefined ? { agreement: params.agreement } : {}),
              ...(params.scheduleCron !== undefined ? { cron: params.scheduleCron } : {}),
              ...(params.timezone !== undefined ? { timezone: params.timezone } : {}),
              ...(wakeups !== undefined ? { wakeups } : {}),
              ...(params.pushEnabled !== undefined ? { pushEnabled: params.pushEnabled } : {}),
              ...(params.status !== undefined ? { status: params.status } : {}),
              ...(params.providerId !== undefined ? { providerId: params.providerId } : {}),
              ...(params.model !== undefined ? { model: params.model } : {}),
              ...(params.reasoningLevel !== undefined ? { reasoningLevel: params.reasoningLevel } : {}),
              ...(executorChoice !== undefined ? { executorChoice } : {}),
            },
            { recheckOnExecutorChange: executorChoice !== undefined },
          );

          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ok: true,
                  bot: updated,
                  panelPath: buildBotPanelPath(updated.id),
                  directive: buildBotCardDirective(updated.id),
                }),
              },
            ],
          };
        } catch (err) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: err instanceof Error ? err.message : 'Failed to update bot.',
              },
            ],
          };
        }
      },
    });

    bb.agents.registerTool({
      name: 'bots_run',
      description: 'Trigger an immediate check on a BB bot.',
      presentation: {
        label: { pending: 'Running bot check', completed: 'Triggered bot check' },
      },
      parameters: z
        .object({
          botId: z.string().min(1),
        })
        .strict(),
      async execute({ botId }, ctx) {
        if (!(await requireOrdinaryThreadForTool(ctx.threadId))) {
          return notOrdinaryThreadResult();
        }

        const bot = store.getBot(botId);
        if (!bot) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Bot ${botId} not found.` }],
          };
        }
        if (!bot.threadId) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Bot "${bot.name}" has no active thread.` }],
          };
        }
        const res = await runner.executeBotTick({ botId, trigger: 'manual' });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                botId: bot.id,
                runId: res.runId,
                outcome: res.outcome,
              }),
            },
          ],
        };
      },
    });

    bb.agents.registerTool({
      name: 'bots_archive',
      description: 'Soft-archive a BB bot (reversible, stops future ticks without deleting history).',
      presentation: {
        label: { pending: 'Archiving bot', completed: 'Archived bot' },
      },
      parameters: z
        .object({
          botId: z.string().min(1),
        })
        .strict(),
      async execute({ botId }, ctx) {
        if (!(await requireOrdinaryThreadForTool(ctx.threadId))) {
          return notOrdinaryThreadResult();
        }

        try {
          const archived = await setStatus(botId, 'archived');
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ok: true,
                  botId: archived.id,
                  name: archived.name,
                  status: archived.status,
                }),
              },
            ],
          };
        } catch (err) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: err instanceof Error ? err.message : 'Failed to archive bot.',
              },
            ],
          };
        }
      },
    });

    // --- Synchronous Agent Configuration (Generation-Fenced Bot Root Threads vs Ordinary Human Threads) ---

    bb.agents.configure(ctx => {
      if (
        ctx.origin.pluginId === bb.pluginId &&
        ctx.origin.kind !== 'fork' &&
        ctx.thread.parentThreadId === null
      ) {
        const metaBotId =
          typeof ctx.pluginMetadata.botId === 'string' ? ctx.pluginMetadata.botId : null;
        if (!metaBotId) {
          return { tools: [], skills: [] };
        }
        const metaGen = extractMetaGeneration(ctx.pluginMetadata as Record<string, unknown>);
        const spawningGen = spawningBotGenerations.get(metaBotId);

        let bot = store.getBotByThreadId(ctx.thread.id);
        if (!bot && spawningGen !== undefined) {
          if (metaGen !== null && metaGen !== spawningGen) {
            return { tools: [], skills: [] };
          }
          const pending = store.getBot(metaBotId);
          if (pending && pending.status !== 'archived') {
            if (pending.threadId === null) {
              bot = store.updateBot(pending.id, { threadId: ctx.thread.id }, nowFn()) ?? pending;
            } else {
              // Rotation spawn: DB swap commits right after threads.spawn resolves.
              bot = pending;
            }
          }
        } else {
          // Strict generation fence: retired threads or stale generation metadata get zero bot tools.
          if (!bot || bot.id !== metaBotId || bot.status === 'archived') {
            return { tools: [], skills: [] };
          }
          if (metaGen !== null && metaGen !== bot.threadGeneration) {
            return { tools: [], skills: [] };
          }
        }

        if (!bot || bot.id !== metaBotId || bot.status === 'archived') {
          return { tools: [], skills: [] };
        }

        return {
          tools: [...BOT_TOOL_NAMES],
          skills: [],
          instructions: buildBotInstructions(bot, {
            executorContext: executorInstructionContextByBotId.get(bot.id) ?? null,
          }),
        };
      }

      if (
        ctx.origin.pluginId === null &&
        ctx.origin.kind === null &&
        ctx.thread.parentThreadId === null &&
        !store.getBotByThreadId(ctx.thread.id) &&
        !store.getBotThread(ctx.thread.id)
      ) {
        return {
          tools: [...ORDINARY_THREAD_TOOL_NAMES],
          skills: [BOTS_SKILL_NAME],
        };
      }

      return { tools: [], skills: [] };
    });

    // --- Lifecycle Events ---

    bb.events.on('thread.active', ({ thread }) => {
      const bot = store.getBotByThreadId(thread.id);
      if (!bot) return;
      liveActiveBotIds.add(bot.id);
      pendingInteractionBotIds.delete(bot.id);
      publishChanged(bot.id);
    });

    bb.events.on('thread.idle', async ({ thread }) => {
      const bot = store.getBotByThreadId(thread.id);
      if (!bot) return;
      liveActiveBotIds.delete(bot.id);
      pendingInteractionBotIds.delete(bot.id);
      const nowMs = nowFn();
      const activeRunId = activeRunByThreadId.get(thread.id);
      let isUnattendedRun = false;
      if (activeRunId) {
        activeRunByThreadId.delete(thread.id);
        const existingRun = store.getRun(activeRunId);
        isUnattendedRun = existingRun !== null && existingRun.trigger !== 'manual';
      }

      // Lifecycle safeguard: a `checking` bot that goes idle without calling bot_report(ready|blocked)
      // must automatically become `blocked` (code: unverified_setup) so a blind bot never looks healthy!
      if (bot.status === 'checking') {
        const blocker: BotBlocker = {
          code: 'unverified_setup',
          summary: 'Bot finished initial check without verifying access via bot_report(ready).',
          fix: 'recheck',
        };
        if (activeRunId) {
          store.finishRun(activeRunId, {
            status: 'failed',
            error: blocker.summary,
            finishedAt: nowMs,
            onlyIfRunning: true,
          });
        }
        store.updateBot(
          bot.id,
          {
            status: 'blocked',
            blockerJson: JSON.stringify(blocker),
            statusSummary: 'Setup unverified - access not confirmed',
            lastAttemptAt: nowMs,
            busyRetryCount: 0,
            nextRunAt: null,
          },
          nowMs,
        );
        try {
          await notifier.notify(bot.pushEnabled, {
            botId: bot.id,
            botName: bot.name,
            threadId: bot.threadId,
            title: `${bot.name}: setup unverified`,
            body: blocker.summary.slice(0, 180),
            urgent: true,
            dedupeKey: `unverified-setup:${bot.id}`,
          });
        } catch (err) {
          bb.log.warn(`Notification dispatch failed for unverified setup on ${bot.id}: ${String(err)}`);
        }
        notifyVerificationSettled(bot.id);
        publishChanged(bot.id);
        return;
      }

      if (activeRunId) {
        store.finishRun(activeRunId, {
          status: 'done',
          finishedAt: nowMs,
          onlyIfRunning: true,
        });
      }
      const updated =
        store.updateBot(
          bot.id,
          {
            ...(bot.status !== 'blocked' ? { lastCheckedAt: nowMs } : {}),
            lastAttemptAt: nowMs,
            busyRetryCount: 0,
          },
          nowMs,
        ) ?? bot;
      if (isUnattendedRun) {
        maybeAutoPauseRunaway(updated, nowMs);
      }
      publishChanged(bot.id);
    });

    bb.events.on('thread.failed', async ({ thread, error }) => {
      const bot = store.getBotByThreadId(thread.id);
      if (!bot) return;
      liveActiveBotIds.delete(bot.id);
      pendingInteractionBotIds.delete(bot.id);
      const nowMs = nowFn();
      const message = error ?? 'Bot turn failed';
      const activeRunId = activeRunByThreadId.get(thread.id);
      if (activeRunId) {
        activeRunByThreadId.delete(thread.id);
        store.finishRun(activeRunId, {
          status: 'failed',
          error: message,
          finishedAt: nowMs,
        });
      } else {
        store.createRun({
          botId: bot.id,
          trigger: 'schedule',
          kind: 'llm_turn',
          status: 'failed',
          error: message,
          startedAt: nowMs,
          finishedAt: nowMs,
        });
      }

      const checkingFailurePatch =
        bot.status === 'checking'
          ? {
              status: 'blocked' as const,
              blockerJson: JSON.stringify({
                code: 'verification_failed',
                summary: message.slice(0, 240),
                fix: 'recheck',
              } satisfies BotBlocker),
              statusSummary: message.slice(0, 120),
              nextRunAt: null,
            }
          : {};

      // Failure records lastAttemptAt only; lastCheckedAt stays at the last real check.
      const updated =
        store.updateBot(
          bot.id,
          {
            lastAttemptAt: nowMs,
            ...(bot.status !== 'checking'
              ? { attentionSummary: 'Last check failed', attentionAt: nowMs }
              : {}),
            ...checkingFailurePatch,
          },
          nowMs,
        ) ?? bot;
      if (bot.status === 'checking') {
        notifyVerificationSettled(bot.id);
      }
      maybeAutoPauseRunaway(updated, nowMs, true);
      try {
        await notifier.notify(bot.pushEnabled, {
          botId: bot.id,
          botName: bot.name,
          threadId: bot.threadId,
          title: `${bot.name}: run failed`,
          body: message.slice(0, 180),
          urgent: true,
          dedupeKey: `thread-failed:${message.slice(0, 60)}`,
        });
      } catch (err) {
        bb.log.warn(`Notification dispatch failed on thread.failed for ${bot.id}: ${String(err)}`);
      }
      publishChanged(bot.id);
    });

    bb.events.on('thread.archived', ({ thread }) => {
      // Ignore intentional retirement during provider rotation so the bot is NOT auto-paused!
      if (retiringThreadIds.delete(thread.id)) {
        return;
      }
      const bot = store.getBotByThreadId(thread.id);
      if (!bot) return;
      liveActiveBotIds.delete(bot.id);
      pendingInteractionBotIds.delete(bot.id);
      activeRunByThreadId.delete(thread.id);
      store.updateBot(bot.id, { status: 'paused', nextRunAt: null }, nowFn());
      publishChanged(bot.id);
    });

    bb.events.on('thread.deleted', ({ thread }) => {
      if (retiringThreadIds.delete(thread.id)) {
        return;
      }
      const bot = store.getBotByThreadId(thread.id);
      if (!bot) return;
      liveActiveBotIds.delete(bot.id);
      pendingInteractionBotIds.delete(bot.id);
      activeRunByThreadId.delete(thread.id);
      store.updateBot(bot.id, { status: 'archived', threadId: null, nextRunAt: null }, nowFn());
      publishChanged(bot.id);
    });

    bb.events.on('interaction.pending', async ({ thread }) => {
      const bot = store.getBotByThreadId(thread.id);
      if (!bot) return;
      pendingInteractionBotIds.add(bot.id);
      try {
        await notifier.notify(bot.pushEnabled, {
          botId: bot.id,
          botName: bot.name,
          threadId: bot.threadId,
          title: `${bot.name}: needs your input`,
          body: 'Open the bot thread in BB to respond.',
          urgent: true,
          dedupeKey: `interaction:${thread.id}`,
        });
      } catch (err) {
        bb.log.warn(`Notification dispatch failed on interaction.pending for ${bot.id}: ${String(err)}`);
      }
      publishChanged(bot.id);
    });

    bb.events.on('experimental_thread.read', ({ thread }) => {
      const nowMs = nowFn();
      const bot = store.getBotByThreadId(thread.id);
      if (bot && store.clearBotAttention(bot.id, nowMs)) {
        publishChanged(bot.id);
      }
    });

    // --- Synchronous message.dispatch Guardrail Hook ---

    bb.experimental_hooks.on('message.dispatch', ctx => {
      const nowMs = nowFn();
      const targetBot = store.getBotByThreadId(ctx.thread.id);

      if (ctx.initiator === 'user') {
        if (targetBot && store.clearBotAttention(targetBot.id, nowMs)) {
          publishChanged(targetBot.id);
        }
        return { action: 'proceed' };
      }

      if (!targetBot) {
        return { action: 'proceed' };
      }

      if (ctx.initiator === 'agent' && (targetBot.status === 'paused' || targetBot.status === 'archived')) {
        return {
          action: 'reject',
          message: `Bot "${targetBot.name}" is ${targetBot.status}.`,
        };
      }

      if (
        ctx.initiator === 'agent' &&
        typeof ctx.senderThreadId === 'string' &&
        ctx.senderThreadId !== 'mixed'
      ) {
        const senderBot = store.getBotByThreadId(ctx.senderThreadId);
        if (senderBot) {
          const pairKey = [senderBot.id, targetBot.id].sort().join(':');
          const recent = (botToBotHistory.get(pairKey) ?? []).filter(
            ts => nowMs - ts < PING_PONG_WINDOW_MS,
          );
          if (recent.length >= PING_PONG_LIMIT) {
            botToBotHistory.set(pairKey, recent);
            return {
              action: 'reject',
              message: 'Bot-to-bot dispatch cap reached (max 3 messages per 10 minutes).',
            };
          }
          recent.push(nowMs);
          botToBotHistory.set(pairKey, recent);
        }
      }

      return { action: 'proceed' };
    });

    // --- Typed RPC Handlers ---

    const requireClientCaller = (
      ctx: { experimental_caller: { kind: string } },
      actionDescription: string,
    ) => {
      if (ctx.experimental_caller.kind !== 'client') {
        throw new experimental_PluginRpcRefusal({
          code: 'forbidden',
          message: `${actionDescription} can only be invoked by an interactive client.`,
        });
      }
    };

    const loadBotDetailBundle = async (botId: string) => {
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
        runs: store.listRuns(bot.id, 50).map(mapRunView),
        threads: store.listBotThreads(bot.id).map(mapThreadView),
        threadStatus,
        model: liveExec.model,
        reasoningLevel: liveExec.reasoningLevel,
      };
    };

    bb.rpc.register(rpcContract, {
      async bootstrap() {
        const [executor, notifSettings] = await Promise.all([
          listExecutorConnections(bb),
          getNotificationSettings(),
        ]);
        const nameMap = getExecutorConnectionNameMap(executor.connections);
        const bots = store
          .listBots({ includeArchived: false })
          .map(bot => buildBotSummary(bot, nameMap));
        const needsYouCount = bots.filter(b => b.needsYou).length;
        return {
          bots,
          needsYouCount,
          executorAvailable: executor.available,
          executorConnections: executor.connections,
          notifications: getNotificationStatus(notifSettings),
          defaultTimezone,
        };
      },

      async getBot({ botId }) {
        return loadBotDetailBundle(botId);
      },

      async getBotCard({ botId }) {
        const bot = store.getBot(botId);
        if (!bot) {
          return { bot: null };
        }
        const executor = await listExecutorConnections(bb);
        const nameMap = getExecutorConnectionNameMap(executor.connections);
        return { bot: await buildBotCard(bot, nameMap) };
      },

      async getBotDraft({ draftId }) {
        const draft = store.getDraft(draftId);
        return { draft: draft ? mapDraftView(draft) : null };
      },

      async listLinkedBots({ originThreadId }) {
        const executor = await listExecutorConnections(bb);
        const nameMap = getExecutorConnectionNameMap(executor.connections);
        const bots = store
          .listLinkedBots(originThreadId, { includeArchived: false })
          .map(bot => buildBotSummary(bot, nameMap));
        return {
          bots,
          needsYouCount: bots.filter(b => b.needsYou).length,
        };
      },

      async createBot(input, ctx) {
        requireClientCaller(ctx, 'Creating a bot');
        const created = await createAndSpawnBot(input);
        return { bot: created.summary };
      },

      async updateBot(input, ctx) {
        requireClientCaller(ctx, 'Updating a bot');
        const bot = await updateExistingBot(input);
        return { bot };
      },

      async setExecutor({ botId, executorChoice, recheck }, ctx) {
        requireClientCaller(ctx, 'Changing Executor account');
        const bot = await applyExecutorChange(botId, executorChoice, { recheck });
        return { bot };
      },

      async rotateProvider({ botId, providerId, model, reasoningLevel }, ctx) {
        requireClientCaller(ctx, 'Switching bot provider');
        const rotated = await rotator.rotateBotThread(botId, {
          providerId,
          model,
          reasoningLevel,
        });
        const executor = await listExecutorConnections(bb);
        const nameMap = getExecutorConnectionNameMap(executor.connections);
        return {
          bot: buildBotDetail(rotated.bot, nameMap),
          previousThreadId: rotated.previousThreadId,
          threadId: rotated.threadId,
          generation: rotated.generation,
        };
      },

      async setBotStatus({ botId, status }, ctx) {
        requireClientCaller(ctx, 'Changing bot status');
        const bot = await setStatus(botId, status);
        return { bot };
      },

      async markBotRead({ botId }, ctx) {
        requireClientCaller(ctx, 'Marking bot read');
        const bot = store.getBot(botId);
        if (!bot) {
          throw new experimental_PluginRpcRefusal({
            code: 'not_found',
            message: `Bot ${botId} not found.`,
          });
        }
        const nowMs = nowFn();
        if (store.clearBotAttention(bot.id, nowMs)) {
          publishChanged(bot.id);
        }
        return { ok: true as const };
      },

      async markBotUnread({ botId, summary }, ctx) {
        requireClientCaller(ctx, 'Marking bot unread');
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
        return { ok: true as const };
      },

      async runBotNow({ botId }, ctx) {
        requireClientCaller(ctx, 'Running a bot check');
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
        return runner.executeBotTick({
          botId,
          trigger: 'manual',
        });
      },

      async resetBotContext({ botId }, ctx) {
        requireClientCaller(ctx, 'Resetting bot context');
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
            message: err instanceof Error ? err.message : 'Unable to reset context while thread is busy.',
          });
        }
        publishChanged(bot.id);
        return { ok: true as const };
      },

      async recreateBotThread({ botId }, ctx) {
        requireClientCaller(ctx, 'Recreating a bot thread');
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
            // Thread could not be fetched; proceed with recreating it.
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
        await refreshExecutorInstructionContext(bot.id, executorChoice);
        const pluginSubmission = buildExecutorPluginSubmission(executorChoice);
        const environment = parseEnvironmentJson(bot.environmentJson);
        const nextGen = bot.threadGeneration + 1;
        const exec = await resolveSpawnExecution(bb, {
          projectId: bot.projectId,
          providerId: bot.providerId,
        });

        spawningBotGenerations.set(bot.id, nextGen);
        try {
          const thread = await bb.sdk.threads.spawn({
            projectId: bot.projectId,
            environment,
            input: [
              {
                type: 'text',
                text: buildBootstrapPrompt(bot),
                mentions: [],
                visibility: 'agent-only',
              },
            ],
            title: bot.name,
            providerId: exec.providerId,
            ...(exec.model ? { model: exec.model } : {}),
            ...(exec.reasoningLevel ? { reasoningLevel: exec.reasoningLevel } : {}),
            ...(exec.serviceTier ? { serviceTier: exec.serviceTier } : {}),
            permissionMode: exec.permissionMode,
            visibility: 'hidden',
            parentNotifications: 'off',
            pluginMetadata: { botId: bot.id, generation: nextGen, gen: nextGen },
            ...(pluginSubmission ? { pluginSubmission } : {}),
          });

          const nowMs = nowFn();
          const updated = store.updateBot(
            bot.id,
            {
              threadId: thread.id,
              threadGeneration: nextGen,
              providerId: exec.providerId,
              executorChoiceJson: JSON.stringify(executorChoice),
              status: 'checking',
              blockerJson: null,
              nextRunAt: null,
            },
            nowMs,
          )!;

          publishChanged(bot.id);
          wakeScheduler();
          return { bot: buildBotDetail(updated) };
        } finally {
          spawningBotGenerations.delete(bot.id);
        }
      },

      async deleteBot({ botId, archiveThread }, ctx) {
        requireClientCaller(ctx, 'Deleting a bot');
        const bot = store.getBot(botId);
        if (!bot) {
          throw new experimental_PluginRpcRefusal({
            code: 'not_found',
            message: `Bot ${botId} not found.`,
          });
        }

        if (bot.threadId && archiveThread !== false) {
          try {
            await bb.sdk.threads.stop({ threadId: bot.threadId });
          } catch {
            // Thread may already be idle or gone.
          }
          try {
            retiringThreadIds.add(bot.threadId);
            await bb.sdk.threads.archive({ threadId: bot.threadId });
          } catch {
            // Thread may already be archived or deleted.
          }
        }

        if (bot.threadId) {
          activeRunByThreadId.delete(bot.threadId);
        }
        executorInstructionContextByBotId.delete(bot.id);
        liveActiveBotIds.delete(bot.id);
        pendingInteractionBotIds.delete(bot.id);
        store.deleteBot(bot.id);
        publishChanged(bot.id);
        return { ok: true as const };
      },

      async listExecutorConnections() {
        const res = await listExecutorConnections(bb);
        return {
          available: res.available,
          connections: res.connections,
        };
      },

      async testNotify({ botId }, ctx) {
        requireClientCaller(ctx, 'Sending test notifications');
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
      },
    });

    // --- CLI Registration (`bb bots ...`) ---

    registerBotsCli(bb, {
      listBots: includeAll =>
        store.listBots({ includeArchived: includeAll }).map(bot => buildBotSummary(bot)),
      getBot: async botId => {
        try {
          const detail = await loadBotDetailBundle(botId);
          return {
            bot: detail.bot,
            runs: detail.runs,
            threads: detail.threads,
            model: detail.model,
            reasoningLevel: detail.reasoningLevel,
          };
        } catch (err) {
          throw new PluginCliError(err instanceof Error ? err.message : `Bot ${botId} not found.`, {
            code: 'not_found',
          });
        }
      },
      createBot: async input => (await createAndSpawnBot(input)).summary,
      updateBot: async (input: BotsCliUpdateInput) => {
        try {
          return await updateExistingBot(input);
        } catch (err) {
          throw new PluginCliError(err instanceof Error ? err.message : 'Failed to update bot.', {
            code: 'update_failed',
          });
        }
      },
      runBotNow: async botId => {
        const bot = store.getBot(botId);
        if (!bot) {
          throw new PluginCliError(`Bot ${botId} not found.`, { code: 'not_found' });
        }
        if (!bot.threadId) {
          throw new PluginCliError(`Bot "${bot.name}" has no active thread.`, {
            code: 'no_thread',
            hint: 'Recreate the thread in the BB Bots UI before running.',
          });
        }
        return runner.executeBotTick({ botId, trigger: 'manual' });
      },
      setBotStatus: async (botId, status) => {
        try {
          return await setStatus(botId, status);
        } catch (err) {
          throw new PluginCliError(err instanceof Error ? err.message : 'Failed to change status.', {
            code: 'status_failed',
          });
        }
      },
      testNotify: async ({ botId }) => {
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
      },
    });

    // --- Background Scheduler Service + 1-Minute Cron Sweep ---

    const sleepOrWake = (ms: number, signal: AbortSignal): Promise<void> => {
      if (signal.aborted) return Promise.resolve();
      return new Promise(resolve => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener('abort', finish);
          if (wakeWaiter === finish) {
            wakeWaiter = null;
          }
          resolve();
        };
        const timer = setTimeout(finish, ms);
        wakeWaiter = finish;
        signal.addEventListener('abort', finish, { once: true });
      });
    };

    bb.background.service('bot-scheduler', {
      async start(signal) {
        try {
          await hydrateExecutorInstructionContexts();
        } catch (err) {
          bb.log.warn(`Startup Executor context hydration failed: ${String(err)}`);
        }
        try {
          await runner.reconcileOnStartup();
        } catch (err) {
          bb.log.warn(`Startup reconciliation failed: ${String(err)}`);
        }
        while (!signal.aborted) {
          try {
            await runner.sweepDueBots(signal);
          } catch (err) {
            bb.log.warn(`Scheduler tick failed: ${String(err)}`);
          }
          if (signal.aborted) break;
          await sleepOrWake(pollIntervalMs, signal);
        }
      },
    });

    bb.background.schedule('bot-tick', '* * * * *', async () => {
      try {
        await runner.sweepDueBots();
      } catch (err) {
        bb.log.warn(`Scheduled bot-tick sweep failed: ${String(err)}`);
      }
    });
  };
}

export default createBotsPlugin();
