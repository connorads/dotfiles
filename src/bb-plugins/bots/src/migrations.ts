/**
 * Append-only SQLite migrations for bb-plugin-bots.
 * Never reorder or edit shipped statements; append new statements at the end.
 */
export const BOTS_MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS bots (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    template_id TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'done', 'archived')),
    thread_id TEXT UNIQUE,
    project_id TEXT NOT NULL,
    environment_json TEXT NOT NULL,
    visibility TEXT NOT NULL DEFAULT 'hidden' CHECK (visibility IN ('hidden', 'visible')),
    provider_id TEXT NOT NULL,
    model TEXT NOT NULL,
    reasoning_level TEXT NOT NULL,
    service_tier TEXT,
    permission_mode TEXT NOT NULL DEFAULT 'auto' CHECK (permission_mode IN ('accept-edits', 'auto', 'full')),
    executor_choice_json TEXT NOT NULL DEFAULT '{"kind":"default"}',
    instructions TEXT NOT NULL DEFAULT '',
    instructions_digest TEXT NOT NULL DEFAULT '',
    applied_digest TEXT NOT NULL DEFAULT '',
    state_json TEXT NOT NULL DEFAULT '{}',
    status_summary TEXT,
    cron TEXT,
    timezone TEXT NOT NULL DEFAULT 'UTC',
    active_hours_start TEXT,
    active_hours_end TEXT,
    precheck_command TEXT,
    precheck_timeout_ms INTEGER NOT NULL DEFAULT 15000,
    precheck_last_hash TEXT,
    precheck_max_silent_minutes INTEGER,
    clear_context_on_run INTEGER NOT NULL DEFAULT 0 CHECK (clear_context_on_run IN (0, 1)),
    notify_level TEXT NOT NULL DEFAULT 'urgent' CHECK (notify_level IN ('off', 'urgent', 'actionable')),
    next_run_at INTEGER,
    last_run_at INTEGER,
    last_wake_at INTEGER,
    snoozed_until INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_bots_due
    ON bots(status, next_run_at)
    WHERE status = 'active' AND next_run_at IS NOT NULL;`,

  `CREATE TABLE IF NOT EXISTS bot_runs (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    trigger TEXT NOT NULL CHECK (trigger IN ('schedule', 'manual', 'catchup', 'approval')),
    kind TEXT NOT NULL CHECK (kind IN ('precheck', 'llm_turn')),
    status TEXT NOT NULL CHECK (status IN ('running', 'done', 'nothing_to_do', 'failed', 'ran')),
    summary TEXT,
    precheck_hash TEXT,
    error TEXT,
    started_at INTEGER NOT NULL,
    finished_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_bot_runs_bot_started
    ON bot_runs(bot_id, started_at DESC);`,

  `CREATE TABLE IF NOT EXISTS bot_approvals (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    run_id TEXT REFERENCES bot_runs(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    consequence TEXT NOT NULL DEFAULT 'External action',
    action_label TEXT NOT NULL DEFAULT 'Approve',
    payload_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'declined', 'snoozed', 'expired')),
    decision_note TEXT,
    snoozed_until INTEGER,
    expires_at INTEGER,
    created_at INTEGER NOT NULL,
    resolved_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_bot_approvals_bot_status
    ON bot_approvals(bot_id, status, created_at ASC);`,

  `CREATE TABLE IF NOT EXISTS bot_action_tokens (
    nonce TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    approval_id TEXT,
    action TEXT NOT NULL CHECK (action IN ('snooze', 'dismiss')),
    expires_at INTEGER NOT NULL,
    used_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_bot_action_tokens_expires
    ON bot_action_tokens(expires_at);`,

  `CREATE TABLE _v2_tmp_bots AS SELECT * FROM bots;
  CREATE TABLE _v2_tmp_runs AS SELECT * FROM bot_runs;
  CREATE TABLE _v2_tmp_approvals AS SELECT * FROM bot_approvals;
  CREATE TABLE _v2_tmp_tokens AS SELECT * FROM bot_action_tokens;

  DROP TABLE bot_action_tokens;
  DROP TABLE bot_approvals;
  DROP TABLE bot_runs;
  DROP TABLE bots;

  CREATE TABLE bots (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'watching' CHECK (status IN ('checking', 'watching', 'blocked', 'paused', 'done', 'archived')),
    thread_id TEXT UNIQUE,
    thread_generation INTEGER NOT NULL DEFAULT 1,
    project_id TEXT NOT NULL,
    origin_thread_id TEXT,
    origin_project_id TEXT,
    environment_json TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    executor_choice_json TEXT NOT NULL DEFAULT '{"kind":"default"}',
    agreement TEXT NOT NULL DEFAULT '',
    state_json TEXT NOT NULL DEFAULT '{}',
    status_summary TEXT,
    cron TEXT,
    timezone TEXT NOT NULL DEFAULT 'UTC',
    active_hours_start TEXT,
    active_hours_end TEXT,
    wakeups_json TEXT NOT NULL DEFAULT '[]',
    blocker_json TEXT,
    push_enabled INTEGER NOT NULL DEFAULT 1 CHECK (push_enabled IN (0, 1)),
    unread_run_count INTEGER NOT NULL DEFAULT 0,
    busy_retry_count INTEGER NOT NULL DEFAULT 0,
    next_run_at INTEGER,
    last_checked_at INTEGER,
    last_attempt_at INTEGER,
    snoozed_until INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  INSERT INTO bots (
    id, name, status, thread_id, thread_generation, project_id,
    origin_thread_id, origin_project_id, environment_json, provider_id,
    executor_choice_json, agreement, state_json, status_summary,
    cron, timezone, active_hours_start, active_hours_end,
    wakeups_json, blocker_json, push_enabled, unread_run_count, busy_retry_count,
    next_run_at, last_checked_at, last_attempt_at, snoozed_until, created_at, updated_at
  )
  SELECT
    id,
    name,
    CASE WHEN status = 'active' THEN 'watching' ELSE status END,
    thread_id,
    1,
    project_id,
    NULL,
    NULL,
    environment_json,
    provider_id,
    executor_choice_json,
    instructions,
    state_json,
    status_summary,
    cron,
    timezone,
    active_hours_start,
    active_hours_end,
    '[]',
    NULL,
    CASE WHEN notify_level = 'off' THEN 0 ELSE 1 END,
    0,
    0,
    next_run_at,
    last_run_at,
    last_run_at,
    snoozed_until,
    created_at,
    updated_at
  FROM _v2_tmp_bots;

  CREATE INDEX IF NOT EXISTS idx_bots_due
    ON bots(status, next_run_at)
    WHERE status = 'watching' AND next_run_at IS NOT NULL;

  CREATE TABLE bot_runs (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    trigger TEXT NOT NULL CHECK (trigger IN ('schedule', 'manual', 'catchup', 'approval', 'wakeup', 'retry')),
    kind TEXT NOT NULL DEFAULT 'llm_turn' CHECK (kind IN ('llm_turn', 'precheck')),
    status TEXT NOT NULL CHECK (status IN ('running', 'done', 'nothing_to_do', 'failed', 'ran', 'skipped_busy')),
    summary TEXT,
    error TEXT,
    started_at INTEGER NOT NULL,
    finished_at INTEGER
  );

  INSERT INTO bot_runs (id, bot_id, trigger, kind, status, summary, error, started_at, finished_at)
  SELECT id, bot_id, trigger, kind, status, summary, error, started_at, finished_at
  FROM _v2_tmp_runs;

  CREATE INDEX IF NOT EXISTS idx_bot_runs_bot_started
    ON bot_runs(bot_id, started_at DESC);

  CREATE TABLE bot_approvals (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    run_id TEXT REFERENCES bot_runs(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    consequence TEXT NOT NULL DEFAULT 'External action',
    action_label TEXT NOT NULL DEFAULT 'Approve',
    payload_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'declined', 'snoozed', 'expired')),
    decision_note TEXT,
    snoozed_until INTEGER,
    expires_at INTEGER,
    created_at INTEGER NOT NULL,
    resolved_at INTEGER
  );

  INSERT INTO bot_approvals (
    id, bot_id, run_id, title, summary, consequence, action_label,
    payload_json, status, decision_note, snoozed_until, expires_at, created_at, resolved_at
  )
  SELECT
    id, bot_id, run_id, title, summary, consequence, action_label,
    payload_json, status, decision_note, snoozed_until, expires_at, created_at, resolved_at
  FROM _v2_tmp_approvals;

  CREATE INDEX IF NOT EXISTS idx_bot_approvals_bot_status
    ON bot_approvals(bot_id, status, created_at ASC);

  CREATE TABLE bot_action_tokens (
    nonce TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    approval_id TEXT,
    action TEXT NOT NULL CHECK (action IN ('snooze')),
    expires_at INTEGER NOT NULL,
    used_at INTEGER
  );

  INSERT INTO bot_action_tokens (nonce, bot_id, approval_id, action, expires_at, used_at)
  SELECT nonce, bot_id, approval_id, action, expires_at, used_at
  FROM _v2_tmp_tokens
  WHERE action = 'snooze';

  CREATE INDEX IF NOT EXISTS idx_bot_action_tokens_expires
    ON bot_action_tokens(expires_at);

  DROP TABLE _v2_tmp_tokens;
  DROP TABLE _v2_tmp_approvals;
  DROP TABLE _v2_tmp_runs;
  DROP TABLE _v2_tmp_bots;`,

  `CREATE TABLE IF NOT EXISTS bot_threads (
    thread_id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    generation INTEGER NOT NULL,
    provider_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    retired_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_bot_threads_bot_gen
    ON bot_threads(bot_id, generation DESC);
  INSERT OR IGNORE INTO bot_threads (thread_id, bot_id, generation, provider_id, created_at, retired_at)
  SELECT thread_id, id, thread_generation, provider_id, created_at, NULL
  FROM bots
  WHERE thread_id IS NOT NULL;`,

  `CREATE TABLE IF NOT EXISTS bot_alerts (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    run_id TEXT REFERENCES bot_runs(id) ON DELETE SET NULL,
    kind TEXT NOT NULL DEFAULT 'alert' CHECK (kind IN ('draft', 'alert', 'approval')),
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    draft TEXT,
    link TEXT,
    urgent INTEGER NOT NULL DEFAULT 0 CHECK (urgent IN (0, 1)),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'handled', 'snoozed', 'dismissed')),
    snooze_until INTEGER,
    delivery_status TEXT NOT NULL DEFAULT 'pending',
    deliver_after INTEGER,
    created_at INTEGER NOT NULL,
    resolved_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_bot_alerts_bot_status
    ON bot_alerts(bot_id, status, created_at ASC);
  CREATE INDEX IF NOT EXISTS idx_bot_alerts_deferred
    ON bot_alerts(delivery_status, deliver_after)
    WHERE delivery_status = 'deferred' AND deliver_after IS NOT NULL;`,

  `ALTER TABLE bots ADD COLUMN attention_summary TEXT;
  ALTER TABLE bots ADD COLUMN attention_at INTEGER;
  ALTER TABLE bots ADD COLUMN deferred_push_json TEXT;
  CREATE TABLE IF NOT EXISTS bot_drafts (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    link TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_bot_drafts_bot_created
    ON bot_drafts(bot_id, created_at DESC);
  DROP TABLE IF EXISTS bot_action_tokens;
  DROP TABLE IF EXISTS bot_approvals;
  DROP TABLE IF EXISTS bot_alerts;`,

  `ALTER TABLE bots ADD COLUMN review_at INTEGER;
  ALTER TABLE bots ADD COLUMN on_review TEXT CHECK (on_review IN ('done', 'pause'));
  ALTER TABLE bots ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0;`,
];
