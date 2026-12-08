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

  it('validates timezone and cron schedules cleanly', () => {
    expect(validateSchedule({ cron: null, timezone: 'UTC', nowMs: now })).toEqual({
      ok: true,
      nextRunAt: null,
    });
    expect(validateSchedule({ cron: '0 9 * * 1-5', timezone: 'Bad/Zone', nowMs: now }).ok).toBe(false);
    const valid = validateSchedule({ cron: '0 9 * * 1-5', timezone: 'UTC', nowMs: now });
    expect(valid.ok).toBe(true);
  });
});
