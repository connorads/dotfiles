import {
  computeNextWakeAt,
  formatStatusHeadline,
  isValidTimezone,
  parseWakeupsJson,
  shouldAutoPauseRunaway,
  validateCron,
} from './engine.ts';
import type { UpdateBotRecordInput } from './store.ts';
import type {
  BotBlocker,
  BotRecord,
  BotRunStatus,
  BotRunTrigger,
} from './types.ts';

export type LifecycleEvent =
  | {
      type: 'report_ready';
      summary: string;
      headline?: string;
      sources?: readonly string[];
    }
  | {
      type: 'report_blocked';
      summary: string;
      headline?: string;
      blocker?: {
        code?: string;
        summary?: string;
        missing?: string[];
        fix?: BotBlocker['fix'];
      };
    }
  | {
      type: 'report_quiet';
      summary: string;
    }
  | {
      type: 'report_alert';
      summary: string;
      headline?: string;
      title?: string;
    }
  | {
      type: 'report_done';
      summary: string;
      headline?: string;
      title?: string;
    }
  | {
      type: 'thread_idle';
      existingRunTrigger: BotRunTrigger | null;
    }
  | {
      type: 'thread_failed';
      message: string;
    }
  | {
      type: 'runner_failed';
      message: string;
      trigger: BotRunTrigger;
      startedAt: number;
    }
  | {
      type: 'set_status';
      status: 'watching' | 'paused' | 'done' | 'archived';
    };

export interface LifecycleRunContext {
  activeRunId: string | null;
}

export type LifecycleRunAction =
  | { kind: 'none' }
  | {
      kind: 'finish';
      status: BotRunStatus;
      summary?: string | null;
      error?: string | null;
      onlyIfRunning?: boolean;
    }
  | {
      kind: 'create';
      trigger: BotRunTrigger;
      status: BotRunStatus;
      summary?: string | null;
      error?: string | null;
      startedAt?: number;
    };

export type LifecycleEffect =
  | 'settle_verification'
  | 'wake_scheduler'
  | 'mark_quiet_read';

export interface LifecycleDecision {
  ok: true;
  patch: UpdateBotRecordInput;
  run: LifecycleRunAction;
  effects: LifecycleEffect[];
  autoPausedRunaway?: boolean;
  resolvedBlocker?: BotBlocker;
  headline?: string;
}

export interface LifecycleRejection {
  ok: false;
  error: string;
}

export type LifecycleResult = LifecycleDecision | LifecycleRejection;

export type ScheduleValidationResult =
  | { ok: true; nextRunAt: number | null }
  | { ok: false; error: string };

export function validateSchedule(args: {
  cron: string | null;
  timezone: string;
  nowMs: number;
}): ScheduleValidationResult {
  if (!isValidTimezone(args.timezone)) {
    return {
      ok: false,
      error: `Invalid timezone "${args.timezone}". Use an IANA timezone such as Europe/London.`,
    };
  }
  if (!args.cron) {
    return { ok: true, nextRunAt: null };
  }
  const checked = validateCron(args.cron, args.timezone, args.nowMs);
  if (!checked.ok) {
    return { ok: false, error: checked.error };
  }
  return { ok: true, nextRunAt: checked.nextRunAt };
}

function applyRunawayUnreadCheck(
  bot: BotRecord,
  patch: UpdateBotRecordInput,
  hadFailure: boolean,
): { patch: UpdateBotRecordInput; autoPausedRunaway: boolean } {
  const effectiveStatus = patch.status ?? bot.status;
  if (effectiveStatus !== 'watching') {
    return { patch, autoPausedRunaway: false };
  }
  const effectiveAttentionAt =
    patch.attentionAt !== undefined ? patch.attentionAt : bot.attentionAt;
  const hasUnresolvedAttention = hadFailure || effectiveAttentionAt !== null;
  if (!hasUnresolvedAttention) {
    return { patch, autoPausedRunaway: false };
  }
  const nextUnread = bot.unreadRunCount + 1;
  if (shouldAutoPauseRunaway(nextUnread, true)) {
    return {
      patch: {
        ...patch,
        status: 'paused',
        nextRunAt: null,
        unreadRunCount: nextUnread,
        statusSummary: 'Paused while away (unread alerts waiting)',
      },
      autoPausedRunaway: true,
    };
  }
  return {
    patch: { ...patch, unreadRunCount: nextUnread },
    autoPausedRunaway: false,
  };
}

