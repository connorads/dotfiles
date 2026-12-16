import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { Effect, Layer } from 'effect';
import {
  RUN_CHANGED_CHANNEL,
  callDurabilitySchema,
  callKindSchema,
  callStatusSchema,
  runStatusSchema,
  type CallView,
  type RunSummary,
  type RunView,
} from '../contracts.ts';
import { Ledger, type LedgerInterface } from './ports.ts';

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
];

const DEFAULT_LOG_THROTTLE_MS = 250;
const DEFAULT_MAX_LOG_LINES = 500;
const THREAD_RUNS_LIMIT = 50;

interface RunRow {
  id: string;
  origin_thread_id: string;
  project_id: string | null;
  environment_id: string | null;
  label: string;
  status: string;
  phase: string | null;
  backgrounded: number;
  started_at: number;
  updated_at: number;
  finished_at: number | null;
  return_bytes: number | null;
  spilled_path: string | null;
  error: string | null;
  logs: string;
}

interface CallRow {
  run_id: string;
  id: string;
  seq: number;
  kind: string;
  durability: string;
  label: string;
  phase: string | null;
  status: string;
  provider_id: string | null;
  model: string | null;
  reasoning_level: string | null;
  thread_id: string | null;
  worktree_branch: string | null;
  clamped_full: number;
  breaker_tripped: number;
  started_at: number;
  finished_at: number | null;
  error: string | null;
}

interface SummaryRow extends RunRow {
  call_count: number;
  running_call_count: number;
}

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
  kind: callKindSchema.parse(row.kind),
  durability: callDurabilitySchema.parse(row.durability),
  label: row.label,
  phase: row.phase,
  status: callStatusSchema.parse(row.status),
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
});

const toRunView = (row: RunRow, calls: ReadonlyArray<CallRow>): RunView => ({
  id: row.id,
  originThreadId: row.origin_thread_id,
  projectId: row.project_id,
  environmentId: row.environment_id,
  label: row.label,
  status: runStatusSchema.parse(row.status),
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
});

const toSummary = (row: SummaryRow): RunSummary => ({
  id: row.id,
  label: row.label,
  status: runStatusSchema.parse(row.status),
  phase: row.phase,
  backgrounded: row.backgrounded !== 0,
  startedAt: row.started_at,
  updatedAt: row.updated_at,
  finishedAt: row.finished_at,
  callCount: row.call_count,
  runningCallCount: row.running_call_count,
  error: row.error,
});

type RunPatch = Parameters<LedgerInterface['updateRun']>[1];

const PATCH_COLUMNS: ReadonlyArray<readonly [keyof RunPatch, string, (value: never) => SqlParam]> = [
  ['status', 'status', (v: string) => v],
  ['phase', 'phase', (v: string | null) => v],
  ['backgrounded', 'backgrounded', (v: boolean) => (v ? 1 : 0)],
  ['updatedAt', 'updated_at', (v: number) => v],
  ['finishedAt', 'finished_at', (v: number | null) => v],
  ['returnBytes', 'return_bytes', (v: number | null) => v],
  ['spilledPath', 'spilled_path', (v: string | null) => v],
  ['error', 'error', (v: string | null) => v],
];

/** Runs the idempotent schema statements. Safe on a database `bb.storage.migrate` already prepared. */
export function ensureLedgerSchema(db: LedgerSql): void {
  for (const statement of LEDGER_MIGRATIONS) db.exec(statement);
}

/**
 * Builds the ledger over an open SQLite handle.
 * Status, phase and call changes publish `RUN_CHANGED_CHANNEL` at once; log appends are coalesced per run.
 */
