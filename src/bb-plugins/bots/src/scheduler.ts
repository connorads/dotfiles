import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { buildTickPrompt, type BotThreads } from './bot-threads.ts';
import { evaluateBotDue, evaluateBusyRetry, parseWakeupsJson } from './engine.ts';
import type { NotificationDispatcher } from './notifier.ts';
import type { BotStore } from './store.ts';
import type { BotRecord, BotRunTrigger, BotWakeup } from './types.ts';

const DEFAULT_SCHEDULER_POLL_MS = 15_000;

export interface TickResult {
  runId: string | null;
  outcome: 'dispatched' | 'failed' | 'skipped_busy' | 'busy';
}

export interface RunnerFailureArgs {
  bot: BotRecord;
  activeRunId: string | null;
  trigger: BotRunTrigger;
  startedAt: number;
  message: string;
  dedupePrefix: string;
  nowMs: number;
}

export interface BotSchedulerDeps {
  bb: BbPluginApi;
  store: BotStore;
  notifier: NotificationDispatcher;
  threads: BotThreads;
  onRunnerFailed: (args: RunnerFailureArgs) => Promise<string | null>;
  onReviewDue: (args: { bot: BotRecord; nowMs: number }) => Promise<void>;
  publishChanged: (botId?: string) => void;
  pollIntervalMs?: number;
  now?: () => number;
}

export function createBotScheduler(deps: BotSchedulerDeps) {
  const { bb, store, notifier, threads, publishChanged } = deps;
  const nowFn = deps.now ?? Date.now;
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_SCHEDULER_POLL_MS;
  let wakeWaiter: (() => void) | null = null;

  const wake = () => {
    const fn = wakeWaiter;
    wakeWaiter = null;
    fn?.();
  };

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

  const executeBotTick = async (args: {
    botId: string;
    trigger: BotRunTrigger;
    dueWakeups?: readonly BotWakeup[];
    signal?: AbortSignal;
  }): Promise<TickResult> => {
    if (!threads.tryAcquireRunLock(args.botId)) {
      return { runId: null, outcome: 'busy' };
    }

    const bot = store.getBot(args.botId);
    if (!bot || !bot.threadId) {
      threads.releaseRunLock(args.botId);
      return { runId: null, outcome: 'busy' };
    }

    const startedAt = nowFn();

    try {
      let thread: Awaited<ReturnType<BbPluginApi['sdk']['threads']['get']>>;
      try {
        thread = await bb.sdk.threads.get({ threadId: bot.threadId });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const runId = await deps.onRunnerFailed({
          bot,
          activeRunId: null,
          trigger: args.trigger,
          startedAt,
          message: `Thread unavailable: ${message}`,
          dedupePrefix: 'thread-get-failed',
          nowMs: nowFn(),
        });
        return { runId, outcome: 'failed' };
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
        publishChanged(bot.id);
        return { runId: run.id, outcome: 'skipped_busy' };
      }

      const run = store.createRun({
        botId: bot.id,
        trigger: args.trigger,
        kind: 'llm_turn',
        status: 'running',
        startedAt,
      });
      threads.setActiveRun(bot.threadId, run.id);

      const prompt = buildTickPrompt(bot, args.trigger, args.dueWakeups);

      try {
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
        threads.clearActiveRun(bot.threadId);
        const message = err instanceof Error ? err.message : String(err);
        const runId = await deps.onRunnerFailed({
          bot,
          activeRunId: run.id,
          trigger: args.trigger,
          startedAt,
          message,
          dedupePrefix: 'send-failed',
          nowMs: nowFn(),
        });
        return { runId: runId ?? run.id, outcome: 'failed' };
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
      publishChanged(bot.id);
      return { runId: run.id, outcome: 'dispatched' };
    } finally {
      threads.releaseRunLock(bot.id);
    }
  };

  const sweepDueBots = async (signal?: AbortSignal): Promise<void> => {
    const nowMs = nowFn();

    const pushesDispatched = await notifier.flushDeferredPushes(store, nowMs);
    if (pushesDispatched > 0) {
      publishChanged();
    }

    for (const bot of store.listReviewDueBots(nowMs)) {
      if (signal?.aborted) break;
      try {
        await deps.onReviewDue({ bot, nowMs });
      } catch (err) {
        bb.log.warn(`Review check-in failed for bot ${bot.id}: ${String(err)}`);
      }
    }

    const dueBots = store.listDueBots(nowMs);
    for (const bot of dueBots) {
      if (signal?.aborted) break;
      try {
        const evaluation = evaluateBotDue(bot, nowMs);
        if (!evaluation.due) {
          continue;
        }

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
          threads.setActiveRun(bot.threadId, run.id);
        }
      } catch {
        store.finishRun(run.id, {
          status: 'ran',
          summary: 'Thread unreachable on startup',
          finishedAt: nowMs,
        });
      }
    }

    await notifier.flushDeferredPushes(store, nowMs);
  };

  const registerBackgroundService = (
    onReady?: (controls: { sweepDueBots: () => Promise<void> }) => void,
  ): void => {
    bb.background.service('bot-scheduler', {
      async start(signal) {
        try {
          await threads.hydrateExecutorContexts();
        } catch (err) {
          bb.log.warn(`Startup Executor context hydration failed: ${String(err)}`);
        }
        try {
          await reconcileOnStartup();
        } catch (err) {
          bb.log.warn(`Startup reconciliation failed: ${String(err)}`);
        }
        while (!signal.aborted) {
          try {
            await sweepDueBots(signal);
          } catch (err) {
            bb.log.warn(`Scheduler tick failed: ${String(err)}`);
          }
          if (signal.aborted) break;
          await sleepOrWake(pollIntervalMs, signal);
        }
      },
    });

    onReady?.({ sweepDueBots: () => sweepDueBots() });
  };

  return {
    wake,
    executeBotTick,
    sweepDueBots,
    reconcileOnStartup,
    registerBackgroundService,
  };
}

export type BotScheduler = ReturnType<typeof createBotScheduler>;
