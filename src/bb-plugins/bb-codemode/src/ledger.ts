import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { Effect, Layer } from 'effect';
import { z } from 'zod';
import {
  RUN_CHANGED_CHANNEL,
  callDurabilitySchema,
  callKindSchema,
  callStatusSchema,
  runStatusSchema,
  type CallView,
  type JournalEntryRecord,
  type RunSummary,
  type RunView,
} from '../contracts.ts';
import { Ledger, type LedgerInterface, type WorktreeRecord } from './ports.ts';

/**
 * SQLite run ledger. Synchronous SQLite calls are wrapped in `Effect.sync`.
 * better-sqlite3 (production) and node:sqlite (tests) both satisfy `LedgerSql`.
 */

type SqlParam = string | number | null;

export interface LedgerSql {
  exec(sql: string): unknown;
  prepare(sql: string): {
    run(...params: SqlParam[]): unknown;
    get(...params: SqlParam[]): unknown;
    all(...params: SqlParam[]): unknown[];
  };
}

export type LedgerPublish = (channel: string, payload: { readonly runId: string; readonly threadId: string }) => void;

export interface LedgerOptions {
  /** Trailing window that coalesces log-only change signals per run. Status and call changes publish at once. */
  readonly logThrottleMs?: number;
  /** Oldest log lines are dropped beyond this count. */
  readonly maxLogLines?: number;
}

