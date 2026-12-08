import { describe, expect, it } from 'vitest';
import { RUNAWAY_UNREAD_LIMIT } from './engine.ts';
import { decideLifecycle, validateSchedule } from './lifecycle.ts';
import type { BotRecord } from './types.ts';

function makeBot(overrides: Partial<BotRecord> = {}): BotRecord {
  return {
    id: 'bot_test',
    name: 'Invoice Watcher',
    status: 'watching',
    threadId: 'thr_1',
    threadGeneration: 1,
    projectId: 'proj_personal',
    originThreadId: null,
    originProjectId: null,
    environmentJson: '{"type":"project-default"}',
    providerId: 'codex',
    executorChoiceJson: '{"kind":"off"}',
    agreement: 'Check invoices weekdays at 9am',
    stateJson: '{}',
    statusSummary: null,
    cron: '0 9 * * 1-5',
    timezone: 'UTC',
    wakeupsJson: '[]',
    blockerJson: null,
    attentionSummary: null,
    attentionAt: null,
    deferredPushJson: null,
    pushEnabled: true,
    unreadRunCount: 0,
    busyRetryCount: 0,
    nextRunAt: Date.UTC(2026, 6, 15, 9, 0, 0),
    lastCheckedAt: null,
    lastAttemptAt: null,
    reviewAt: null,
    onReview: null,
    consecutiveFailures: 0,
    createdAt: Date.UTC(2026, 6, 14, 9, 0, 0),
    updatedAt: Date.UTC(2026, 6, 14, 9, 0, 0),
    ...overrides,
  };
}

