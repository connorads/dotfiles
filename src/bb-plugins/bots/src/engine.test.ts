import { describe, expect, it } from 'vitest';
import {
  BUSY_RETRY_DELAY_MS,
  MAX_BUSY_RETRIES,
  RUNAWAY_UNREAD_LIMIT,
  computeNextActiveWindowStart,
  computeNextRunAt,
  computeNextWakeAt,
  evaluateBotDue,
  evaluateBusyRetry,
  formatLocalDayKey,
  formatScheduleLabel,
  formatStatusHeadline,
  isWithinActiveHours,
  shouldAutoPauseRunaway,
  validateCron,
} from './engine.ts';

describe('engine: cron & timezone validation', () => {
  it('validates 5-field cron with IANA timezone', () => {
    const now = Date.UTC(2026, 2, 10, 8, 15, 0);
    const res = validateCron('*/30 * * * *', 'Europe/London', now);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.nextRunAt).toBe(Date.UTC(2026, 2, 10, 8, 30, 0));
    }
  });

  it('rejects 6-field cron and invalid timezone', () => {
    expect(validateCron('* * * * * *', 'UTC').ok).toBe(false);
    expect(validateCron('*/15 * * * *', 'Not/A_Zone').ok).toBe(false);
  });

  it('computes next run strictly after nowMs', () => {
    const exact = Date.UTC(2026, 2, 10, 9, 0, 0);
    expect(computeNextRunAt('0 9 * * *', 'UTC', exact)).toBe(Date.UTC(2026, 2, 11, 9, 0, 0));
  });
});

describe('engine: active hours & quiet-hours deferral end (DST-safe)', () => {
  it('evaluates daytime window in Europe/London winter (GMT = UTC+0)', () => {
    const winter0830Utc = Date.UTC(2026, 0, 15, 8, 30, 0);
    const winter0730Utc = Date.UTC(2026, 0, 15, 7, 30, 0);
    expect(isWithinActiveHours(winter0830Utc, 'Europe/London', '08:00', '18:00')).toBe(true);
    expect(isWithinActiveHours(winter0730Utc, 'Europe/London', '08:00', '18:00')).toBe(false);
  });

  it('evaluates daytime window in Europe/London summer (BST = UTC+1)', () => {
    const summer0730Utc = Date.UTC(2026, 6, 15, 7, 30, 0);
    const summer1730Utc = Date.UTC(2026, 6, 15, 17, 30, 0);
    expect(isWithinActiveHours(summer0730Utc, 'Europe/London', '08:00', '18:00')).toBe(true);
    expect(isWithinActiveHours(summer1730Utc, 'Europe/London', '08:00', '18:00')).toBe(false);
  });

  it('supports overnight windows (e.g. 22:00-06:00)', () => {
    expect(isWithinActiveHours(Date.UTC(2026, 0, 15, 23, 0, 0), 'UTC', '22:00', '06:00')).toBe(true);
    expect(isWithinActiveHours(Date.UTC(2026, 0, 15, 5, 59, 0), 'UTC', '22:00', '06:00')).toBe(true);
    expect(isWithinActiveHours(Date.UTC(2026, 0, 15, 12, 0, 0), 'UTC', '22:00', '06:00')).toBe(false);
  });

  it('computes exact quiet-hours end across overnight and DST spring-forward transitions', () => {
    // Normal overnight quiet hours in UTC: 22:00-07:30.
    const lateUtc = Date.UTC(2026, 2, 10, 23, 15, 0);
    expect(computeNextActiveWindowStart(lateUtc, 'UTC', '22:00', '07:30')).toBe(
      Date.UTC(2026, 2, 11, 7, 30, 0),
    );

    // Europe/London clocks spring forward on Sunday 2026-03-29 at 01:00 GMT -> 02:00 BST.
    // 23:00 GMT on 2026-03-28 is inside 22:00-07:30 quiet hours; 07:30 BST is 06:30 UTC!
    const preDstUtc = Date.UTC(2026, 2, 28, 23, 0, 0);
    expect(computeNextActiveWindowStart(preDstUtc, 'Europe/London', '22:00', '07:30')).toBe(
      Date.UTC(2026, 2, 29, 6, 30, 0),
    );
  });

  it('formats local day keys in the requested timezone', () => {
    const ts = Date.UTC(2026, 6, 15, 23, 30, 0);
    expect(formatLocalDayKey(ts, 'UTC')).toBe('2026-07-15');
    expect(formatLocalDayKey(ts, 'Europe/London')).toBe('2026-07-16');
  });
});