export function decideLifecycle(
  bot: BotRecord,
  event: LifecycleEvent,
  runCtx: LifecycleRunContext,
  nowMs: number,
): LifecycleResult {
  switch (event.type) {
    case 'report_ready': {
      if (bot.status === 'paused') {
        return {
          ok: false,
          error: 'Cannot reactivate a paused bot from a tool; the user must resume it.',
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
        event.sources && event.sources.length > 0
          ? `${event.summary} (verified: ${event.sources.join(', ')})`
          : event.summary;
      return {
        ok: true,
        patch: {
          status: 'watching',
          blockerJson: null,
          statusSummary: formatStatusHeadline(event.headline ?? event.summary, 120),
          lastCheckedAt: nowMs,
          lastAttemptAt: nowMs,
          busyRetryCount: 0,
          nextRunAt,
        },
        run: runCtx.activeRunId
          ? { kind: 'finish', status: 'done', summary: sourcesNote.slice(0, 500) }
          : { kind: 'create', trigger: 'manual', status: 'done', summary: sourcesNote.slice(0, 500) },
        effects: ['settle_verification', 'wake_scheduler'],
      };
    }

    case 'report_blocked': {
      const blocker: BotBlocker = event.blocker
        ? {
            code: event.blocker.code ?? 'access_blocked',
            summary: event.blocker.summary ?? event.summary,
            ...(event.blocker.missing && event.blocker.missing.length > 0
              ? { missing: event.blocker.missing }
              : {}),
            fix: event.blocker.fix ?? 'switch_account',
          }
        : {
            code: 'blocked',
            summary: event.summary,
            fix: 'open_chat',
          };
      return {
        ok: true,
        patch: {
          status: 'blocked',
          blockerJson: JSON.stringify(blocker),
          statusSummary: formatStatusHeadline(event.headline ?? blocker.summary, 120),
          lastAttemptAt: nowMs,
          busyRetryCount: 0,
          nextRunAt: null,
        },
        run: runCtx.activeRunId
          ? { kind: 'finish', status: 'failed', summary: event.summary, error: blocker.summary }
          : {
              kind: 'create',
              trigger: 'manual',
              status: 'failed',
              summary: event.summary,
              error: blocker.summary,
            },
        effects: ['settle_verification'],
        resolvedBlocker: blocker,
      };
    }

    case 'report_quiet': {
      if (bot.status === 'checking') {
        return {
          ok: false,
          error:
            'Cannot report outcome "quiet" while verifying initial access (status is "checking"). Verify your sources and call bot_report with outcome "ready" or "blocked" first.',
        };
      }
      return {
        ok: true,
        patch: {
          lastCheckedAt: nowMs,
          lastAttemptAt: nowMs,
          busyRetryCount: 0,
        },
        run: runCtx.activeRunId
          ? { kind: 'finish', status: 'nothing_to_do', summary: event.summary }
          : { kind: 'none' },
        effects: bot.attentionAt === null ? ['mark_quiet_read'] : [],
      };
    }

    case 'report_done': {
      if (bot.status === 'paused') {
        return {
          ok: false,
          error: 'Cannot complete a paused bot from a tool; the user must resume or close it.',
        };
      }
      const doneTitle = event.title ?? 'Completed';
      const headline = formatStatusHeadline(event.headline ?? event.summary, 120);
      return {
        ok: true,
        patch: {
          status: 'done',
          blockerJson: null,
          statusSummary: headline,
          attentionSummary: formatStatusHeadline(event.headline ?? doneTitle, 100),
          attentionAt: nowMs,
          wakeupsJson: '[]',
          nextRunAt: null,
          lastCheckedAt: nowMs,
          lastAttemptAt: nowMs,
          busyRetryCount: 0,
        },
        run: runCtx.activeRunId
          ? { kind: 'finish', status: 'done', summary: event.summary }
          : { kind: 'create', trigger: 'manual', status: 'done', summary: event.summary },
        effects: ['settle_verification', 'wake_scheduler'],
        headline,
      };
    }

    case 'report_alert': {
      const headline = formatStatusHeadline(event.headline ?? event.title ?? event.summary, 100);
      return {
        ok: true,
        patch: {
          attentionSummary: headline,
          attentionAt: nowMs,
          ...(bot.status !== 'checking'
            ? {
                statusSummary: formatStatusHeadline(event.headline ?? event.summary, 120),
                lastCheckedAt: nowMs,
                lastAttemptAt: nowMs,
                busyRetryCount: 0,
              }
            : {}),
        },
        run: runCtx.activeRunId
          ? { kind: 'finish', status: 'done', summary: event.summary }
          : { kind: 'none' },
        effects: [],
        headline,
      };
    }

    case 'thread_idle': {
      if (bot.status === 'checking') {
        const blocker: BotBlocker = {
          code: 'unverified_setup',
          summary: 'Bot finished initial check without verifying access via bot_report(ready).',
          fix: 'recheck',
        };
        return {
          ok: true,
          patch: {
            status: 'blocked',
            blockerJson: JSON.stringify(blocker),
            statusSummary: 'Setup unverified - access not confirmed',
            lastAttemptAt: nowMs,
            busyRetryCount: 0,
            nextRunAt: null,
          },
          run: runCtx.activeRunId
            ? {
                kind: 'finish',
                status: 'failed',
                error: blocker.summary,
                onlyIfRunning: true,
              }
            : { kind: 'none' },
          effects: ['settle_verification'],
          resolvedBlocker: blocker,
        };
      }

      const basePatch: UpdateBotRecordInput = {
        ...(bot.status !== 'blocked' ? { lastCheckedAt: nowMs } : {}),
        lastAttemptAt: nowMs,
        busyRetryCount: 0,
      };
      const runAction: LifecycleRunAction = runCtx.activeRunId
        ? { kind: 'finish', status: 'done', onlyIfRunning: true }
        : { kind: 'none' };

      const isUnattended =
        runCtx.activeRunId !== null &&
        event.existingRunTrigger !== null &&
        event.existingRunTrigger !== 'manual';
      if (!isUnattended) {
        return { ok: true, patch: basePatch, run: runAction, effects: [] };
      }

      const runaway = applyRunawayUnreadCheck(bot, basePatch, false);
      return {
        ok: true,
        patch: runaway.patch,
        run: runAction,
        effects: [],
        autoPausedRunaway: runaway.autoPausedRunaway,
      };
    }

    case 'thread_failed': {
      const basePatch: UpdateBotRecordInput =
        bot.status === 'checking'
          ? {
              status: 'blocked',
              blockerJson: JSON.stringify({
                code: 'verification_failed',
                summary: event.message.slice(0, 240),
                fix: 'recheck',
              } satisfies BotBlocker),
              statusSummary: event.message.slice(0, 120),
              lastAttemptAt: nowMs,
              nextRunAt: null,
            }
          : {
              lastAttemptAt: nowMs,
              attentionSummary: 'Last check failed',
              attentionAt: nowMs,
            };

      const runaway = applyRunawayUnreadCheck(bot, basePatch, true);
      return {
        ok: true,
        patch: runaway.patch,
        run: runCtx.activeRunId
          ? { kind: 'finish', status: 'failed', error: event.message }
          : { kind: 'none' },
        effects: bot.status === 'checking' ? ['settle_verification'] : [],
        autoPausedRunaway: runaway.autoPausedRunaway,
      };
    }

    case 'runner_failed': {
      const basePatch: UpdateBotRecordInput = {
        lastAttemptAt: nowMs,
        attentionSummary: 'Last check failed',
        attentionAt: nowMs,
      };
      const runaway = applyRunawayUnreadCheck(bot, basePatch, true);
      return {
        ok: true,
        patch: runaway.patch,
        run: runCtx.activeRunId
          ? { kind: 'finish', status: 'failed', error: event.message }
          : {
              kind: 'create',
              trigger: event.trigger,
              status: 'failed',
              error: event.message,
              startedAt: event.startedAt,
            },
        effects: [],
        autoPausedRunaway: runaway.autoPausedRunaway,
      };
    }

    case 'set_status': {
      const wakeups = parseWakeupsJson(bot.wakeupsJson);
      const nextRunAt = computeNextWakeAt({
        status: event.status,
        cron: bot.cron,
        timezone: bot.timezone,
        wakeups,
        nowMs,
      });
      return {
        ok: true,
        patch: {
          status: event.status,
          nextRunAt,
          ...(event.status === 'watching'
            ? {
                unreadRunCount: 0,
                busyRetryCount: 0,
                blockerJson: null,
                attentionSummary: null,
                attentionAt: null,
                deferredPushJson: null,
              }
            : {}),
        },
        run: { kind: 'none' },
        effects: event.status === 'watching' ? ['wake_scheduler'] : [],
      };
    }
  }
}
