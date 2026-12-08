import { randomUUID } from 'node:crypto';
import type {
  BotDraftRecord,
  BotRecord,
  BotReviewAction,
  BotRunKind,
  BotRunRecord,
  BotRunStatus,
  BotRunTrigger,
  BotStatus,
  BotThreadRecord,
  Sql,
} from './types.ts';

interface BotRow {
  id: string;
  name: string;
  status: BotStatus;
  thread_id: string | null;
  thread_generation: number;
  project_id: string;
  origin_thread_id: string | null;
  origin_project_id: string | null;
  environment_json: string;
  provider_id: string;
  executor_choice_json: string;
  agreement: string;
  state_json: string;
  status_summary: string | null;
  cron: string | null;
  timezone: string;
  active_hours_start: string | null;
  active_hours_end: string | null;
  wakeups_json: string;
  blocker_json: string | null;
  attention_summary: string | null;
  attention_at: number | null;
  deferred_push_json: string | null;
  push_enabled: number;
  unread_run_count: number;
  busy_retry_count: number;
  next_run_at: number | null;
  last_checked_at: number | null;
  last_attempt_at: number | null;
  snoozed_until: number | null;
  review_at: number | null;
  on_review: BotReviewAction | null;
  consecutive_failures: number;
  created_at: number;
  updated_at: number;
}

interface BotThreadRow {
  thread_id: string;
  bot_id: string;
  generation: number;
  provider_id: string;
  created_at: number;
  retired_at: number | null;
}

interface BotDraftRow {
  id: string;
  bot_id: string;
  title: string;
  body: string;
  link: string | null;
  created_at: number;
}

interface BotRunRow {
  id: string;
  bot_id: string;
  trigger: BotRunTrigger;
  kind: BotRunKind;
  status: BotRunStatus;
  summary: string | null;
  error: string | null;
  started_at: number;
  finished_at: number | null;
}

export interface CreateBotRecordInput {
  id?: string;
  name: string;
  status?: BotStatus;
  threadId?: string | null;
  threadGeneration?: number;
  projectId: string;
  originThreadId?: string | null;
  originProjectId?: string | null;
  environmentJson: string;
  providerId: string;
  executorChoiceJson?: string;
  agreement?: string;
  stateJson?: string;
  statusSummary?: string | null;
  cron?: string | null;
  timezone?: string;
  wakeupsJson?: string;
  blockerJson?: string | null;
  pushEnabled?: boolean;
  nextRunAt?: number | null;
  reviewAt?: number | null;
  onReview?: BotReviewAction | null;
  nowMs?: number;
}

export interface UpdateBotRecordInput {
  name?: string;
  status?: BotStatus;
  threadId?: string | null;
  threadGeneration?: number;
  originThreadId?: string | null;
  originProjectId?: string | null;
  providerId?: string;
  executorChoiceJson?: string;
  agreement?: string;
  stateJson?: string;
  statusSummary?: string | null;
  cron?: string | null;
  timezone?: string;
  wakeupsJson?: string;
  blockerJson?: string | null;
  attentionSummary?: string | null;
  attentionAt?: number | null;
  deferredPushJson?: string | null;
  pushEnabled?: boolean;
  unreadRunCount?: number;
  busyRetryCount?: number;
  nextRunAt?: number | null;
  lastCheckedAt?: number | null;
  lastAttemptAt?: number | null;
  reviewAt?: number | null;
  onReview?: BotReviewAction | null;
  consecutiveFailures?: number;
}

export interface CreateDraftInput {
  id?: string;
  botId: string;
  title: string;
  body: string;
  link?: string | null;
  createdAt: number;
}

export interface CreateRunInput {
  id?: string;
  botId: string;
  trigger: BotRunTrigger;
  kind?: BotRunKind;
  status: BotRunStatus;
  summary?: string | null;
  error?: string | null;
  startedAt: number;
  finishedAt?: number | null;
}

