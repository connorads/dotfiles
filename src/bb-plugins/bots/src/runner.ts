import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { PROVISIONAL_BOT_NAME } from './constants.ts';
import { evaluateBotDue, evaluateBusyRetry, parseWakeupsJson } from './engine.ts';
import type { NotificationDispatcher } from './notifier.ts';
import type { BotStore } from './store.ts';
import type {
  BotDeferredPush,
  BotRecord,
  BotRunTrigger,
  BotWakeup,
} from './types.ts';

export interface BuildBotInstructionsOptions {
  executorContext?: string | null;
}

export function buildBotInstructions(
  bot: BotRecord,
  options: BuildBotInstructionsOptions = {},
): string {
  const lines: string[] = [
    `You are "${bot.name}", a calm, persistent BB bot.`,
    '',
    'Tools and operating rules:',
    '- Use `bot_report` to report check outcomes:',
    '  - `outcome: "ready"`: call once you have verified access to your required sources (transitions checking -> watching).',
    '  - `outcome: "blocked"`: call with a structured `blocker` when a source, app, or sign-in is missing or broken.',
    '  - `outcome: "quiet"`: call on routine watching checks when nothing needs the user (marks thread read, zero push). Rejected while status is `checking`.',
    '  - `outcome: "alert"`: call when something needs the user, optionally including `draft` Markdown, a `link`, and a concise `headline`. When `bot_report` returns a `directive` (`::bot-draft{id="..."}`), emit that directive verbatim on its own line in your reply so the user sees one inline copyable draft card (do not paste the draft text a second time).',
    '  - `outcome: "done"`: call when this bot\'s finite job or stop condition is complete (stops future runs and notifies the user with a Reopen option).',
    '- Use `bot_remember` on any turn to persist structured memory (`state`), a crisp 1-line `statusSummary`, or one-shot deadline wakeups (`wakeAt`, `wakeLabel`, `clearWakeups`).',
    '- Use `bot_configure` ONLY on human-initiated chat turns (never on unattended scheduled ticks) to update `name`, `agreement`, `scheduleCron`, `timezone`, or `wakeups`.',
    '- Never execute irreversible external actions (sending emails, charging cards, posting messages, deleting records). Draft the message via `bot_report({ outcome: "alert", draft, link })` and emit its `::bot-draft` directive so the user sends it themselves.',
    '- Keep responses concise and concrete.',
  ];

  if (options.executorContext) {
    lines.push('', options.executorContext);
  }

  const isProvisional =
    bot.name.trim().toLowerCase() === PROVISIONAL_BOT_NAME.toLowerCase() ||
    bot.agreement.trim().length === 0;
  if (isProvisional) {
    lines.push(
      '',
      'Initial setup (Turn 1):',
      '- Based on the user\'s prompt, call `bot_configure` to set a concise 2-5 word `name`, clear `agreement`, and 5-field `scheduleCron` (plus `timezone` or `wakeups` when appropriate).',
    );
  }

  if (bot.status === 'checking') {
    lines.push(
      '',
      'Verification required (status: checking):',
      '- Before reporting healthy, verify you can read the specific sources named in your agreement.',
      '- Call `bot_report({ outcome: "ready", summary, sources })` once verified, or `bot_report({ outcome: "blocked", summary, blocker: { code, summary, missing, fix } })` if access is missing.',
      '- Do NOT call `bot_report({ outcome: "quiet" })` while checking; ending this turn without `ready` or `blocked` will mark you blocked.',
    );
  }

  if (bot.agreement.trim()) {
    lines.push('', 'Agreement:', bot.agreement.trim());
  }

  if (bot.stateJson && bot.stateJson !== '{}') {
    lines.push('', 'Current structured memory (JSON):', bot.stateJson);
  }

  return lines.join('\n').slice(0, 32_000);
}

export function buildBootstrapPrompt(bot: BotRecord): string {
  return [
    `Bot "${bot.name}" has been created and is in verification (checking).`,
    'Verify access to your required sources and call `bot_report({ outcome: "ready", summary, sources })` if ready or `bot_report({ outcome: "blocked", summary, blocker })` if access is missing.',
  ].join(' ');
}

