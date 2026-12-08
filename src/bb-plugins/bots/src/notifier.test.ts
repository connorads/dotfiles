import { describe, expect, it, vi } from 'vitest';
import { createNotificationDispatcher, getNotificationStatus } from './notifier.ts';
import type { NotificationSettings } from './types.ts';

function makeSettings(overrides: Partial<NotificationSettings> = {}): NotificationSettings {
  return {
    bbPushEnabled: true,
    quietHoursStart: '',
    quietHoursEnd: '',
    quietHoursTimezone: 'UTC',
    ...overrides,
  };
}

describe('notifier: BB push delivery, quiet-hours deferral, dedupe, and testNotify', () => {
  it('reports configured BB push and quiet-hours status', () => {
    const status = getNotificationStatus(
      makeSettings({ quietHoursStart: '22:00', quietHoursEnd: '07:30' }),
    );
    expect(status).toEqual({
      bbPushEnabled: true,
      quietHoursSummary: '22:00-07:30 (UTC)',
    });
  });

  it('delivers non-urgent alerts via native BB push-notifications', async () => {
    const sendBbPush = vi.fn(async () => ['mobile', 'desktop']);
    const dispatcher = createNotificationDispatcher({
      getSettings: async () => makeSettings(),
      sendBbPush,
      now: () => Date.UTC(2026, 2, 10, 12, 0, 0),
    });

    const outcome = await dispatcher.notify(true, {
      botId: 'bot_1',
      botName: 'Follow-up Watcher',
      threadId: 'thr_1',
      title: 'Follow-up Watcher: Draft ready',
      body: 'Follow-up draft ready for Acme Support Ticket #42.',
      urgent: false,
    });

    expect(outcome.policy).toEqual({
      allowed: true,
      reason: null,
      deferredUntil: null,
    });
    expect(outcome.delivered).toEqual(['bb']);
    expect(sendBbPush).toHaveBeenCalledWith({
      title: 'Follow-up Watcher: Draft ready',
      body: 'Follow-up draft ready for Acme Support Ticket #42.',
      threadId: 'thr_1',
    });
  });

  it('defers non-urgent alerts during quiet hours, lets urgent break through, and dedupes repeats', async () => {
    let nowMs = Date.UTC(2026, 2, 10, 23, 0, 0); // Inside 22:00-07:00 quiet hours
    const sendBbPush = vi.fn(async () => ['mobile']);

    const dispatcher = createNotificationDispatcher({
      getSettings: async () =>
        makeSettings({
          quietHoursStart: '22:00',
          quietHoursEnd: '07:00',
          quietHoursTimezone: 'UTC',
        }),
      sendBbPush,
      now: () => nowMs,
    });

    // pushEnabled=false -> suppressed.
    const disabled = await dispatcher.notify(false, {
      botId: 'bot_q',
      botName: 'Quiet',
      threadId: null,
      title: 'Alert',
      body: 'Body',
      urgent: true,
    });
    expect(disabled.suppressedReason).toBe('push_disabled');
    expect(disabled.policy.allowed).toBe(false);

    // Non-urgent during quiet hours -> deferred to 07:00 next morning.
    const deferred = await dispatcher.notify(true, {
      botId: 'bot_q',
      botName: 'Quiet',
      threadId: null,
      title: 'Summary',
      body: 'Body',
      urgent: false,
    });
    expect(deferred.suppressedReason).toBe('quiet_hours_deferred');
    expect(deferred.deferredUntil).toBe(Date.UTC(2026, 2, 11, 7, 0, 0));
    expect(sendBbPush).not.toHaveBeenCalled();

    // Urgent breaks quiet hours immediately.
    const urgentDuringQuiet = await dispatcher.notify(true, {
      botId: 'bot_q',
      botName: 'Quiet',
      threadId: null,
      title: 'Blocked',
      body: 'Access lost',
      urgent: true,
      dedupeKey: 'k1',
    });
    expect(urgentDuringQuiet.delivered).toEqual(['bb']);

    // Duplicate key within 15m is deduped.
    const dup = await dispatcher.notify(true, {
      botId: 'bot_q',
      botName: 'Quiet',
      threadId: null,
      title: 'Blocked',
      body: 'Access lost',
      urgent: true,
      dedupeKey: 'k1',
    });
    expect(dup.suppressedReason).toBe('deduped');

    // Move to 07:00 next day -> alert delivers.
    nowMs = Date.UTC(2026, 2, 11, 7, 0, 0);
    const deliveredAfterQuiet = await dispatcher.notify(true, {
      botId: 'bot_q',
      botName: 'Quiet',
      threadId: null,
      title: 'Summary',
      body: 'Body',
      urgent: false,
    });
    expect(deliveredAfterQuiet.delivered).toEqual(['bb']);
  });

  it('routes testNotify through the real policy + BB push path', async () => {
    let nowMs = Date.UTC(2026, 2, 10, 12, 0, 0);
    const sendBbPush = vi.fn(async () => ['desktop', 'mobile']);

    const dispatcher = createNotificationDispatcher({
      getSettings: async () =>
        makeSettings({
          quietHoursStart: '22:00',
          quietHoursEnd: '07:00',
          quietHoursTimezone: 'UTC',
        }),
      sendBbPush,
      now: () => nowMs,
    });

    const mutedTest = await dispatcher.testNotify({
      bot: { id: 'bot_muted', name: 'Muted', threadId: null, pushEnabled: false },
    });
    expect(mutedTest.policy.allowed).toBe(false);
    expect(mutedTest.policy.reason).toBe('push_disabled');
    expect(mutedTest.results).toEqual([]);

    const liveTest = await dispatcher.testNotify({
      bot: { id: 'bot_live', name: 'Live', threadId: 'thr_1', pushEnabled: true },
    });
    expect(liveTest.policy.allowed).toBe(true);
    expect(liveTest.delivered).toEqual(['bb']);
    expect(liveTest.results[0]?.status).toBe('sent');

    nowMs = Date.UTC(2026, 2, 10, 23, 0, 0);
    const quietTest = await dispatcher.testNotify({});
    expect(quietTest.policy.allowed).toBe(false);
    expect(quietTest.policy.reason).toBe('quiet_hours_deferred');
    expect(quietTest.policy.deferredUntil).toBe(Date.UTC(2026, 2, 11, 7, 0, 0));
  });
});