function mapBotRow(row: BotRow): BotRecord {
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    threadId: row.thread_id,
    threadGeneration: row.thread_generation,
    projectId: row.project_id,
    originThreadId: row.origin_thread_id,
    originProjectId: row.origin_project_id,
    environmentJson: row.environment_json,
    providerId: row.provider_id,
    executorChoiceJson: row.executor_choice_json,
    agreement: row.agreement,
    stateJson: row.state_json,
    statusSummary: row.status_summary,
    cron: row.cron,
    timezone: row.timezone,
    wakeupsJson: row.wakeups_json,
    blockerJson: row.blocker_json,
    attentionSummary: row.attention_summary,
    attentionAt: row.attention_at,
    deferredPushJson: row.deferred_push_json,
    pushEnabled: row.push_enabled === 1,
    unreadRunCount: row.unread_run_count,
    busyRetryCount: row.busy_retry_count,
    nextRunAt: row.next_run_at,
    lastCheckedAt: row.last_checked_at,
    lastAttemptAt: row.last_attempt_at,
    reviewAt: row.review_at ?? null,
    onReview: row.on_review ?? null,
    consecutiveFailures: row.consecutive_failures ?? 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapThreadRow(row: BotThreadRow): BotThreadRecord {
  return {
    threadId: row.thread_id,
    botId: row.bot_id,
    generation: row.generation,
    providerId: row.provider_id,
    createdAt: row.created_at,
    retiredAt: row.retired_at,
  };
}

function mapDraftRow(row: BotDraftRow): BotDraftRecord {
  return {
    id: row.id,
    botId: row.bot_id,
    title: row.title,
    body: row.body,
    link: row.link,
    createdAt: row.created_at,
  };
}

function mapRunRow(row: BotRunRow): BotRunRecord {
  return {
    id: row.id,
    botId: row.bot_id,
    trigger: row.trigger,
    kind: row.kind,
    status: row.status,
    summary: row.summary,
    error: row.error,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

export const MAX_BOT_STATE_BYTES = 32 * 1024;

export function createBotStore(sql: Sql) {
  sql.exec('PRAGMA foreign_keys = ON;');

  const tx = <T>(fn: () => T): T => {
    sql.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      sql.exec('COMMIT');
      return result;
    } catch (err) {
      sql.exec('ROLLBACK');
      throw err;
    }
  };

  const getBot = (id: string): BotRecord | null => {
    const row = sql.prepare('SELECT * FROM bots WHERE id = ?').get(id) as BotRow | undefined;
    return row ? mapBotRow(row) : null;
  };

  const getBotByThreadId = (threadId: string): BotRecord | null => {
    const row = sql.prepare('SELECT * FROM bots WHERE thread_id = ?').get(threadId) as BotRow | undefined;
    return row ? mapBotRow(row) : null;
  };

  const listBots = (opts?: { includeArchived?: boolean }): BotRecord[] => {
    const rows = opts?.includeArchived
      ? (sql.prepare('SELECT * FROM bots ORDER BY updated_at DESC, created_at DESC').all() as BotRow[])
      : (sql
          .prepare("SELECT * FROM bots WHERE status != 'archived' ORDER BY updated_at DESC, created_at DESC")
          .all() as BotRow[]);
    return rows.map(mapBotRow);
  };

  const listLinkedBots = (originThreadId: string, opts?: { includeArchived?: boolean }): BotRecord[] => {
    const rows = opts?.includeArchived
      ? (sql
          .prepare('SELECT * FROM bots WHERE origin_thread_id = ? ORDER BY updated_at DESC, created_at DESC')
          .all(originThreadId) as BotRow[])
      : (sql
          .prepare(
            "SELECT * FROM bots WHERE origin_thread_id = ? AND status != 'archived' ORDER BY updated_at DESC, created_at DESC",
          )
          .all(originThreadId) as BotRow[]);
    return rows.map(mapBotRow);
  };

  const listDueBots = (nowMs: number): BotRecord[] => {
    const rows = sql
      .prepare(
        "SELECT * FROM bots WHERE status = 'watching' AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC",
      )
      .all(nowMs) as BotRow[];
    return rows.map(mapBotRow);
  };

  const listDeferredPushBots = (): BotRecord[] => {
    const rows = sql
      .prepare("SELECT * FROM bots WHERE status != 'archived' AND deferred_push_json IS NOT NULL")
      .all() as BotRow[];
    return rows.map(mapBotRow);
  };

  const listReviewDueBots = (nowMs: number): BotRecord[] => {
    const rows = sql
      .prepare(
        "SELECT * FROM bots WHERE status = 'watching' AND review_at IS NOT NULL AND review_at <= ? ORDER BY review_at ASC",
      )
      .all(nowMs) as BotRow[];
    return rows.map(mapBotRow);
  };

  const countAdmissionsByBotId = (sinceMs: number): Map<string, number> => {
    const rows = sql
      .prepare(
        `SELECT bot_id, COUNT(*) AS cnt
         FROM bot_runs
         WHERE status != 'skipped_busy' AND started_at >= ?
         GROUP BY bot_id`,
      )
      .all(sinceMs) as Array<{ bot_id: string; cnt: number }>;
    return new Map(rows.map(r => [r.bot_id, Number(r.cnt)]));
  };

  const createBot = (input: CreateBotRecordInput): BotRecord => {
    const id = input.id ?? `bot_${randomUUID().slice(0, 12)}`;
    const now = input.nowMs ?? Date.now();
    const generation = input.threadGeneration ?? 1;
    sql
      .prepare(
        `INSERT INTO bots (
          id, name, status, thread_id, thread_generation, project_id,
          origin_thread_id, origin_project_id, environment_json, provider_id,
          executor_choice_json, agreement, state_json, status_summary,
          cron, timezone, active_hours_start, active_hours_end,
          wakeups_json, blocker_json, attention_summary, attention_at, deferred_push_json,
          push_enabled, unread_run_count, busy_retry_count,
          next_run_at, last_checked_at, last_attempt_at, snoozed_until,
          review_at, on_review, consecutive_failures, created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, NULL, NULL,
          ?, ?, NULL, NULL, NULL,
          ?, 0, 0,
          ?, NULL, NULL, NULL,
          ?, ?, 0, ?, ?
        )`,
      )
      .run(
        id,
        input.name,
        input.status ?? 'watching',
        input.threadId ?? null,
        generation,
        input.projectId,
        input.originThreadId ?? null,
        input.originProjectId ?? null,
        input.environmentJson,
        input.providerId,
        input.executorChoiceJson ?? '{"kind":"default"}',
        input.agreement ?? '',
        input.stateJson ?? '{}',
        input.statusSummary ?? null,
        input.cron ?? null,
        input.timezone ?? 'UTC',
        input.wakeupsJson ?? '[]',
        input.blockerJson ?? null,
        input.pushEnabled === false ? 0 : 1,
        input.nextRunAt ?? null,
        input.reviewAt ?? null,
        input.onReview ?? null,
        now,
        now,
      );
    if (input.threadId) {
      sql
        .prepare(
          `INSERT OR IGNORE INTO bot_threads (thread_id, bot_id, generation, provider_id, created_at, retired_at)
           VALUES (?, ?, ?, ?, ?, NULL)`,
        )
        .run(input.threadId, id, generation, input.providerId, now);
    }
    const created = getBot(id);
    if (!created) {
      throw new Error(`Failed to read back created bot ${id}`);
    }
    return created;
  };

  const updateBot = (id: string, patch: UpdateBotRecordInput, nowMs = Date.now()): BotRecord | null => {
    const existing = getBot(id);
    if (!existing) return null;

    const sets: string[] = [];
    const params: unknown[] = [];

    const push = (column: string, value: unknown) => {
      sets.push(`${column} = ?`);
      params.push(value);
    };

    if (patch.name !== undefined) push('name', patch.name);
    if (patch.status !== undefined) push('status', patch.status);
    if (patch.threadId !== undefined) push('thread_id', patch.threadId);
    if (patch.threadGeneration !== undefined) push('thread_generation', patch.threadGeneration);
    if (patch.originThreadId !== undefined) push('origin_thread_id', patch.originThreadId);
    if (patch.originProjectId !== undefined) push('origin_project_id', patch.originProjectId);
    if (patch.providerId !== undefined) push('provider_id', patch.providerId);
    if (patch.executorChoiceJson !== undefined) push('executor_choice_json', patch.executorChoiceJson);
    if (patch.agreement !== undefined) push('agreement', patch.agreement);
    if (patch.stateJson !== undefined) push('state_json', patch.stateJson);
    if (patch.statusSummary !== undefined) push('status_summary', patch.statusSummary);
    if (patch.cron !== undefined) push('cron', patch.cron);
    if (patch.timezone !== undefined) push('timezone', patch.timezone);
    if (patch.wakeupsJson !== undefined) push('wakeups_json', patch.wakeupsJson);
    if (patch.blockerJson !== undefined) push('blocker_json', patch.blockerJson);
    if (patch.attentionSummary !== undefined) push('attention_summary', patch.attentionSummary);
    if (patch.attentionAt !== undefined) push('attention_at', patch.attentionAt);
    if (patch.deferredPushJson !== undefined) push('deferred_push_json', patch.deferredPushJson);
    if (patch.pushEnabled !== undefined) push('push_enabled', patch.pushEnabled ? 1 : 0);
    if (patch.unreadRunCount !== undefined) push('unread_run_count', patch.unreadRunCount);
    if (patch.busyRetryCount !== undefined) push('busy_retry_count', patch.busyRetryCount);
    if (patch.nextRunAt !== undefined) push('next_run_at', patch.nextRunAt);
    if (patch.lastCheckedAt !== undefined) push('last_checked_at', patch.lastCheckedAt);
    if (patch.lastAttemptAt !== undefined) push('last_attempt_at', patch.lastAttemptAt);
    if (patch.reviewAt !== undefined) push('review_at', patch.reviewAt);
    if (patch.onReview !== undefined) push('on_review', patch.onReview);
    if (patch.consecutiveFailures !== undefined) {
      push('consecutive_failures', patch.consecutiveFailures);
    }

    if (sets.length === 0) return existing;

    push('updated_at', nowMs);
    params.push(id);
    sql.prepare(`UPDATE bots SET ${sets.join(', ')} WHERE id = ?`).run(...params);

    if (patch.threadId && patch.threadId !== existing.threadId) {
      const gen = patch.threadGeneration ?? existing.threadGeneration;
      const providerId = patch.providerId ?? existing.providerId;
      sql
        .prepare(
          `INSERT OR IGNORE INTO bot_threads (thread_id, bot_id, generation, provider_id, created_at, retired_at)
           VALUES (?, ?, ?, ?, ?, NULL)`,
        )
        .run(patch.threadId, id, gen, providerId, nowMs);
    }

    return getBot(id);
  };

  const clearBotAttention = (id: string, nowMs = Date.now()): boolean => {
    const res = sql
      .prepare(
        `UPDATE bots
         SET attention_summary = NULL,
             attention_at = NULL,
             deferred_push_json = NULL,
             unread_run_count = 0,
             updated_at = ?
         WHERE id = ?
           AND (attention_summary IS NOT NULL OR attention_at IS NOT NULL OR deferred_push_json IS NOT NULL OR unread_run_count > 0)`,
      )
      .run(nowMs, id);
    return Number(res.changes ?? 0) > 0;
  };

  const advanceNextRunAt = (
    id: string,
    expectedNextRunAt: number | null,
    nextRunAt: number | null,
    nowMs = Date.now(),
  ): boolean => {
    const res =
      expectedNextRunAt === null
        ? sql
            .prepare('UPDATE bots SET next_run_at = ?, updated_at = ? WHERE id = ? AND next_run_at IS NULL')
            .run(nextRunAt, nowMs, id)
        : sql
            .prepare('UPDATE bots SET next_run_at = ?, updated_at = ? WHERE id = ? AND next_run_at = ?')
            .run(nextRunAt, nowMs, id, expectedNextRunAt);
    return Number(res.changes ?? 0) > 0;
  };

  const mergeBotState = (
    id: string,
    opts: {
      patch?: Record<string, unknown>;
      statusSummary?: string | null;
      status?: 'watching' | 'done';
      wakeupsJson?: string;
      nextRunAt?: number | null;
      nowMs?: number;
    },
  ): { ok: true; bot: BotRecord; state: Record<string, unknown> } | { ok: false; error: string } => {
    return tx(() => {
      const bot = getBot(id);
      if (!bot) return { ok: false, error: `Bot ${id} not found.` };

      let current: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(bot.stateJson) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          current = parsed as Record<string, unknown>;
        }
      } catch {
        current = {};
      }

      const nextState = opts.patch ? { ...current, ...opts.patch } : current;
      const serialised = JSON.stringify(nextState);
      if (Buffer.byteLength(serialised, 'utf8') > MAX_BOT_STATE_BYTES) {
        return {
          ok: false,
          error: `Bot state exceeds ${MAX_BOT_STATE_BYTES} byte limit.`,
        };
      }

      const now = opts.nowMs ?? Date.now();
      if (opts.status === 'watching' && (bot.status === 'paused' || bot.status === 'archived')) {
        return {
          ok: false,
          error: `Cannot reactivate a ${bot.status} bot from a tool; the user must resume it.`,
        };
      }
      const nextStatus = opts.status ?? bot.status;
      const nextWakeupsJson = opts.wakeupsJson !== undefined ? opts.wakeupsJson : bot.wakeupsJson;
      const nextRunAt =
        nextStatus === 'done'
          ? null
          : opts.nextRunAt !== undefined
            ? opts.nextRunAt
            : bot.nextRunAt;
      const nextSummary = opts.statusSummary !== undefined ? opts.statusSummary : bot.statusSummary;

      sql
        .prepare(
          'UPDATE bots SET state_json = ?, status_summary = ?, status = ?, wakeups_json = ?, next_run_at = ?, updated_at = ? WHERE id = ?',
        )
        .run(serialised, nextSummary, nextStatus, nextWakeupsJson, nextRunAt, now, id);

      const updated = getBot(id)!;
      return { ok: true, bot: updated, state: nextState };
    });
  };

  const deleteBot = (id: string): boolean => {
    const res = sql.prepare('DELETE FROM bots WHERE id = ?').run(id);
    return Number(res.changes ?? 0) > 0;
  };

  // --- Bot Threads (rotation lineage) ---

  const getBotThread = (threadId: string): BotThreadRecord | null => {
    const row = sql
      .prepare('SELECT * FROM bot_threads WHERE thread_id = ?')
      .get(threadId) as BotThreadRow | undefined;
    return row ? mapThreadRow(row) : null;
  };

  const retireBotThread = (threadId: string, retiredAt: number): boolean => {
    const res = sql
      .prepare('UPDATE bot_threads SET retired_at = COALESCE(retired_at, ?) WHERE thread_id = ?')
      .run(retiredAt, threadId);
    return Number(res.changes ?? 0) > 0;
  };

  const rotateBotThreadTx = (input: {
    botId: string;
    oldThreadId: string | null;
    newThreadId: string;
    nextGeneration: number;
    providerId: string;
    executorChoiceJson?: string;
    nowMs: number;
  }): BotRecord | null => {
    return tx(() => {
      const existing = getBot(input.botId);
      if (!existing) return null;

      if (input.oldThreadId) {
        sql
          .prepare('UPDATE bot_threads SET retired_at = COALESCE(retired_at, ?) WHERE thread_id = ?')
          .run(input.nowMs, input.oldThreadId);
      }

      const nextExecutorJson = input.executorChoiceJson ?? existing.executorChoiceJson;
      sql
        .prepare(
          `UPDATE bots
           SET thread_id = ?, thread_generation = ?, provider_id = ?, executor_choice_json = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          input.newThreadId,
          input.nextGeneration,
          input.providerId,
          nextExecutorJson,
          input.nowMs,
          input.botId,
        );

      sql
        .prepare(
          `INSERT OR REPLACE INTO bot_threads (thread_id, bot_id, generation, provider_id, created_at, retired_at)
           VALUES (?, ?, ?, ?, ?, NULL)`,
        )
        .run(input.newThreadId, input.botId, input.nextGeneration, input.providerId, input.nowMs);

      return getBot(input.botId);
    });
  };

  const listBotThreads = (botId: string): BotThreadRecord[] => {
    const rows = sql
      .prepare('SELECT * FROM bot_threads WHERE bot_id = ? ORDER BY generation DESC, created_at DESC')
      .all(botId) as BotThreadRow[];
    return rows.map(mapThreadRow);
  };

  // --- Inline Drafts (::bot-draft) ---

  const getDraft = (id: string): BotDraftRecord | null => {
    const row = sql.prepare('SELECT * FROM bot_drafts WHERE id = ?').get(id) as BotDraftRow | undefined;
    return row ? mapDraftRow(row) : null;
  };

  const createDraft = (input: CreateDraftInput): BotDraftRecord => {
    const id = input.id ?? `drf_${randomUUID().slice(0, 12)}`;
    sql
      .prepare(
        `INSERT INTO bot_drafts (id, bot_id, title, body, link, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.botId, input.title, input.body, input.link ?? null, input.createdAt);
    return getDraft(id)!;
  };

  // --- Runs ---

  const getRun = (id: string): BotRunRecord | null => {
    const row = sql.prepare('SELECT * FROM bot_runs WHERE id = ?').get(id) as BotRunRow | undefined;
    return row ? mapRunRow(row) : null;
  };

  const createRun = (input: CreateRunInput): BotRunRecord => {
    const id = input.id ?? `run_${randomUUID().slice(0, 12)}`;
    sql
      .prepare(
        `INSERT INTO bot_runs (
          id, bot_id, trigger, kind, status, summary, error, started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.botId,
        input.trigger,
        input.kind ?? 'llm_turn',
        input.status,
        input.summary ?? null,
        input.error ?? null,
        input.startedAt,
        input.finishedAt ?? null,
      );
    return getRun(id)!;
  };

  const finishRun = (
    runId: string,
    patch: {
      status: BotRunStatus;
      summary?: string | null;
      error?: string | null;
      finishedAt: number;
      onlyIfRunning?: boolean;
    },
  ): BotRunRecord | null => {
    const whereClause = patch.onlyIfRunning ? "WHERE id = ? AND status = 'running'" : 'WHERE id = ?';
    sql
      .prepare(
        `UPDATE bot_runs
         SET status = ?,
             summary = COALESCE(?, summary),
             error = COALESCE(?, error),
             finished_at = COALESCE(finished_at, ?)
         ${whereClause}`,
      )
      .run(patch.status, patch.summary ?? null, patch.error ?? null, patch.finishedAt, runId);
    return getRun(runId);
  };

  const listRuns = (botId: string, limit = 50): BotRunRecord[] => {
    const rows = sql
      .prepare('SELECT * FROM bot_runs WHERE bot_id = ? ORDER BY started_at DESC LIMIT ?')
      .all(botId, limit) as BotRunRow[];
    return rows.map(mapRunRow);
  };

  const getLatestRun = (botId: string): BotRunRecord | null => {
    const row = sql
      .prepare('SELECT * FROM bot_runs WHERE bot_id = ? ORDER BY started_at DESC LIMIT 1')
      .get(botId) as BotRunRow | undefined;
    return row ? mapRunRow(row) : null;
  };

  const listLatestRunStatuses = (): Map<string, BotRunStatus> => {
    const rows = sql
      .prepare(
        `SELECT bot_id, status
         FROM (
           SELECT bot_id, status, ROW_NUMBER() OVER (PARTITION BY bot_id ORDER BY started_at DESC, rowid DESC) AS rn
           FROM bot_runs
         )
         WHERE rn = 1`,
      )
      .all() as Array<{ bot_id: string; status: BotRunStatus }>;
    return new Map(rows.map(r => [r.bot_id, r.status]));
  };

  const listRunningRuns = (): BotRunRecord[] => {
    const rows = sql
      .prepare("SELECT * FROM bot_runs WHERE status = 'running' ORDER BY started_at ASC")
      .all() as BotRunRow[];
    return rows.map(mapRunRow);
  };

  return {
    getBot,
    getBotByThreadId,
    listBots,
    listLinkedBots,
    listDueBots,
    listDeferredPushBots,
    listReviewDueBots,
    countAdmissionsByBotId,
    createBot,
    updateBot,
    clearBotAttention,
    advanceNextRunAt,
    mergeBotState,
    deleteBot,
    getBotThread,
    retireBotThread,
    rotateBotThreadTx,
    listBotThreads,
    getDraft,
    createDraft,
    getRun,
    createRun,
    finishRun,
    listRuns,
    getLatestRun,
    listLatestRunStatuses,
    listRunningRuns,
  };
}

export type BotStore = ReturnType<typeof createBotStore>;