export function buildVerificationPrompt(bot: BotRecord, reason: string): string {
  return [
    `Access check requested for bot "${bot.name}": ${reason}.`,
    'Verify you can read your required sources now, then call `bot_report({ outcome: "ready", summary, sources })` or `bot_report({ outcome: "blocked", summary, blocker })`.',
  ].join(' ');
}

export function buildTickPrompt(
  bot: BotRecord,
  trigger: BotRunTrigger,
  dueWakeups: readonly BotWakeup[] = [],
): string {
  const lines: string[] = [
    `Scheduled check (${trigger}) for bot "${bot.name}".`,
    'Follow your agreement. Call `bot_report({ outcome: "quiet", summary })` if nothing requires action, `bot_report({ outcome: "alert", summary, draft?, link? })` if something needs the user, or `bot_report({ outcome: "blocked", summary, blocker })` if access broke.',
    'Note: this is an unattended scheduled tick; `bot_configure` is disabled. Use `bot_remember` to update memory or deadline wakeups.',
  ];
  if (dueWakeups.length > 0) {
    const labels = dueWakeups.map(w => w.label.trim() || w.id).join(', ');
    lines.push(`Due wakeup(s): ${labels}. Evaluate these deadlines even if external sources have not changed.`);
  }
  return lines.join('\n');
}

export interface TickResult {
  runId: string | null;
  outcome: 'dispatched' | 'failed' | 'skipped_busy' | 'busy';
}

export interface BotRunnerDeps {
  bb: BbPluginApi;
  store: BotStore;
  notifier: NotificationDispatcher;
  activeRunByThreadId: Map<string, string>;
  runningBotIds: Set<string>;
  publishChanged: (botId?: string) => void;
  now?: () => number;
}

function parseDeferredPush(raw: string | null): BotDeferredPush | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<BotDeferredPush>;
    if (
      typeof parsed.title === 'string' &&
      typeof parsed.body === 'string' &&
      typeof parsed.deliverAfter === 'number' &&
      Number.isFinite(parsed.deliverAfter)
    ) {
      return {
        title: parsed.title,
        body: parsed.body,
        urgent: Boolean(parsed.urgent),
        deliverAfter: parsed.deliverAfter,
      };
    }
  } catch {
    // Ignore malformed JSON.
  }
  return null;
}