describe('engine: unified nextWake = min(cron, wakeups) & sleep-safe catch-up', () => {
  it('computes min(nextCronSlot, earliestWakeup) and returns null for non-watching states', () => {
    const now = Date.UTC(2026, 2, 10, 8, 0, 0); // Tue 08:00 UTC
    const cronNext = Date.UTC(2026, 2, 10, 9, 0, 0); // Tue 09:00 UTC
    const earlierWakeup = Date.UTC(2026, 2, 10, 8, 30, 0);
    const laterWakeup = Date.UTC(2026, 2, 12, 10, 0, 0);

    expect(
      computeNextWakeAt({
        status: 'watching',
        cron: '0 9 * * 1-5',
        timezone: 'UTC',
        wakeups: [{ id: 'w1', at: earlierWakeup, label: 'chase' }],
        nowMs: now,
      }),
    ).toBe(earlierWakeup);

    expect(
      computeNextWakeAt({
        status: 'watching',
        cron: '0 9 * * 1-5',
        timezone: 'UTC',
        wakeups: [{ id: 'w2', at: laterWakeup, label: 'chase' }],
        nowMs: now,
      }),
    ).toBe(cronNext);

    // Wakeup-only bot (no cron) still schedules nextRunAt.
    expect(
      computeNextWakeAt({
        status: 'watching',
        cron: null,
        timezone: 'UTC',
        wakeups: [{ id: 'w2', at: laterWakeup, label: 'chase' }],
        nowMs: now,
      }),
    ).toBe(laterWakeup);

    // Checking, blocked, paused, done, archived do not tick.
    for (const status of ['checking', 'blocked', 'paused', 'done', 'archived'] as const) {
      expect(
        computeNextWakeAt({
          status,
          cron: '0 9 * * 1-5',
          timezone: 'UTC',
          wakeups: [{ id: 'w1', at: earlierWakeup, label: 'chase' }],
          nowMs: now,
        }),
      ).toBeNull();
    }
  });

  it('fires wakeup trigger when a one-shot wakeup is due and retains future wakeups', () => {
    const dueWakeupAt = Date.UTC(2026, 2, 12, 10, 0, 0);
    const futureWakeupAt = Date.UTC(2026, 2, 13, 10, 0, 0);
    const res = evaluateBotDue(
      {
        status: 'watching',
        cron: '0 9 * * 1-5',
        timezone: 'UTC',
        wakeupsJson: JSON.stringify([
          { id: 'w_thu', at: dueWakeupAt, label: 'chase' },
          { id: 'w_fri', at: futureWakeupAt, label: 'escalate' },
        ]),
        nextRunAt: dueWakeupAt,
        snoozedUntil: null,
        activeHoursStart: null,
        activeHoursEnd: null,
      },
      dueWakeupAt + 10_000,
    );

    expect(res).toEqual({
      due: true,
      trigger: 'wakeup',
      nextRunAt: Date.UTC(2026, 2, 13, 9, 0, 0), // Fri 09:00 cron is earlier than Fri 10:00 wakeup
      dueWakeups: [{ id: 'w_thu', at: dueWakeupAt, label: 'chase' }],
      remainingWakeups: [{ id: 'w_fri', at: futureWakeupAt, label: 'escalate' }],
    });
  });

  it('fires at most 1 catchup run after an 8-hour sleep and jumps nextRunAt past nowMs', () => {
    const dueAt = Date.UTC(2026, 2, 10, 8, 30, 0);
    const wakeAt = Date.UTC(2026, 2, 10, 16, 40, 0);

    const eval1 = evaluateBotDue(
      {
        status: 'watching',
        cron: '*/30 * * * *',
        timezone: 'UTC',
        wakeupsJson: '[]',
        nextRunAt: dueAt,
        snoozedUntil: null,
        activeHoursStart: '08:00',
        activeHoursEnd: '20:00',
      },
      wakeAt,
    );

    expect(eval1).toEqual({
      due: true,
      trigger: 'catchup',
      nextRunAt: Date.UTC(2026, 2, 10, 17, 0, 0),
      dueWakeups: [],
      remainingWakeups: [],
    });

    const eval2 = evaluateBotDue(
      {
        status: 'watching',
        cron: '*/30 * * * *',
        timezone: 'UTC',
        wakeupsJson: '[]',
        nextRunAt: eval1.due ? eval1.nextRunAt : null,
        snoozedUntil: null,
        activeHoursStart: '08:00',
        activeHoursEnd: '20:00',
      },
      wakeAt + 5_000,
    );
    expect(eval2).toEqual({ due: false, reason: 'not_due' });
  });

  it('skips when snoozed and advances nextRunAt past snoozedUntil', () => {
    const dueAt = Date.UTC(2026, 2, 10, 9, 0, 0);
    const nowMs = Date.UTC(2026, 2, 10, 9, 1, 0);
    const snoozedUntil = Date.UTC(2026, 2, 10, 10, 15, 0);

    const res = evaluateBotDue(
      {
        status: 'watching',
        cron: '*/30 * * * *',
        timezone: 'UTC',
        wakeupsJson: '[]',
        nextRunAt: dueAt,
        snoozedUntil,
        activeHoursStart: null,
        activeHoursEnd: null,
      },
      nowMs,
    );

    expect(res).toEqual({
      due: false,
      reason: 'snoozed',
      nextRunAt: Date.UTC(2026, 2, 10, 10, 30, 0),
    });
  });

  it('skips outside active hours and advances nextRunAt', () => {
    const dueAt = Date.UTC(2026, 2, 10, 21, 0, 0);
    const res = evaluateBotDue(
      {
        status: 'watching',
        cron: '*/30 * * * *',
        timezone: 'UTC',
        wakeupsJson: '[]',
        nextRunAt: dueAt,
        snoozedUntil: null,
        activeHoursStart: '08:00',
        activeHoursEnd: '20:00',
      },
      dueAt + 1_000,
    );
    expect(res).toEqual({
      due: false,
      reason: 'outside_active_hours',
      nextRunAt: Date.UTC(2026, 2, 10, 21, 30, 0),
    });
  });
});