describe('lifecycle: pure decideLifecycle transitions and schedule validation', () => {
  const now = Date.UTC(2026, 6, 15, 10, 0, 0);

  it('rejects report_ready and report_done while paused, and rejects report_quiet while checking', () => {
    const paused = makeBot({ status: 'paused' });
    expect(
      decideLifecycle(paused, { type: 'report_ready', summary: 'Ready' }, { activeRunId: null }, now).ok,
    ).toBe(false);
    expect(
      decideLifecycle(paused, { type: 'report_done', summary: 'Done' }, { activeRunId: null }, now).ok,
    ).toBe(false);

    const checking = makeBot({ status: 'checking' });
    expect(
      decideLifecycle(checking, { type: 'report_quiet', summary: 'Quiet' }, { activeRunId: null }, now).ok,
    ).toBe(false);
  });

  it('emits mark_quiet_read only when no human attention is pending and avoids synthetic runs', () => {
    const calm = makeBot({ attentionAt: null });
    const quietCalm = decideLifecycle(
      calm,
      { type: 'report_quiet', summary: 'Nothing new' },
      { activeRunId: null },
      now,
    );
    expect(quietCalm.ok).toBe(true);
    if (!quietCalm.ok) return;
    expect(quietCalm.effects).toEqual(['mark_quiet_read']);
    expect(quietCalm.run).toEqual({ kind: 'none' });

    const unread = makeBot({ attentionAt: now - 60_000, attentionSummary: 'Draft ready' });
    const quietUnread = decideLifecycle(
      unread,
      { type: 'report_quiet', summary: 'Nothing else' },
      { activeRunId: 'run_1' },
      now,
    );
    expect(quietUnread.ok).toBe(true);
    if (!quietUnread.ok) return;
    expect(quietUnread.effects).toEqual([]);
    expect(quietUnread.run).toEqual({
      kind: 'finish',
      status: 'nothing_to_do',
      summary: 'Nothing else',
    });
  });

  it('promotes unverified Turn-1 checking bot to blocked on thread_idle', () => {
    const checking = makeBot({ status: 'checking', nextRunAt: null });
    const res = decideLifecycle(
      checking,
      { type: 'thread_idle', existingRunTrigger: 'manual' },
      { activeRunId: 'run_1' },
      now,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.patch.status).toBe('blocked');
    expect(res.effects).toContain('settle_verification');
    expect(res.resolvedBlocker?.code).toBe('unverified_setup');
  });

  it('auto-pauses runaway unattended ticks and runner failures once unreadRunCount reaches RUNAWAY_UNREAD_LIMIT', () => {
    const bot = makeBot({
      attentionAt: now - 3_600_000,
      unreadRunCount: RUNAWAY_UNREAD_LIMIT - 1,
    });
    const res = decideLifecycle(
      bot,
      { type: 'thread_idle', existingRunTrigger: 'schedule' },
      { activeRunId: 'run_5' },
      now,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.autoPausedRunaway).toBe(true);
    expect(res.patch.status).toBe('paused');
    expect(res.patch.nextRunAt).toBeNull();

    const runnerFail = decideLifecycle(
      bot,
      { type: 'runner_failed', message: 'transport offline', trigger: 'schedule', startedAt: now - 100 },
      { activeRunId: null },
      now,
    );
    expect(runnerFail.ok).toBe(true);
    if (!runnerFail.ok) return;
    expect(runnerFail.autoPausedRunaway).toBe(true);
    expect(runnerFail.patch.status).toBe('paused');
    expect(runnerFail.run).toEqual({
      kind: 'create',
      trigger: 'schedule',
      status: 'failed',
      error: 'transport offline',
      startedAt: now - 100,
    });
  });

  it('validates timezone, cron syntax, and cadence floor (60m open, 15-59m bounded <=72h, <15m rejected)', () => {
    expect(validateSchedule({ cron: null, timezone: 'UTC', nowMs: now })).toEqual({
      ok: true,
      nextRunAt: null,
    });
    expect(validateSchedule({ cron: '0 9 * * 1-5', timezone: 'Bad/Zone', nowMs: now }).ok).toBe(false);
    expect(validateSchedule({ cron: '0 * * * *', timezone: 'UTC', nowMs: now }).ok).toBe(true);

    // Sub-15m cron is always rejected even with a short reviewAt.
    const tooFast = validateSchedule({
      cron: '*/5 * * * *',
      timezone: 'UTC',
      nowMs: now,
      reviewAt: now + 2 * 3_600_000,
    });
    expect(tooFast.ok).toBe(false);
    if (!tooFast.ok) expect(tooFast.error).toMatch(/15m|Automations/i);

    // 15-59m cron is rejected without reviewAt <= 72h, allowed with reviewAt <= 72h.
    expect(validateSchedule({ cron: '*/15 * * * *', timezone: 'UTC', nowMs: now }).ok).toBe(false);
    expect(
      validateSchedule({
        cron: '*/30 * * * *',
        timezone: 'UTC',
        nowMs: now,
        reviewAt: now + 73 * 3_600_000,
      }).ok,
    ).toBe(false);
    expect(
      validateSchedule({
        cron: '*/15 * * * *',
        timezone: 'UTC',
        nowMs: now,
        reviewAt: now + 72 * 3_600_000,
      }).ok,
    ).toBe(true);
  });

  it('trips 3-strike consecutive failure breaker across thread_failed and runner_failed, and resets on healthy outcomes or resume', () => {
    const bot1 = makeBot({ consecutiveFailures: 0 });
    const f1 = decideLifecycle(
      bot1,
      { type: 'runner_failed', message: 'transport offline', trigger: 'schedule', startedAt: now - 100 },
      { activeRunId: null },
      now,
    );
    expect(f1.ok).toBe(true);
    if (!f1.ok) return;
    expect(f1.patch.consecutiveFailures).toBe(1);
    expect(f1.patch.status).toBeUndefined();

    const bot2 = makeBot({ consecutiveFailures: 2 });
    const f3 = decideLifecycle(
      bot2,
      { type: 'thread_failed', message: '502 upstream error' },
      { activeRunId: 'run_3' },
      now,
    );
    expect(f3.ok).toBe(true);
    if (!f3.ok) return;
    expect(f3.trippedFailureBreaker).toBe(true);
    expect(f3.patch.status).toBe('blocked');
    expect(f3.patch.nextRunAt).toBeNull();
    expect(f3.patch.consecutiveFailures).toBe(3);
    expect(f3.resolvedBlocker?.code).toBe('consecutive_failures');

    const quiet = decideLifecycle(
      bot2,
      { type: 'report_quiet', summary: 'All clear' },
      { activeRunId: 'run_ok' },
      now,
    );
    expect(quiet.ok).toBe(true);
    if (quiet.ok) expect(quiet.patch.consecutiveFailures).toBe(0);

    const resumed = decideLifecycle(
      makeBot({ status: 'blocked', consecutiveFailures: 3 }),
      { type: 'set_status', status: 'watching' },
      { activeRunId: null },
      now,
    );
    expect(resumed.ok).toBe(true);
    if (resumed.ok) expect(resumed.patch.consecutiveFailures).toBe(0);
  });

  it('handles review_due for pause check-ins and done expiries, and rolls reviewAt forward on resume', () => {
    const pauseBot = makeBot({ reviewAt: now - 1000, onReview: 'pause' });
    const pauseDecision = decideLifecycle(
      pauseBot,
      { type: 'review_due' },
      { activeRunId: null },
      now,
    );
    expect(pauseDecision.ok).toBe(true);
    if (!pauseDecision.ok) return;
    expect(pauseDecision.patch.status).toBe('paused');
    expect(pauseDecision.patch.nextRunAt).toBeNull();
    expect(pauseDecision.patch.reviewAt).toBeNull();
    expect(pauseDecision.patch.attentionSummary).toBe('Check-in: still want this?');
    expect(pauseDecision.reviewAction).toBe('pause');

    const resumed = decideLifecycle(
      makeBot({ status: 'paused', reviewAt: null, onReview: 'pause', cron: '0 9 * * 1-5' }),
      { type: 'set_status', status: 'watching' },
      { activeRunId: null },
      now,
    );
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;
    expect(resumed.patch.reviewAt).toBe(now + 30 * 24 * 60 * 60_000);
    expect(resumed.patch.onReview).toBe('pause');

    const doneBot = makeBot({ reviewAt: now - 1000, onReview: 'done' });
    const doneDecision = decideLifecycle(
      doneBot,
      { type: 'review_due' },
      { activeRunId: null },
      now,
    );
    expect(doneDecision.ok).toBe(true);
    if (!doneDecision.ok) return;
    expect(doneDecision.patch.status).toBe('done');
    expect(doneDecision.patch.wakeupsJson).toBe('[]');
    expect(doneDecision.patch.nextRunAt).toBeNull();
    expect(doneDecision.reviewAction).toBe('done');
  });
});
