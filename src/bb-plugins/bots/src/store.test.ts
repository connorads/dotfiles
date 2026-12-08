import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { BOTS_MIGRATIONS } from './migrations.ts';
import { createBotStore, MAX_BOT_STATE_BYTES } from './store.ts';
import type { Sql } from './types.ts';

function openTestStore() {
  const db = new DatabaseSync(':memory:');
  for (const statement of BOTS_MIGRATIONS) {
    db.exec(statement);
  }
  const sql: Sql = {
    exec: s => db.exec(s),
    prepare: s => db.prepare(s) as unknown as ReturnType<Sql['prepare']>,
  };
  const store = createBotStore(sql);
  return { db, store };
}

describe('store: v1 -> current non-destructive migration', () => {
  for (const foreignKeys of ['ON', 'OFF'] as const) {
    it(`migrates live v1 databases cleanly inside a transaction with PRAGMA foreign_keys = ${foreignKeys}`, () => {
      const db = new DatabaseSync(':memory:');
      db.exec(`PRAGMA foreign_keys = ${foreignKeys};`);

      // Apply v1 schema only (indices 0..3).
      for (const stmt of BOTS_MIGRATIONS.slice(0, 4)) {
        db.exec(stmt);
      }

      // Seed live v1 rows covering active/paused, urgent/actionable/off, runs, approvals, tokens.
      db.exec(`
        INSERT INTO bots (
          id, name, template_id, status, thread_id, project_id, environment_json,
          visibility, provider_id, model, reasoning_level, service_tier, permission_mode,
          executor_choice_json, instructions, instructions_digest, applied_digest,
          state_json, status_summary, cron, timezone, active_hours_start, active_hours_end,
          precheck_command, precheck_timeout_ms, precheck_last_hash, precheck_max_silent_minutes,
          clear_context_on_run, notify_level, next_run_at, last_run_at, last_wake_at,
          snoozed_until, created_at, updated_at
        ) VALUES
          (
            'bot_live_1', 'Follow-up Watcher', 'blank', 'active', 'thr_live_1', 'proj_a', '{"type":"project-default"}',
            'hidden', 'codex', 'gpt-5', 'medium', NULL, 'auto',
            '{"kind":"connection","id":"conn_acme"}', 'Check open tickets every weekday.', 'd1', 'd1',
            '{"ticket":"42"}', 'Watching ticket #42', '0 9 * * 1-5', 'Europe/London', NULL, NULL,
            NULL, 15000, NULL, NULL, 0, 'urgent', 20000, 10000, 10000, NULL, 1000, 10000
          ),
          (
            'bot_muted_2', 'Muted Bot', 'blank', 'active', 'thr_live_2', 'proj_a', '{"type":"project-default"}',
            'hidden', 'codex', 'gpt-5', 'medium', NULL, 'auto',
            '{"kind":"default"}', 'Quiet check.', 'd2', 'd2',
            '{}', NULL, NULL, 'UTC', NULL, NULL,
            NULL, 15000, NULL, NULL, 0, 'off', NULL, 5000, NULL, NULL, 1000, 5000
          ),
          (
            'bot_paused_3', 'Paused Bot', 'digest', 'paused', NULL, 'proj_a', '{"type":"project-default"}',
            'hidden', 'codex', 'gpt-5', 'medium', NULL, 'auto',
            '{"kind":"default"}', 'Morning summary.', 'd3', 'd3',
            '{}', NULL, '0 8 * * *', 'UTC', NULL, NULL,
            NULL, 15000, NULL, NULL, 1, 'actionable', NULL, NULL, NULL, NULL, 1000, 2000
          );

        INSERT INTO bot_runs (id, bot_id, trigger, kind, status, summary, precheck_hash, error, started_at, finished_at)
        VALUES ('run_v1', 'bot_live_1', 'schedule', 'llm_turn', 'nothing_to_do', 'All quiet', NULL, NULL, 9000, 10000);

        INSERT INTO bot_approvals (
          id, bot_id, run_id, title, summary, consequence, action_label,
          payload_json, status, decision_note, snoozed_until, expires_at, created_at, resolved_at
        ) VALUES (
          'apr_v1', 'bot_live_1', 'run_v1', 'Send reply', 'Draft ready', 'Sends email', 'Send',
          '{}', 'pending', NULL, NULL, NULL, 10000, NULL
        );

        INSERT INTO bot_action_tokens (nonce, bot_id, approval_id, action, expires_at, used_at)
        VALUES
          ('tok_snooze', 'bot_live_1', 'apr_v1', 'snooze', 99999, NULL),
          ('tok_dismiss', 'bot_live_1', 'apr_v1', 'dismiss', 99999, NULL);
      `);

      // Apply remaining migrations inside one transaction (matching bb.storage.migrate).
      db.exec('BEGIN');
      for (const stmt of BOTS_MIGRATIONS.slice(4)) {
        db.exec(stmt);
      }
      db.exec('COMMIT');

      const sql: Sql = {
        exec: s => db.exec(s),
        prepare: s => db.prepare(s) as unknown as ReturnType<Sql['prepare']>,
      };
      const store = createBotStore(sql);

      const bot1 = store.getBot('bot_live_1')!;
      expect(bot1.status).toBe('watching');
      expect(bot1.pushEnabled).toBe(true);
      expect(bot1.agreement).toBe('Check open tickets every weekday.');
      expect(bot1.lastCheckedAt).toBe(10_000);
      expect(bot1.lastAttemptAt).toBe(10_000);
      expect(bot1.threadGeneration).toBe(1);
      expect(bot1.unreadRunCount).toBe(0);
      expect(bot1.wakeupsJson).toBe('[]');
      expect(bot1.blockerJson).toBeNull();
      expect(bot1.attentionAt).toBeNull();
      expect(bot1.attentionSummary).toBeNull();
      expect(bot1.deferredPushJson).toBeNull();

      const bot2 = store.getBot('bot_muted_2')!;
      expect(bot2.status).toBe('watching');
      expect(bot2.pushEnabled).toBe(false);

      const bot3 = store.getBot('bot_paused_3')!;
      expect(bot3.status).toBe('paused');
      expect(bot3.pushEnabled).toBe(true);

      // Thread lineage backfilled for active bots with threads.
      expect(store.listBotThreads('bot_live_1')).toEqual([
        {
          threadId: 'thr_live_1',
          botId: 'bot_live_1',
          generation: 1,
          providerId: 'codex',
          createdAt: 1000,
          retiredAt: null,
        },
      ]);
      expect(store.listBotThreads('bot_paused_3')).toEqual([]);

      // Child runs preserved; legacy approvals/alerts/tokens tables cleanly dropped.
      expect(store.listRuns('bot_live_1')).toHaveLength(1);
      const tables = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
      ).map(r => r.name);
      expect(tables).toContain('bot_drafts');
      expect(tables).not.toContain('bot_approvals');
      expect(tables).not.toContain('bot_alerts');
      expect(tables).not.toContain('bot_action_tokens');
    });
  }
});