export function createBotRunner(deps: BotRunnerDeps) {
  const { bb, store, notifier, activeRunByThreadId, runningBotIds } = deps;
  const nowFn = deps.now ?? Date.now;

  const safeNotify = async (
    pushEnabled: boolean,
    event: Parameters<NotificationDispatcher['notify']>[1],
  ): Promise<Awaited<ReturnType<NotificationDispatcher['notify']>> | null> => {
    try {
      return await notifier.notify(pushEnabled, event);
    } catch (err) {
      bb.log.warn(`Notification dispatch failed for bot ${event.botId}: ${String(err)}`);
      return null;
    }
  };

  const dispatchDeferredPushes = async (nowMs: number): Promise<number> => {
    let changed = 0;
    const botsWithDeferred = store.listDeferredPushBots();
    for (const bot of botsWithDeferred) {
      const deferred = parseDeferredPush(bot.deferredPushJson);
      if (!deferred) {
        store.updateBot(bot.id, { deferredPushJson: null }, nowMs);
        changed++;
        continue;
      }
      if (deferred.deliverAfter > nowMs) continue;

      const outcome = await safeNotify(bot.pushEnabled, {
        botId: bot.id,
        botName: bot.name,
        threadId: bot.threadId,
        title: deferred.title,
        body: deferred.body,
        urgent: deferred.urgent,
        dedupeKey: `deferred-push:${bot.id}:${deferred.deliverAfter}`,
      });

      if (outcome?.suppressedReason === 'quiet_hours_deferred' && outcome.deferredUntil) {
        const nextDeferred: BotDeferredPush = {
          ...deferred,
          deliverAfter: outcome.deferredUntil,
        };
        store.updateBot(bot.id, { deferredPushJson: JSON.stringify(nextDeferred) }, nowMs);
      } else {
        store.updateBot(bot.id, { deferredPushJson: null }, nowMs);
      }
      changed++;
    }
    return changed;
  };

  const executeBotTick = async (args: {
    botId: string;
    trigger: BotRunTrigger;
    dueWakeups?: readonly BotWakeup[];
    signal?: AbortSignal;
  }): Promise<TickResult> => {
    if (runningBotIds.has(args.botId)) {
      return { runId: null, outcome: 'busy' };
    }

    const bot = store.getBot(args.botId);
    if (!bot || !bot.threadId) {
      return { runId: null, outcome: 'busy' };
    }

    runningBotIds.add(bot.id);
    const startedAt = nowFn();

    try {
      let thread: Awaited<ReturnType<BbPluginApi['sdk']['threads']['get']>>;
      try {
        thread = await bb.sdk.threads.get({ threadId: bot.threadId });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const failedAt = nowFn();
        const run = store.createRun({
          botId: bot.id,
          trigger: args.trigger,
          kind: 'llm_turn',
          status: 'failed',
          error: `Thread unavailable: ${message}`,
          startedAt,
          finishedAt: failedAt,
        });
        store.updateBot(
          bot.id,
          {
            lastAttemptAt: failedAt,
            attentionSummary: 'Last check failed',
            attentionAt: failedAt,
          },
          failedAt,
        );
        await safeNotify(bot.pushEnabled, {
          botId: bot.id,
          botName: bot.name,
          threadId: bot.threadId,
          title: `${bot.name}: check failed`,
          body: message.slice(0, 180),
          urgent: true,
          dedupeKey: `thread-get-failed:${message.slice(0, 60)}`,
        });
        deps.publishChanged(bot.id);
        return { runId: run.id, outcome: 'failed' };
      }

      if (
        thread.status === 'active' ||
        thread.status === 'starting' ||
        thread.status === 'stopping'
      ) {
        const finishedAt = nowFn();
        const run = store.createRun({
          botId: bot.id,
          trigger: args.trigger,
          kind: 'llm_turn',
          status: 'skipped_busy',
          summary: 'Skipped (thread busy)',
          startedAt,
          finishedAt,
        });
        const retry = evaluateBusyRetry(bot.busyRetryCount, finishedAt);
        if (retry.shouldRetry) {
          const scheduledRetryAt =
            bot.nextRunAt !== null ? Math.min(bot.nextRunAt, retry.retryAt) : retry.retryAt;
          store.updateBot(
            bot.id,
            {
              lastAttemptAt: finishedAt,
              busyRetryCount: retry.nextRetryCount,
              ...(bot.status === 'watching' ? { nextRunAt: scheduledRetryAt } : {}),
            },
            finishedAt,
          );
        } else {
          store.updateBot(
            bot.id,
            {
              lastAttemptAt: finishedAt,
              busyRetryCount: 0,
            },
            finishedAt,
          );
        }
        deps.publishChanged(bot.id);
        return { runId: run.id, outcome: 'skipped_busy' };
      }

      const run = store.createRun({
        botId: bot.id,
        trigger: args.trigger,
        kind: 'llm_turn',
        status: 'running',
        startedAt,
      });
      activeRunByThreadId.set(bot.threadId, run.id);

      const prompt = buildTickPrompt(bot, args.trigger, args.dueWakeups);

      try {
        // The BB thread owns model, reasoning level, service tier, and permission mode.
        await bb.sdk.threads.send({
          threadId: bot.threadId,
          mode: 'queue-if-active',
          input: [
            {
              type: 'text',
              text: prompt,
              mentions: [],
              visibility: 'agent-only',
            },
          ],
        });
      } catch (err) {
        activeRunByThreadId.delete(bot.threadId);
        const message = err instanceof Error ? err.message : String(err);
        const failedAt = nowFn();
        store.finishRun(run.id, {
          status: 'failed',
          error: message,
          finishedAt: failedAt,
        });
        store.updateBot(
          bot.id,
          {
            lastAttemptAt: failedAt,
            attentionSummary: 'Last check failed',
            attentionAt: failedAt,
          },
          failedAt,
        );
        await safeNotify(bot.pushEnabled, {
          botId: bot.id,
          botName: bot.name,
          threadId: bot.threadId,
          title: `${bot.name}: check failed`,
          body: message.slice(0, 180),
          urgent: true,
          dedupeKey: `send-failed:${message.slice(0, 60)}`,
        });
        deps.publishChanged(bot.id);
        return { runId: run.id, outcome: 'failed' };
      }

      const sentAt = nowFn();
      const consumedWakeupIds =
        args.dueWakeups && args.dueWakeups.length > 0
          ? new Set(args.dueWakeups.map(w => w.id))
          : null;
      const latestBot = consumedWakeupIds ? (store.getBot(bot.id) ?? bot) : bot;
      const remainingWakeups = consumedWakeupIds
        ? parseWakeupsJson(latestBot.wakeupsJson).filter(w => !consumedWakeupIds.has(w.id))
        : null;
      store.updateBot(
        bot.id,
        {
          lastAttemptAt: sentAt,
          busyRetryCount: 0,
          ...(remainingWakeups !== null ? { wakeupsJson: JSON.stringify(remainingWakeups) } : {}),
        },
        sentAt,
      );
      deps.publishChanged(bot.id);
      return { runId: run.id, outcome: 'dispatched' };
    } finally {
      runningBotIds.delete(bot.id);
    }
  };

  const sweepDueBots = async (signal?: AbortSignal): Promise<void> => {
    const nowMs = nowFn();

    const pushesDispatched = await dispatchDeferredPushes(nowMs);
    if (pushesDispatched > 0) {
      deps.publishChanged();
    }

    const dueBots = store.listDueBots(nowMs);
    for (const bot of dueBots) {
      if (signal?.aborted) break;
      try {
        const evaluation = evaluateBotDue(bot, nowMs);
        if (!evaluation.due) {
          continue;
        }

        // CAS next_run_at before any async I/O so reloads or concurrent sweeps cannot double-fire.
        const claimed = store.advanceNextRunAt(bot.id, bot.nextRunAt, evaluation.nextRunAt, nowMs);
        if (!claimed) continue;

        await executeBotTick({
          botId: bot.id,
          trigger: evaluation.trigger,
          dueWakeups: evaluation.dueWakeups,
          signal,
        });
      } catch (err) {
        bb.log.warn(`Scheduler sweep failed for bot ${bot.id}: ${String(err)}`);
      }
    }
  };

  const reconcileOnStartup = async (): Promise<void> => {
    const nowMs = nowFn();
    const orphanedRuns = store.listRunningRuns();

    for (const run of orphanedRuns) {
      const bot = store.getBot(run.botId);
      if (!bot || !bot.threadId) {
        store.finishRun(run.id, {
          status: 'ran',
          summary: 'Settled on startup (thread missing)',
          finishedAt: nowMs,
        });
        continue;
      }

      try {
        const thread = await bb.sdk.threads.get({ threadId: bot.threadId });
        if (thread.deletedAt) {
          store.finishRun(run.id, {
            status: 'ran',
            summary: 'Thread deleted',
            finishedAt: nowMs,
          });
          store.updateBot(bot.id, { status: 'archived', threadId: null, nextRunAt: null }, nowMs);
        } else if (thread.status === 'idle') {
          store.finishRun(run.id, {
            status: 'ran',
            summary: 'Completed while plugin was reloading',
            finishedAt: nowMs,
          });
        } else if (thread.status === 'error') {
          store.finishRun(run.id, {
            status: 'failed',
            error: 'Thread entered error state while plugin was unloaded',
            finishedAt: nowMs,
          });
        } else {
          activeRunByThreadId.set(bot.threadId, run.id);
        }
      } catch {
        store.finishRun(run.id, {
          status: 'ran',
          summary: 'Thread unreachable on startup',
          finishedAt: nowMs,
        });
      }
    }

    await dispatchDeferredPushes(nowMs);
  };

  return {
    executeBotTick,
    sweepDueBots,
    reconcileOnStartup,
    dispatchDeferredPushes,
  };
}

export type BotRunner = ReturnType<typeof createBotRunner>;