export function createSqliteLedger(
  db: LedgerSql,
  publish: LedgerPublish,
  options: LedgerOptions = {},
): LedgerInterface & { readonly flush: () => void } {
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
  const selectRun = db.prepare(`SELECT * FROM cm_runs WHERE id = ?`);
  const selectCalls = db.prepare(`SELECT * FROM cm_calls WHERE run_id = ? ORDER BY seq ASC, id ASC`);
  const selectLogs = db.prepare(`SELECT logs, origin_thread_id FROM cm_runs WHERE id = ?`);
  const writeLogs = db.prepare(`UPDATE cm_runs SET logs = ? WHERE id = ?`);
  const selectThreadRuns = db.prepare(
    `SELECT r.*,
       (SELECT COUNT(*) FROM cm_calls c WHERE c.run_id = r.id) AS call_count,
       (SELECT COUNT(*) FROM cm_calls c WHERE c.run_id = r.id AND c.status IN ('running', 'retrying')) AS running_call_count
     FROM cm_runs r WHERE r.origin_thread_id = ? ORDER BY r.started_at DESC, r.id DESC LIMIT ${THREAD_RUNS_LIMIT}`,
  );
  const selectRunning = db.prepare(`SELECT * FROM cm_runs WHERE status = 'running' ORDER BY started_at ASC`);
  const selectThreadOf = db.prepare(`SELECT origin_thread_id FROM cm_runs WHERE id = ?`);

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

  const threadOf = (runId: string): string | null => {
    const row = selectThreadOf.get(runId) as { origin_thread_id: string } | undefined;
    return row?.origin_thread_id ?? null;
  };

  const readRun = (runId: string): RunView | null => {
    const row = selectRun.get(runId) as RunRow | undefined;
    if (row === undefined) return null;
    return toRunView(row, selectCalls.all(runId) as CallRow[]);
  };

  const createRun: LedgerInterface['createRun'] = (run) =>
    Effect.sync(() => {
      const logs = run.logs.slice(-maxLogLines);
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
        JSON.stringify(logs),
      );
      for (const call of run.calls) writeCall(run.id, call);
      signal(run.id, run.originThreadId);
    });

  const updateRun: LedgerInterface['updateRun'] = (runId, patch) =>
    Effect.sync(() => {
      const sets: string[] = [];
      const params: SqlParam[] = [];
      for (const [key, column, encode] of PATCH_COLUMNS) {
        if (!Object.hasOwn(patch, key)) continue;
        const value = patch[key];
        if (value === undefined) continue;
        sets.push(`${column} = ?`);
        params.push((encode as (v: unknown) => SqlParam)(value));
      }
      if (sets.length === 0) return;
      db.prepare(`UPDATE cm_runs SET ${sets.join(', ')} WHERE id = ?`).run(...params, runId);
      const threadId = threadOf(runId);
      if (threadId !== null) signal(runId, threadId);
    });

  const appendLog: LedgerInterface['appendLog'] = (runId, line) =>
    Effect.sync(() => {
      const row = selectLogs.get(runId) as { logs: string; origin_thread_id: string } | undefined;
      if (row === undefined) return;
      const logs = parseLogs(row.logs);
      logs.push(line);
      writeLogs.run(JSON.stringify(logs.slice(-maxLogLines)), runId);
      signalLog(runId, row.origin_thread_id);
    });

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
  };

  const upsertCall: LedgerInterface['upsertCall'] = (runId, call) =>
    Effect.sync(() => {
      const threadId = threadOf(runId);
      if (threadId === null) return;
      writeCall(runId, call);
      signal(runId, threadId);
    });

  const getRun: LedgerInterface['getRun'] = (runId) => Effect.sync(() => readRun(runId));

  const listRunsForThread: LedgerInterface['listRunsForThread'] = (threadId) =>
    Effect.sync(() => (selectThreadRuns.all(threadId) as SummaryRow[]).map(toSummary));

  const listRunningRuns: LedgerInterface['listRunningRuns'] = () =>
    Effect.sync(() =>
      (selectRunning.all() as RunRow[]).map((row) => toRunView(row, selectCalls.all(row.id) as CallRow[])),
    );

  /** Sends every pending coalesced log signal now. Call on dispose. */
  const flush = (): void => {
    for (const [runId, pending] of Array.from(pendingLogSignals)) {
      clearTimeout(pending.timer);
      pendingLogSignals.delete(runId);
      publish(RUN_CHANGED_CHANNEL, { runId, threadId: pending.threadId });
    }
  };

  return { createRun, updateRun, appendLog, upsertCall, getRun, listRunsForThread, listRunningRuns, flush };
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