describe('store: bots, attention, drafts, threads, and runs', () => {
  it('supports lifecycle states, due-bot filtering, and CAS next_run_at updates', () => {
    const { store } = openTestStore();
    const bot = store.createBot({
      id: 'bot_alpha',
      name: 'Follow-up Watcher',
      threadId: 'thr_alpha',
      projectId: 'proj_personal',
      originThreadId: 'thr_origin',
      originProjectId: 'proj_acme',
      environmentJson: '{"type":"project-default"}',
      providerId: 'codex',
      cron: '0 9 * * 1-5',
      timezone: 'Europe/London',
      nextRunAt: 10_000,
      nowMs: 1_000,
    });

    expect(bot.status).toBe('watching');
    expect(bot.pushEnabled).toBe(true);
    expect(bot.originThreadId).toBe('thr_origin');
    expect(bot.originProjectId).toBe('proj_acme');
    expect(store.getBot('bot_alpha')?.name).toBe('Follow-up Watcher');
    expect(store.getBotByThreadId('thr_alpha')?.id).toBe('bot_alpha');
    expect(store.listDueBots(9_999)).toHaveLength(0);
    expect(store.listDueBots(10_000)).toHaveLength(1);

    // Checking and blocked bots are valid states and excluded from listDueBots.
    store.updateBot('bot_alpha', { status: 'checking' }, 2_000);
    expect(store.listDueBots(10_000)).toHaveLength(0);
    store.updateBot(
      'bot_alpha',
      {
        status: 'blocked',
        blockerJson: JSON.stringify({
          code: 'missing_app',
          summary: 'Calendar app disconnected',
          missing: ['calendar'],
          fix: 'switch_account',
        }),
      },
      3_000,
    );
    expect(store.listDueBots(10_000)).toHaveLength(0);

    // Back to watching -> CAS succeeds with matching expected value and fails with stale value.
    store.updateBot('bot_alpha', { status: 'watching', blockerJson: null }, 4_000);
    expect(store.advanceNextRunAt('bot_alpha', 9_999, 20_000, 10_001)).toBe(false);
    expect(store.advanceNextRunAt('bot_alpha', 10_000, 20_000, 10_001)).toBe(true);
    expect(store.getBot('bot_alpha')?.nextRunAt).toBe(20_000);

    // bot_threads lineage tracks generation rotation.
    store.rotateBotThreadTx({
      botId: 'bot_alpha',
      oldThreadId: 'thr_alpha',
      newThreadId: 'thr_alpha_v2',
      nextGeneration: 2,
      providerId: 'acp-antigravity',
      nowMs: 11_000,
    });
    const lineage = store.listBotThreads('bot_alpha');
    expect(lineage).toHaveLength(2);
    expect(lineage[0]?.generation).toBe(2);
    expect(lineage[1]?.retiredAt).toBe(11_000);
  });

  it('tracks inline drafts, unread attention, deferred push, and clears cleanly on read', () => {
    const { store } = openTestStore();
    store.createBot({
      id: 'bot_draft_test',
      name: 'Follow-up Watcher',
      projectId: 'proj_personal',
      environmentJson: '{"type":"project-default"}',
      providerId: 'codex',
      nowMs: 1_000,
    });

    const draft = store.createDraft({
      botId: 'bot_draft_test',
      title: 'Reply to Acme Support Ticket #42',
      body: 'Hi team, checking in on Acme Support Ticket #42.',
      link: 'https://mail.example/thread/42',
      createdAt: 2_000,
    });

    expect(store.getDraft(draft.id)).toEqual(draft);

    store.updateBot(
      'bot_draft_test',
      {
        attentionSummary: 'New reply on ticket #42',
        attentionAt: 2_000,
        deferredPushJson: JSON.stringify({
          title: 'Follow-up Watcher: New reply',
          body: 'No reply after 3 days.',
          urgent: false,
          deliverAfter: 50_000,
        }),
        unreadRunCount: 2,
      },
      2_000,
    );

    expect(store.listDeferredPushBots().map(b => b.id)).toEqual(['bot_draft_test']);

    // Clearing attention zeroes attentionSummary, attentionAt, deferredPushJson, and unreadRunCount.
    expect(store.clearBotAttention('bot_draft_test', 3_000)).toBe(true);
    expect(store.clearBotAttention('bot_draft_test', 3_001)).toBe(false);
    const cleared = store.getBot('bot_draft_test')!;
    expect(cleared.attentionSummary).toBeNull();
    expect(cleared.attentionAt).toBeNull();
    expect(cleared.deferredPushJson).toBeNull();
    expect(cleared.unreadRunCount).toBe(0);
    expect(store.listDeferredPushBots()).toHaveLength(0);

    // listLatestRunStatuses returns the latest run status per bot in one batched query.
    store.createRun({ botId: 'bot_draft_test', trigger: 'schedule', status: 'nothing_to_do', startedAt: 4_000, finishedAt: 4_100 });
    store.createRun({ botId: 'bot_draft_test', trigger: 'schedule', status: 'failed', startedAt: 5_000, finishedAt: 5_100 });
    expect(store.listLatestRunStatuses().get('bot_draft_test')).toBe('failed');
  });

  it('merges bot state, enforces 32 KiB limit, and clears nextRunAt on done', () => {
    const { store } = openTestStore();
    store.createBot({
      id: 'bot_state',
      name: 'Watcher',
      projectId: 'proj_personal',
      environmentJson: '{"type":"project-default"}',
      providerId: 'codex',
      nextRunAt: 50_000,
      nowMs: 1_000,
    });

    const merged = store.mergeBotState('bot_state', {
      patch: { lastTicketId: 'TICKET-42' },
      statusSummary: '1 ticket pending',
      nowMs: 2_000,
    });
    expect(merged.ok).toBe(true);
    if (merged.ok) {
      expect(merged.state).toEqual({ lastTicketId: 'TICKET-42' });
      expect(merged.bot.statusSummary).toBe('1 ticket pending');
    }

    const tooLarge = store.mergeBotState('bot_state', {
      patch: { blob: 'x'.repeat(MAX_BOT_STATE_BYTES + 100) },
      nowMs: 3_000,
    });
    expect(tooLarge.ok).toBe(false);

    const done = store.mergeBotState('bot_state', {
      status: 'done',
      statusSummary: 'All resolved',
      nowMs: 4_000,
    });
    expect(done.ok).toBe(true);
    if (done.ok) {
      expect(done.bot.status).toBe('done');
      expect(done.bot.nextRunAt).toBeNull();
    }
  });

  it('cascades runs and drafts on bot deletion', () => {
    const { store } = openTestStore();
    store.createBot({
      id: 'bot_del',
      name: 'Watcher',
      projectId: 'proj_personal',
      environmentJson: '{"type":"project-default"}',
      providerId: 'codex',
      nowMs: 1_000,
    });

    store.createRun({
      botId: 'bot_del',
      trigger: 'manual',
      status: 'skipped_busy',
      startedAt: 6_000,
      finishedAt: 6_000,
    });
    const draft = store.createDraft({
      botId: 'bot_del',
      title: 'Test draft',
      body: 'Draft body',
      createdAt: 6_000,
    });
    expect(store.deleteBot('bot_del')).toBe(true);
    expect(store.listRuns('bot_del')).toHaveLength(0);
    expect(store.getDraft(draft.id)).toBeNull();
  });
});
