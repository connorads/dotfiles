import {
  computeNextActiveWindowStart,
  formatLocalDayKey,
  getSystemTimezone,
  isValidTimezone,
  isWithinActiveHours,
} from './engine.ts';
import type { BotStore } from './store.ts';
import type {
  BotDeferredPush,
  NotificationChannel,
  NotificationChannelResult,
  NotificationDispatchResult,
  NotificationEvent,
  NotificationPolicyResult,
  NotificationSettings,
  NotificationStatus,
} from './types.ts';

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

export function toDeferredPushJson(
  outcome: NotificationDispatchResult,
  event: Pick<NotificationEvent, 'title' | 'body' | 'urgent'>,
): string | null {
  if (outcome.suppressedReason !== 'quiet_hours_deferred' || !outcome.deferredUntil) {
    return null;
  }
  const deferred: BotDeferredPush = {
    title: event.title,
    body: event.body,
    urgent: Boolean(event.urgent),
    deliverAfter: outcome.deferredUntil,
  };
  return JSON.stringify(deferred);
}

const DEDUPE_WINDOW_MS = 15 * 60_000;
const NORMAL_DAILY_CAP = 10;
const URGENT_DAILY_CAP = 25;

export interface NotificationDispatcherDeps {
  getSettings: () => Promise<NotificationSettings>;
  sendBbPush: (args: { title: string; body: string; threadId?: string }) => Promise<string[]>;
  now?: () => number;
  defaultTimezone?: string;
  logWarn?: (message: string) => void;
}

export function getNotificationStatus(settings: NotificationSettings): NotificationStatus {
  const quietHoursSummary =
    settings.quietHoursStart && settings.quietHoursEnd
      ? `${settings.quietHoursStart}-${settings.quietHoursEnd}${
          settings.quietHoursTimezone ? ` (${settings.quietHoursTimezone})` : ''
        }`
      : null;

  return {
    bbPushEnabled: settings.bbPushEnabled,
    quietHoursSummary,
  };
}

export interface NotifyOptions {
  bypassDedupe?: boolean;
  countTowardCap?: boolean;
}