/** Append-only: a statement's index is its `bb.storage.migrate` id. Every statement is idempotent. */
export const LEDGER_MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS cm_runs (
    id TEXT PRIMARY KEY,
    origin_thread_id TEXT NOT NULL,
    project_id TEXT,
    environment_id TEXT,
    label TEXT NOT NULL,
    status TEXT NOT NULL,
    phase TEXT,
    backgrounded INTEGER NOT NULL DEFAULT 0,
    started_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    finished_at INTEGER,
    return_bytes INTEGER,
    spilled_path TEXT,
    error TEXT,
    logs TEXT NOT NULL DEFAULT '[]'
  )`,
  `CREATE TABLE IF NOT EXISTS cm_calls (
    run_id TEXT NOT NULL REFERENCES cm_runs(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    durability TEXT NOT NULL,
    label TEXT NOT NULL,
    phase TEXT,
    status TEXT NOT NULL,
    provider_id TEXT,
    model TEXT,
    reasoning_level TEXT,
    thread_id TEXT,
    worktree_branch TEXT,
    clamped_full INTEGER NOT NULL DEFAULT 0,
    breaker_tripped INTEGER NOT NULL DEFAULT 0,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    error TEXT,
    PRIMARY KEY (run_id, id)
  )`,
  `CREATE INDEX IF NOT EXISTS cm_runs_thread ON cm_runs (origin_thread_id, started_at)`,
  `CREATE INDEX IF NOT EXISTS cm_runs_status ON cm_runs (status)`,
  `CREATE TABLE IF NOT EXISTS cm_run_meta (
    run_id TEXT PRIMARY KEY REFERENCES cm_runs(id) ON DELETE CASCADE,
    resumed_from_run_id TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS cm_journal (
    run_id TEXT NOT NULL REFERENCES cm_runs(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    durability TEXT NOT NULL,
    label TEXT NOT NULL,
    args_hash TEXT NOT NULL,
    status TEXT NOT NULL,
    result_json TEXT,
    error TEXT,
    thread_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (run_id, seq)
  )`,
  `CREATE TABLE IF NOT EXISTS cm_call_meta (
    run_id TEXT NOT NULL,
    id TEXT NOT NULL,
    cached INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (run_id, id)
  )`,
  `CREATE TABLE IF NOT EXISTS cm_run_result (
    run_id TEXT PRIMARY KEY REFERENCES cm_runs(id) ON DELETE CASCADE,
    result_json TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS cm_journal_input (
    run_id TEXT NOT NULL REFERENCES cm_runs(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    input_json TEXT,
    PRIMARY KEY (run_id, seq)
  )`,
  `CREATE TABLE IF NOT EXISTS cm_worktrees (
    environment_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    branch TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS cm_worktrees_run ON cm_worktrees (run_id)`,
];

const DEFAULT_LOG_THROTTLE_MS = 250;
const DEFAULT_MAX_LOG_LINES = 500;
const THREAD_RUNS_LIMIT = 50;

const runRowSchema = z.object({
  id: z.string(),
  origin_thread_id: z.string(),
  project_id: z.string().nullable(),
  environment_id: z.string().nullable(),
  label: z.string(),
  status: runStatusSchema,
  phase: z.string().nullable(),
  backgrounded: z.number(),
  started_at: z.number(),
  updated_at: z.number(),
  finished_at: z.number().nullable(),
  return_bytes: z.number().nullable(),
  spilled_path: z.string().nullable(),
  error: z.string().nullable(),
  logs: z.string(),
  resumed_from_run_id: z.string().nullable().optional(),
  result_json: z.string().nullable().optional(),
});
type RunRow = z.infer<typeof runRowSchema>;

const callRowSchema = z.object({
  id: z.string(),
  seq: z.number(),
  kind: callKindSchema,
  durability: callDurabilitySchema,
  label: z.string(),
  phase: z.string().nullable(),
  status: callStatusSchema,
  provider_id: z.string().nullable(),
  model: z.string().nullable(),
  reasoning_level: z.string().nullable(),
  thread_id: z.string().nullable(),
  worktree_branch: z.string().nullable(),
  clamped_full: z.number(),
  breaker_tripped: z.number(),
  started_at: z.number(),
  finished_at: z.number().nullable(),
  error: z.string().nullable(),
  cached: z.number(),
});
type CallRow = z.infer<typeof callRowSchema>;

const journalRowSchema = z.object({
  run_id: z.string(),
  seq: z.number(),
  kind: callKindSchema,
  durability: callDurabilitySchema,
  label: z.string(),
  args_hash: z.string(),
  status: callStatusSchema,
  input_json: z.string().nullable().optional(),
  result_json: z.string().nullable(),
  error: z.string().nullable(),
  thread_id: z.string().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
});
type JournalRow = z.infer<typeof journalRowSchema>;

const summaryRowSchema = runRowSchema.extend({
  call_count: z.number(),
  running_call_count: z.number(),
});
type SummaryRow = z.infer<typeof summaryRowSchema>;

const logsRowSchema = z.object({ logs: z.string(), origin_thread_id: z.string() });
const threadRowSchema = z.object({ origin_thread_id: z.string() });

const worktreeRowSchema = z.object({
  environment_id: z.string(),
  run_id: z.string(),
  branch: z.string(),
  created_at: z.number(),
});

const toWorktreeRecord = (row: z.infer<typeof worktreeRowSchema>): WorktreeRecord => ({
  environmentId: row.environment_id,
  runId: row.run_id,
  branch: row.branch,
  createdAt: row.created_at,
});

const decodeRow = <T>(schema: z.ZodType<T>, row: unknown): T | null =>
  row === undefined ? null : schema.parse(row);

const decodeRows = <T>(schema: z.ZodType<T>, rows: ReadonlyArray<unknown>): T[] =>
  rows.map((row) => schema.parse(row));

const parseLogs = (raw: string): string[] => {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((line): line is string => typeof line === 'string') : [];
  } catch {
    return [];
  }
};

const toCallView = (row: CallRow): CallView => ({
  id: row.id,
  seq: row.seq,
  kind: row.kind,
  durability: row.durability,
  label: row.label,
  phase: row.phase,
  status: row.status,
  providerId: row.provider_id,
  model: row.model,
  reasoningLevel: row.reasoning_level,
  threadId: row.thread_id,
  worktreeBranch: row.worktree_branch,
  clampedFull: row.clamped_full !== 0,
  breakerTripped: row.breaker_tripped !== 0,
  startedAt: row.started_at,
  finishedAt: row.finished_at,
  error: row.error,
  cached: row.cached !== 0,
});

const toJournalEntry = (row: JournalRow): JournalEntryRecord => ({
  runId: row.run_id,
  seq: row.seq,
  kind: row.kind,
  durability: row.durability,
  label: row.label,
  argsHash: row.args_hash,
  status: row.status,
  inputJson: row.input_json ?? null,
  resultJson: row.result_json,
  error: row.error,
  threadId: row.thread_id,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const toRunView = (row: RunRow, calls: ReadonlyArray<CallRow>): RunView => ({
  id: row.id,
  originThreadId: row.origin_thread_id,
  projectId: row.project_id,
  environmentId: row.environment_id,
  label: row.label,
  status: row.status,
  phase: row.phase,
  backgrounded: row.backgrounded !== 0,
  startedAt: row.started_at,
  updatedAt: row.updated_at,
  finishedAt: row.finished_at,
  returnBytes: row.return_bytes,
  spilledPath: row.spilled_path,
  error: row.error,
  logs: parseLogs(row.logs),
  calls: calls.map(toCallView),
  resumedFromRunId: row.resumed_from_run_id ?? null,
  resultJson: row.result_json ?? null,
});

const toSummary = (row: SummaryRow): RunSummary => ({
  id: row.id,
  label: row.label,
  status: row.status,
  phase: row.phase,
  backgrounded: row.backgrounded !== 0,
  startedAt: row.started_at,
  updatedAt: row.updated_at,
  finishedAt: row.finished_at,
  callCount: row.call_count,
  runningCallCount: row.running_call_count,
  error: row.error,
  resumedFromRunId: row.resumed_from_run_id ?? null,
});

/** Runs the idempotent schema statements. Safe on a database `bb.storage.migrate` already prepared. */
export function ensureLedgerSchema(db: LedgerSql): void {
  for (const statement of LEDGER_MIGRATIONS) db.exec(statement);
}

export interface SqliteLedger extends LedgerInterface {
  readonly flush: () => void;
}

/**
 * Builds the ledger over an open SQLite handle.
 * Status, phase and call changes publish `RUN_CHANGED_CHANNEL` at once; log appends are coalesced per run.
 */
export function createSqliteLedger(
  db: LedgerSql,
  publish: LedgerPublish,
  options: LedgerOptions = {},
): SqliteLedger {
  ensureLedgerSchema(db);
  const logThrottleMs = options.logThrottleMs ?? DEFAULT_LOG_THROTTLE_MS;
  const maxLogLines = options.maxLogLines ?? DEFAULT_MAX_LOG_LINES;

  const insertRun = db.prepare(
    `INSERT INTO cm_runs (id, origin_thread_id, project_id, environment_id, label, status, phase, backgrounded,
       started_at, updated_at, finished_at, return_bytes, spilled_path, error, logs)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       origin_thread_id = excluded.origin_thread_id, project_id = excluded.project_id,
       environment_id = excluded.environment_id, label = excluded.label, status = excluded.status,
       phase = excluded.phase, backgrounded = excluded.backgrounded, started_at = excluded.started_at,
       updated_at = excluded.updated_at, finished_at = excluded.finished_at, return_bytes = excluded.return_bytes,
       spilled_path = excluded.spilled_path, error = excluded.error, logs = excluded.logs`,
  );
  const upsertRunMeta = db.prepare(
    `INSERT INTO cm_run_meta (run_id, resumed_from_run_id)
     VALUES (?, ?)
     ON CONFLICT(run_id) DO UPDATE SET resumed_from_run_id = excluded.resumed_from_run_id`,
  );
  const upsertRunResult = db.prepare(
    `INSERT INTO cm_run_result (run_id, result_json)
     VALUES (?, ?)
     ON CONFLICT(run_id) DO UPDATE SET result_json = excluded.result_json`,
  );
  const upsertCallStmt = db.prepare(
    `INSERT INTO cm_calls (run_id, id, seq, kind, durability, label, phase, status, provider_id, model,
       reasoning_level, thread_id, worktree_branch, clamped_full, breaker_tripped, started_at, finished_at, error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(run_id, id) DO UPDATE SET
       seq = excluded.seq, kind = excluded.kind, durability = excluded.durability, label = excluded.label,
       phase = excluded.phase, status = excluded.status, provider_id = excluded.provider_id, model = excluded.model,
       reasoning_level = excluded.reasoning_level, thread_id = excluded.thread_id,
       worktree_branch = excluded.worktree_branch, clamped_full = excluded.clamped_full,
       breaker_tripped = excluded.breaker_tripped, started_at = excluded.started_at,
       finished_at = excluded.finished_at, error = excluded.error`,
  );
  const upsertCallMetaStmt = db.prepare(
    `INSERT INTO cm_call_meta (run_id, id, cached)
     VALUES (?, ?, ?)
     ON CONFLICT(run_id, id) DO UPDATE SET cached = excluded.cached`,
  );
  const upsertJournalStmt = db.prepare(
    `INSERT INTO cm_journal (run_id, seq, kind, durability, label, args_hash, status, result_json, error,
       thread_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(run_id, seq) DO UPDATE SET
       kind = excluded.kind, durability = excluded.durability, label = excluded.label,
       args_hash = excluded.args_hash, status = excluded.status, result_json = excluded.result_json,
       error = excluded.error, thread_id = excluded.thread_id, updated_at = excluded.updated_at`,
  );
  const upsertJournalInputStmt = db.prepare(
    `INSERT INTO cm_journal_input (run_id, seq, input_json)
     VALUES (?, ?, ?)
     ON CONFLICT(run_id, seq) DO UPDATE SET input_json = excluded.input_json`,
  );
  const selectRun = db.prepare(
    `SELECT r.*, m.resumed_from_run_id, res.result_json
     FROM cm_runs r
     LEFT JOIN cm_run_meta m ON m.run_id = r.id
     LEFT JOIN cm_run_result res ON res.run_id = r.id
     WHERE r.id = ?`,
  );
  const selectCalls = db.prepare(
    `SELECT c.*, COALESCE(cm.cached, 0) AS cached
     FROM cm_calls c
     LEFT JOIN cm_call_meta cm ON cm.run_id = c.run_id AND cm.id = c.id
     WHERE c.run_id = ?
     ORDER BY c.seq ASC, c.id ASC`,
  );
  const selectJournal = db.prepare(
    `SELECT j.*, ji.input_json
     FROM cm_journal j
     LEFT JOIN cm_journal_input ji ON ji.run_id = j.run_id AND ji.seq = j.seq
     WHERE j.run_id = ?
     ORDER BY j.seq ASC`,
  );
  const selectLogs = db.prepare(`SELECT logs, origin_thread_id FROM cm_runs WHERE id = ?`);
  const writeLogs = db.prepare(`UPDATE cm_runs SET logs = ? WHERE id = ?`);
  const selectThreadRuns = db.prepare(
    `SELECT r.*, m.resumed_from_run_id,
       (SELECT COUNT(*) FROM cm_calls c WHERE c.run_id = r.id) AS call_count,
       (SELECT COUNT(*) FROM cm_calls c WHERE c.run_id = r.id AND c.status IN ('running', 'retrying')) AS running_call_count
     FROM cm_runs r
     LEFT JOIN cm_run_meta m ON m.run_id = r.id
     WHERE r.origin_thread_id = ? ORDER BY r.started_at DESC, r.id DESC LIMIT ${THREAD_RUNS_LIMIT}`,
  );
  const selectRunning = db.prepare(
    `SELECT r.*, m.resumed_from_run_id, res.result_json
     FROM cm_runs r
     LEFT JOIN cm_run_meta m ON m.run_id = r.id
     LEFT JOIN cm_run_result res ON res.run_id = r.id
     WHERE r.status = 'running'
     ORDER BY r.started_at ASC`,
  );
  const selectThreadOf = db.prepare(`SELECT origin_thread_id FROM cm_runs WHERE id = ?`);
  const updateProgressStmt = db.prepare(
    `UPDATE cm_runs SET
       updated_at = ?,
       phase = CASE WHEN ? = 1 THEN ? ELSE phase END,
       backgrounded = COALESCE(?, backgrounded)
     WHERE id = ?`,
  );
  const finishRunStmt = db.prepare(
    `UPDATE cm_runs SET status = ?, finished_at = ?, updated_at = ?, error = ?, return_bytes = ?, spilled_path = ?
     WHERE id = ?`,
  );
  const touchRunStmt = db.prepare(`UPDATE cm_runs SET updated_at = ? WHERE id = ?`);
  const upsertWorktreeStmt = db.prepare(
    `INSERT INTO cm_worktrees (environment_id, run_id, branch, created_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(environment_id) DO UPDATE SET
       run_id = excluded.run_id, branch = excluded.branch, created_at = excluded.created_at`,
  );
  const deleteWorktreeStmt = db.prepare(`DELETE FROM cm_worktrees WHERE environment_id = ?`);
  const selectRunWorktrees = db.prepare(
    `SELECT * FROM cm_worktrees WHERE run_id = ? ORDER BY created_at ASC, environment_id ASC`,
  );
  const selectAllWorktrees = db.prepare(
    `SELECT * FROM cm_worktrees ORDER BY created_at ASC, environment_id ASC`,
  );

  const transaction = <A>(body: () => A): A => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = body();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };

  const pendingLogSignals = new Map<string, { threadId: string; timer: ReturnType<typeof setTimeout> }>();

  const signal = (runId: string, threadId: string): void => {
    const pending = pendingLogSignals.get(runId);
    if (pending !== undefined) {
      clearTimeout(pending.timer);
      pendingLogSignals.delete(runId);
    }
    publish(RUN_CHANGED_CHANNEL, { runId, threadId });
  };

  const signalLog = (runId: string, threadId: string): void => {
    if (logThrottleMs <= 0) return signal(runId, threadId);
    if (pendingLogSignals.has(runId)) return;
    const timer = setTimeout(() => {
      pendingLogSignals.delete(runId);
      publish(RUN_CHANGED_CHANNEL, { runId, threadId });
    }, logThrottleMs);
    timer.unref?.();
    pendingLogSignals.set(runId, { threadId, timer });
  };

  const threadOf = (runId: string): string | null =>
    decodeRow(threadRowSchema, selectThreadOf.get(runId))?.origin_thread_id ?? null;

  const readCalls = (runId: string): CallRow[] => decodeRows(callRowSchema, selectCalls.all(runId));

  const readRun = (runId: string): RunView | null => {
    const row = decodeRow(runRowSchema, selectRun.get(runId));
    return row === null ? null : toRunView(row, readCalls(runId));
  };

  const writeCall = (runId: string, call: CallView): void => {
    upsertCallStmt.run(
      runId,
      call.id,
      call.seq,
      call.kind,
      call.durability,
      call.label,
      call.phase,
      call.status,
      call.providerId,
      call.model,
      call.reasoningLevel,
      call.threadId,
      call.worktreeBranch,
      call.clampedFull ? 1 : 0,
      call.breakerTripped ? 1 : 0,
      call.startedAt,
      call.finishedAt,
      call.error,
    );
    upsertCallMetaStmt.run(runId, call.id, call.cached === true ? 1 : 0);
  };

  const writeJournal = (entry: JournalEntryRecord): void => {
    upsertJournalStmt.run(
      entry.runId,
      entry.seq,
      entry.kind,
      entry.durability,
      entry.label,
      entry.argsHash,
      entry.status,
      entry.resultJson,
      entry.error,
      entry.threadId,
      entry.createdAt,
      entry.updatedAt,
    );
    if (entry.inputJson !== undefined) {
      upsertJournalInputStmt.run(entry.runId, entry.seq, entry.inputJson);
    }
  };

  const createRun: LedgerInterface['createRun'] = (run) =>
    Effect.sync(() => {
      transaction(() => {
        insertRun.run(
          run.id,
          run.originThreadId,
          run.projectId,
          run.environmentId,
          run.label,
          run.status,
          run.phase,
          run.backgrounded ? 1 : 0,
          run.startedAt,
          run.updatedAt,
          run.finishedAt,
          run.returnBytes,
          run.spilledPath,
          run.error,
          JSON.stringify(run.logs.slice(-maxLogLines)),
        );
        upsertRunMeta.run(run.id, run.resumedFromRunId ?? null);
        if (run.resultJson !== undefined) upsertRunResult.run(run.id, run.resultJson);
        for (const call of run.calls) writeCall(run.id, call);
      });
      signal(run.id, run.originThreadId);
    });

  const updateRun: LedgerInterface['updateRun'] = (runId, patch) =>
    Effect.sync(() => {
      const threadId = threadOf(runId);
      if (threadId === null) return;
      const backgrounded = patch.backgrounded === undefined ? null : Number(patch.backgrounded);
      updateProgressStmt.run(patch.updatedAt, patch.phase === undefined ? 0 : 1, patch.phase ?? null, backgrounded, runId);
      signal(runId, threadId);
    });

  const finishRun: LedgerInterface['finishRun'] = (runId, finish, resultJson) =>
    Effect.sync(() => {
      const threadId = threadOf(runId);
      if (threadId === null) return;
      transaction(() => {
        finishRunStmt.run(
          finish.status,
          finish.finishedAt,
          finish.updatedAt,
          finish.error,
          finish.returnBytes ?? null,
          finish.spilledPath ?? null,
          runId,
        );
        upsertRunResult.run(runId, resultJson);
      });
      signal(runId, threadId);
    });

  const appendLog: LedgerInterface['appendLog'] = (runId, line) =>
    Effect.sync(() => {
      const row = decodeRow(logsRowSchema, selectLogs.get(runId));
      if (row === null) return;
      const logs = parseLogs(row.logs);
      logs.push(line);
      writeLogs.run(JSON.stringify(logs.slice(-maxLogLines)), runId);
      signalLog(runId, row.origin_thread_id);
    });

  const upsertCall: LedgerInterface['upsertCall'] = (runId, call) =>
    Effect.sync(() => {
      const threadId = threadOf(runId);
      if (threadId === null) return;
      transaction(() => writeCall(runId, call));
      signal(runId, threadId);
    });

  const settleCall: LedgerInterface['settleCall'] = (runId, call, journalEntry, updatedAt) =>
    Effect.sync(() => {
      const threadId = threadOf(runId);
      if (threadId === null) return;
      transaction(() => {
        writeCall(runId, call);
        if (journalEntry !== null) writeJournal(journalEntry);
        touchRunStmt.run(updatedAt, runId);
      });
      signal(runId, threadId);
    });

  const recordJournalEntry: LedgerInterface['recordJournalEntry'] = (entry) =>
    Effect.sync(() => {
      if (threadOf(entry.runId) === null) return;
      transaction(() => writeJournal(entry));
    });

  const listJournalEntries: LedgerInterface['listJournalEntries'] = (runId) =>
    Effect.sync(() => decodeRows(journalRowSchema, selectJournal.all(runId)).map(toJournalEntry));

  const getRun: LedgerInterface['getRun'] = (runId) => Effect.sync(() => readRun(runId));

  const listRunsForThread: LedgerInterface['listRunsForThread'] = (threadId) =>
    Effect.sync(() => decodeRows(summaryRowSchema, selectThreadRuns.all(threadId)).map(toSummary));

  const listRunningRuns: LedgerInterface['listRunningRuns'] = () =>
    Effect.sync(() => decodeRows(runRowSchema, selectRunning.all()).map((row) => toRunView(row, readCalls(row.id))));

  const recordWorktree: LedgerInterface['recordWorktree'] = (record) =>
    Effect.sync(() => {
      upsertWorktreeStmt.run(record.environmentId, record.runId, record.branch, record.createdAt);
    });

  const deleteWorktreeRecord: LedgerInterface['deleteWorktreeRecord'] = (environmentId) =>
    Effect.sync(() => {
      deleteWorktreeStmt.run(environmentId);
    });

  const listWorktreesForRun: LedgerInterface['listWorktreesForRun'] = (runId) =>
    Effect.sync(() => decodeRows(worktreeRowSchema, selectRunWorktrees.all(runId)).map(toWorktreeRecord));

  const listAllWorktrees: LedgerInterface['listAllWorktrees'] = () =>
    Effect.sync(() => decodeRows(worktreeRowSchema, selectAllWorktrees.all()).map(toWorktreeRecord));

  /** Sends every pending coalesced log signal now. Call on dispose. */
  const flush = (): void => {
    for (const [runId, pending] of Array.from(pendingLogSignals)) {
      clearTimeout(pending.timer);
      pendingLogSignals.delete(runId);
      publish(RUN_CHANGED_CHANNEL, { runId, threadId: pending.threadId });
    }
  };

  return {
    createRun,
    updateRun,
    finishRun,
    appendLog,
    upsertCall,
    settleCall,
    getRun,
    listRunsForThread,
    listRunningRuns,
    recordJournalEntry,
    listJournalEntries,
    recordWorktree,
    deleteWorktreeRecord,
    listWorktreesForRun,
    listAllWorktrees,
    flush,
  };
}

/** Production layer: the plugin's own database, migrated through `bb.storage.migrate`. */
export const makeLedgerLayer = (bb: BbPluginApi, options: LedgerOptions = {}): Layer.Layer<Ledger> =>
  Layer.effect(
    Ledger,
    Effect.acquireRelease(
      Effect.sync(() => {
        const db = bb.storage.database();
        bb.storage.migrate(db, LEDGER_MIGRATIONS);
        const sql: LedgerSql = { exec: (text) => db.exec(text), prepare: (text) => db.prepare<unknown[]>(text) };
        return createSqliteLedger(sql, (channel, payload) => bb.realtime.publish(channel, payload), options);
      }),
      (ledger) => Effect.sync(() => ledger.flush()),
    ).pipe(Effect.map(({ flush: _flush, ...ledger }) => Ledger.of(ledger))),
  );