describe('engine: skipped_busy retries, runaway auto-pause, and unified schedule labels', () => {
  it('schedules 2-minute retries up to 3 attempts when thread is busy', () => {
    const now = 1_000_000;
    for (let attempt = 0; attempt < MAX_BUSY_RETRIES; attempt++) {
      expect(evaluateBusyRetry(attempt, now)).toEqual({
        shouldRetry: true,
        nextRetryCount: attempt + 1,
        retryAt: now + BUSY_RETRY_DELAY_MS,
      });
    }
    expect(evaluateBusyRetry(MAX_BUSY_RETRIES, now)).toEqual({
      shouldRetry: false,
      nextRetryCount: MAX_BUSY_RETRIES,
      retryAt: null,
    });
  });

  it('auto-pauses runaway bots after 5 consecutive unread runs with unresolved attention', () => {
    expect(shouldAutoPauseRunaway(RUNAWAY_UNREAD_LIMIT - 1, true)).toBe(false);
    expect(shouldAutoPauseRunaway(RUNAWAY_UNREAD_LIMIT, false)).toBe(false);
    expect(shouldAutoPauseRunaway(RUNAWAY_UNREAD_LIMIT, true)).toBe(true);
  });

  it('formats unified plain-English schedules and hides matching local timezone', () => {
    const now = Date.UTC(2026, 2, 10, 8, 0, 0); // Tue 10 Mar 2026
    const thu10 = Date.UTC(2026, 2, 12, 10, 0, 0); // Thu 12 Mar 2026 10:00 UTC

    expect(formatScheduleLabel(null)).toBe('Manual');
    expect(formatScheduleLabel('*/30 * * * *')).toBe('Every 30m');
    expect(formatScheduleLabel('0 * * * *')).toBe('Hourly');
    expect(formatScheduleLabel('0 8 * * *')).toBe('Daily 08:00');
    expect(formatScheduleLabel('0 9 * * 1-5')).toBe('Weekdays 09:00');
    expect(formatScheduleLabel('0 9 * * 0,6')).toBe('Weekends 09:00');
    expect(formatScheduleLabel('0 10 * * 4')).toBe('Thu 10:00');

    // Unified cadence + wakeup with matching local timezone (timezone hidden, date-first compact).
    expect(
      formatScheduleLabel('0 9 * * 1-5', {
        timezone: 'UTC',
        localTimezone: 'UTC',
        wakeups: [{ id: 'w1', at: thu10, label: 'chase' }],
        nowMs: now,
      }),
    ).toBe('Weekdays 09:00 · Thu 10:00');

    // Different timezone is shown explicitly.
    expect(
      formatScheduleLabel('0 9 * * 1-5', {
        timezone: 'America/New_York',
        localTimezone: 'Europe/London',
        wakeups: [{ id: 'w1', at: thu10, label: 'chase' }],
        nowMs: now,
      }),
    ).toBe('Weekdays 09:00 (America/New_York) · Thu 06:00');

    // Wakeup-only bot omits "Manual" and puts date before label.
    expect(
      formatScheduleLabel(null, {
        timezone: 'UTC',
        localTimezone: 'UTC',
        wakeups: [{ id: 'w1', at: thu10, label: 'chase' }],
        nowMs: now,
      }),
    ).toBe('Thu 10:00 · chase');

    // Long wakeup-only labels cap at word boundary without hiding the date.
    const farFuture = Date.UTC(2027, 1, 1, 9, 0, 0);
    expect(
      formatScheduleLabel(null, {
        timezone: 'UTC',
        localTimezone: 'UTC',
        wakeups: [
          {
            id: 'w2',
            at: farFuture,
            label: 'Feb 2027 pre-cliff check before renewal deadline',
          },
        ],
        nowMs: now,
      }),
    ).toBe('1 Feb 09:00 · Feb 2027 pre-cliff…');
  });

  it('formats status headlines on sentence or word boundaries without mid-word clipping', () => {
    expect(formatStatusHeadline('   ')).toBe('');
    expect(formatStatusHeadline('All quiet on the wire.')).toBe('All quiet on the wire.');

    // Prefers the first complete sentence when it fits cleanly.
    const multiSentence =
      'Verified live filing endpoint and confirmed no new submission today. Will continue checking every Monday at 09:00 until February.';
    expect(formatStatusHeadline(multiSentence)).toBe(
      'Verified live filing endpoint and confirmed no new submission today.',
    );

    // Falls back to word-boundary trim with ellipsis when a single sentence exceeds maxLen.
    const longSingleSentence =
      'Checked public registry records and verified the target entry remains active with no pending filing notice recorded in the archive yet';
    const trimmed = formatStatusHeadline(longSingleSentence, 60);
    expect(trimmed.length).toBeLessThanOrEqual(60);
    expect(trimmed.endsWith('…')).toBe(true);
    expect(trimmed).toBe('Checked public registry records and verified the target…');
  });
});