export function createNotificationDispatcher(deps: NotificationDispatcherDeps) {
  const nowFn = deps.now ?? Date.now;
  const dedupeCache = new Map<string, number>();
  const dailyCounts = new Map<string, number>();

  const resolveTimezone = (settings: NotificationSettings): string => {
    if (settings.quietHoursTimezone && isValidTimezone(settings.quietHoursTimezone)) {
      return settings.quietHoursTimezone;
    }
    if (deps.defaultTimezone && isValidTimezone(deps.defaultTimezone)) {
      return deps.defaultTimezone;
    }
    return getSystemTimezone();
  };

  const isInQuietHours = (nowMs: number, settings: NotificationSettings): boolean => {
    if (!settings.quietHoursStart || !settings.quietHoursEnd) return false;
    const tz = resolveTimezone(settings);
    return isWithinActiveHours(nowMs, tz, settings.quietHoursStart, settings.quietHoursEnd);
  };

  const getDailyKey = (botId: string, nowMs: number, settings: NotificationSettings): string => {
    const tz = resolveTimezone(settings);
    return `${botId}:${formatLocalDayKey(nowMs, tz)}`;
  };

  const sendBb = async (
    settings: NotificationSettings,
    event: NotificationEvent,
  ): Promise<NotificationChannelResult> => {
    if (!settings.bbPushEnabled) {
      return { channel: 'bb', status: 'skipped', detail: 'BB push disabled in settings' };
    }
    try {
      const channels = await deps.sendBbPush({
        title: event.title.slice(0, 80),
        body: event.body.slice(0, 180),
        ...(event.threadId ? { threadId: event.threadId } : {}),
      });
      if (channels.length === 0) {
        return {
          channel: 'bb',
          status: 'skipped',
          detail: 'No active BB push channels registered',
        };
      }
      return {
        channel: 'bb',
        status: 'sent',
        detail: `Delivered via BB (${channels.join(', ')})`,
      };
    } catch (err) {
      const detail = err instanceof Error ? err.message : 'Request failed';
      deps.logWarn?.(`BB push delivery failed: ${detail}`);
      return { channel: 'bb', status: 'failed', detail };
    }
  };

  const pruneCaches = (nowMs: number, currentDaySuffix: string) => {
    if (dedupeCache.size > 200) {
      for (const [key, ts] of dedupeCache) {
        if (nowMs - ts >= DEDUPE_WINDOW_MS) {
          dedupeCache.delete(key);
        }
      }
    }
    if (dailyCounts.size > 200) {
      for (const key of dailyCounts.keys()) {
        if (!key.endsWith(`:${currentDaySuffix}`)) {
          dailyCounts.delete(key);
        }
      }
    }
  };

  const notify = async (
    pushEnabled: boolean,
    event: NotificationEvent,
    opts: NotifyOptions = {},
  ): Promise<NotificationDispatchResult> => {
    const nowMs = nowFn();

    if (!pushEnabled) {
      const policy: NotificationPolicyResult = {
        allowed: false,
        reason: 'push_disabled',
        deferredUntil: null,
      };
      return { policy, delivered: [], suppressedReason: 'push_disabled', deferredUntil: null, results: [] };
    }

    const settings = await deps.getSettings();
    const urgent = Boolean(event.urgent);

    if (!urgent && isInQuietHours(nowMs, settings)) {
      const tz = resolveTimezone(settings);
      const deliverAfter = computeNextActiveWindowStart(
        nowMs,
        tz,
        settings.quietHoursStart,
        settings.quietHoursEnd,
      );
      const policy: NotificationPolicyResult = {
        allowed: false,
        reason: 'quiet_hours_deferred',
        deferredUntil: deliverAfter,
      };
      return {
        policy,
        delivered: [],
        suppressedReason: 'quiet_hours_deferred',
        deferredUntil: deliverAfter,
        results: [],
      };
    }

    const dailyKey = getDailyKey(event.botId, nowMs, settings);
    const daySuffix = dailyKey.slice(dailyKey.lastIndexOf(':') + 1);
    pruneCaches(nowMs, daySuffix);
    const currentDailyCount = dailyCounts.get(dailyKey) ?? 0;
    const cap = urgent ? URGENT_DAILY_CAP : NORMAL_DAILY_CAP;
    if (opts.countTowardCap !== false && currentDailyCount >= cap) {
      const policy: NotificationPolicyResult = {
        allowed: false,
        reason: 'daily_cap_reached',
        deferredUntil: null,
      };
      return {
        policy,
        delivered: [],
        suppressedReason: 'daily_cap_reached',
        deferredUntil: null,
        results: [],
      };
    }

    if (!opts.bypassDedupe && event.dedupeKey) {
      const cacheKey = `${event.botId}:${event.dedupeKey}`;
      const previous = dedupeCache.get(cacheKey);
      if (previous !== undefined && nowMs - previous < DEDUPE_WINDOW_MS) {
        const policy: NotificationPolicyResult = {
          allowed: false,
          reason: 'deduped',
          deferredUntil: null,
        };
        return { policy, delivered: [], suppressedReason: 'deduped', deferredUntil: null, results: [] };
      }
      dedupeCache.set(cacheKey, nowMs);
    }

    const result = await sendBb(settings, event);
    const results: NotificationChannelResult[] = [result];
    const delivered: NotificationChannel[] = result.status === 'sent' ? ['bb'] : [];

    if (opts.countTowardCap !== false && delivered.length > 0) {
      dailyCounts.set(dailyKey, currentDailyCount + 1);
    }

    return {
      policy: { allowed: true, reason: null, deferredUntil: null },
      delivered,
      deferredUntil: null,
      results,
    };
  };

  const testNotify = async (args: {
    bot?: { id: string; name: string; threadId: string | null; pushEnabled?: boolean } | null;
  }): Promise<NotificationDispatchResult> => {
    const pushEnabled = args.bot?.pushEnabled ?? true;
    const event: NotificationEvent = {
      botId: args.bot?.id ?? 'test',
      botName: args.bot?.name ?? 'BB Bots',
      threadId: args.bot?.threadId ?? null,
      title: args.bot ? `${args.bot.name}: test alert` : 'BB Bots: test alert',
      body: 'BB Bots notification check succeeded.',
      urgent: false,
    };

    return notify(pushEnabled, event, {
      bypassDedupe: true,
      countTowardCap: false,
    });
  };

  const safeNotify = async (
    pushEnabled: boolean,
    event: NotificationEvent,
    opts?: NotifyOptions,
  ): Promise<NotificationDispatchResult | null> => {
    try {
      return await notify(pushEnabled, event, opts);
    } catch (err) {
      deps.logWarn?.(`Notification dispatch failed for bot ${event.botId}: ${String(err)}`);
      return null;
    }
  };

  const flushDeferredPushes = async (store: BotStore, nowMs: number): Promise<number> => {
    let changed = 0;
    for (const bot of store.listDeferredPushBots()) {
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

      const nextDeferredJson =
        outcome?.suppressedReason === 'quiet_hours_deferred' && outcome.deferredUntil
          ? JSON.stringify({ ...deferred, deliverAfter: outcome.deferredUntil } satisfies BotDeferredPush)
          : null;
      store.updateBot(bot.id, { deferredPushJson: nextDeferredJson }, nowMs);
      changed++;
    }
    return changed;
  };

  return {
    notify,
    safeNotify,
    testNotify,
    flushDeferredPushes,
  };
}

export type NotificationDispatcher = ReturnType<typeof createNotificationDispatcher>;
