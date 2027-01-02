import { z } from 'zod';
import {
  type Captain,
  type CaptainEvent,
  type CaptainEventKind,
  type CaptainId,
  type Decision,
  type DecisionId,
  type DecisionStatus,
  type EffectId,
  type EffectRecord,
  type Goal,
  type GoalId,
  type ThreadId,
  type WorkItem,
  type WorkKey,
} from './domain.ts';

/** Minimal SQLite handle matching both BB's database wrapper (better-sqlite3) and node:sqlite. */
export interface Sql {
  exec(sql: string): unknown;
  prepare(sql: string): {
    run(...params: (string | number | null)[]): unknown;
    get(...params: (string | number | null)[]): unknown;
    all(...params: (string | number | null)[]): unknown[];
  };
}

/** Append-only SQLite migrations: array index is the migration version. */
export const migrations: readonly string[] = [
  `CREATE TABLE captains (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    status_line TEXT,
    settled_at INTEGER,
    wake_cursor INTEGER NOT NULL DEFAULT 0,
    wake_due_at INTEGER,
    wake_in_flight_seq INTEGER,
    max_crew INTEGER NOT NULL,
    settle_ms INTEGER NOT NULL,
    max_hold_ms INTEGER NOT NULL,
    rules_captain TEXT NOT NULL,
    rules_crew TEXT NOT NULL,
    rules_revision INTEGER NOT NULL DEFAULT 1,
    memory TEXT NOT NULL DEFAULT '',
    memory_revision INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    demoted_at INTEGER
  )`,
  `CREATE TABLE work_items (
    captain_id TEXT NOT NULL REFERENCES captains(id),
    key TEXT NOT NULL,
    title TEXT NOT NULL,
    done_when TEXT NOT NULL,
    brief TEXT NOT NULL,
    isolation TEXT NOT NULL,
    base_branch TEXT,
    provider_id TEXT,
    model TEXT,
    thread_id TEXT,
    thread_state TEXT NOT NULL,
    last_active_at INTEGER,
    last_error TEXT,
    quiet_notified_at INTEGER,
    work_state TEXT NOT NULL,
    declared_standing TEXT,
    last_summary TEXT,
    proof TEXT,
    review_rounds INTEGER NOT NULL DEFAULT 0,
    settled_at INTEGER,
    pr_state TEXT NOT NULL DEFAULT 'none',
    pr_url TEXT,
    pr_number INTEGER,
    pr_is_draft INTEGER NOT NULL DEFAULT 0,
    pr_head_sha TEXT,
    pr_checks_status TEXT NOT NULL DEFAULT 'unknown',
    pr_mergeable TEXT NOT NULL DEFAULT 'unknown',
    pr_ci_wakes INTEGER NOT NULL DEFAULT 0,
    pr_review_wakes INTEGER NOT NULL DEFAULT 0,
    pr_last_comment_at TEXT,
    pr_consecutive_misses INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (captain_id, key)
  )`,
  `CREATE INDEX work_items_thread ON work_items (thread_id)`,
  `CREATE TABLE events (
    captain_id TEXT NOT NULL REFERENCES captains(id),
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    work_key TEXT,
    urgent INTEGER NOT NULL DEFAULT 0,
    summary TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (captain_id, seq)
  )`,
  `CREATE TABLE decisions (
    id TEXT PRIMARY KEY,
    captain_id TEXT NOT NULL REFERENCES captains(id),
    revision INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL,
    author TEXT NOT NULL,
    work_key TEXT,
    pr_url TEXT,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    recommendation TEXT,
    proof TEXT,
    risks TEXT,
    options_json TEXT NOT NULL,
    answered_option_id TEXT,
    answered_note TEXT,
    answered_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX decisions_captain ON decisions (captain_id, status, created_at)`,
  `CREATE TABLE goals (
    id TEXT PRIMARY KEY,
    captain_id TEXT NOT NULL REFERENCES captains(id),
    key TEXT NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    baseline REAL,
    current_value REAL,
    target_value REAL,
    unit TEXT,
    guardrail_label TEXT,
    guardrail_min REAL,
    guardrail_max REAL,
    guardrail_value REAL,
    constraints TEXT,
    done_when TEXT NOT NULL,
    status TEXT NOT NULL,
    silent_nudges INTEGER NOT NULL DEFAULT 0,
    measured_nudges INTEGER NOT NULL DEFAULT 0,
    target_held_since INTEGER,
    last_nudge_at INTEGER,
    last_measured_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (captain_id, key)
  )`,
  `CREATE TABLE effects (
    id TEXT PRIMARY KEY,
    captain_id TEXT NOT NULL REFERENCES captains(id),
    decision_id TEXT,
    work_key TEXT,
    kind TEXT NOT NULL,
    state TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    result_json TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE dedupe_keys (
    dedupe_key TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL
  )`,
];

const captainRowSchema = z.object({
  id: z.string(),
  thread_id: z.string(),
  title: z.string(),
  status_line: z.string().nullable(),
  settled_at: z.number().nullable(),
  wake_cursor: z.number(),
  wake_due_at: z.number().nullable(),
  wake_in_flight_seq: z.number().nullable(),
  max_crew: z.number(),
  settle_ms: z.number(),
  max_hold_ms: z.number(),
  rules_captain: z.string(),
  rules_crew: z.string(),
  rules_revision: z.number(),
  memory: z.string(),
  memory_revision: z.number(),
  created_at: z.number(),
  updated_at: z.number(),
  demoted_at: z.number().nullable(),
});

const workItemRowSchema = z.object({
  captain_id: z.string(),
  key: z.string(),
  title: z.string(),
  done_when: z.string(),
  brief: z.string(),
  isolation: z.enum(['worktree', 'reuse', 'adopted']),
  base_branch: z.string().nullable(),
  provider_id: z.string().nullable(),
  model: z.string().nullable(),
  thread_id: z.string().nullable(),
  thread_state: z.enum(['unspawned', 'spawning', 'active', 'idle', 'failed', 'gone']),
  last_active_at: z.number().nullable(),
  last_error: z.string().nullable(),
  quiet_notified_at: z.number().nullable(),
  work_state: z.enum(['open', 'reported', 'settled', 'dropped']),
  declared_standing: z.enum(['ready', 'waiting', 'idle', 'resolved']).nullable(),
  last_summary: z.string().nullable(),
  proof: z.string().nullable(),
  review_rounds: z.number(),
  settled_at: z.number().nullable(),
  pr_state: z.enum(['none', 'watching', 'merged', 'closed']),
  pr_url: z.string().nullable(),
  pr_number: z.number().nullable(),
  pr_is_draft: z.number(),
  pr_head_sha: z.string().nullable(),
  pr_checks_status: z.enum(['unknown', 'pending', 'passing', 'failing']),
  pr_mergeable: z.enum(['unknown', 'mergeable', 'conflicting']),
  pr_ci_wakes: z.number(),
  pr_review_wakes: z.number(),
  pr_last_comment_at: z.string().nullable(),
  pr_consecutive_misses: z.number(),
  created_at: z.number(),
  updated_at: z.number(),
});

const eventKindSchema = z.enum([
  'promoted',
  'demoted',
  'work_dispatched',
  'work_adopted',
  'work_released',
  'crew_reported',
  'crew_idle',
  'crew_failed',
  'crew_quiet',
  'crew_interaction',
  'crew_human_message',
  'pr_notice',
  'pr_closed',
  'decision_opened',
  'decision_answered',
  'decision_withdrawn',
  'goal_nudge',
  'effect_unknown',
]);

const jsonRecordSchema = z.record(z.string(), z.unknown());

const decisionEffectSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('reply') }),
  z.object({
    kind: z.literal('settle_work'),
    workKey: z.string(),
    standing: z.enum(['ready', 'waiting', 'idle', 'resolved']),
  }),
  z.object({ kind: z.literal('merge_pr'), workKey: z.string(), prUrl: z.string(), expectedHeadSha: z.string().optional() }),
  z.object({
    kind: z.literal('apply_rule'),
    target: z.enum(['captain', 'crew']),
    content: z.string(),
    expectedRevision: z.number().optional(),
  }),
  z.object({ kind: z.literal('stop_work'), workKey: z.string() }),
]);

const decisionOptionsSchema = z.array(
  z.object({
    id: z.string(),
    label: z.string(),
    follows: z.string(),
    recommended: z.boolean().optional(),
    danger: z.boolean().optional(),
    declines: z.boolean().optional(),
    effect: decisionEffectSchema.optional(),
  }),
);

const maxSeqRowSchema = z.object({ max_seq: z.number() });

const eventRowSchema = z.object({
  captain_id: z.string(),
  seq: z.number(),
  kind: eventKindSchema,
  work_key: z.string().nullable(),
  urgent: z.number(),
  summary: z.string(),
  payload_json: z.string(),
  at: z.number(),
});

const decisionRowSchema = z.object({
  id: z.string(),
  captain_id: z.string(),
  revision: z.number(),
  status: z.enum(['open', 'answered', 'withdrawn', 'superseded']),
  author: z.enum(['captain', 'crew', 'host']),
  work_key: z.string().nullable(),
  pr_url: z.string().nullable(),
  title: z.string(),
  summary: z.string(),
  recommendation: z.string().nullable(),
  proof: z.string().nullable(),
  risks: z.string().nullable(),
  options_json: z.string(),
  answered_option_id: z.string().nullable(),
  answered_note: z.string().nullable(),
  answered_at: z.number().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
});

const goalRowSchema = z.object({
  id: z.string(),
  captain_id: z.string(),
  key: z.string(),
  kind: z.enum(['metric', 'outcome']),
  title: z.string(),
  baseline: z.number().nullable(),
  current_value: z.number().nullable(),
  target_value: z.number().nullable(),
  unit: z.string().nullable(),
  guardrail_label: z.string().nullable(),
  guardrail_min: z.number().nullable(),
  guardrail_max: z.number().nullable(),
  guardrail_value: z.number().nullable(),
  constraints: z.string().nullable(),
  done_when: z.string(),
  status: z.enum(['active', 'paused', 'achieved', 'closed']),
  silent_nudges: z.number(),
  measured_nudges: z.number(),
  target_held_since: z.number().nullable(),
  last_nudge_at: z.number().nullable(),
  last_measured_at: z.number().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
});

const effectRowSchema = z.object({
  id: z.string(),
  captain_id: z.string(),
  decision_id: z.string().nullable(),
  work_key: z.string().nullable(),
  kind: z.string(),
  state: z.enum(['intended', 'executing', 'succeeded', 'failed', 'unknown']),
  payload_json: z.string(),
  result_json: z.string().nullable(),
  error: z.string().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
});

function parseJsonRecord(raw: string): Record<string, unknown> {
  const parsed = jsonRecordSchema.safeParse(JSON.parse(raw));
  return parsed.success ? parsed.data : {};
}

function toCaptain(raw: unknown): Captain {
  const r = captainRowSchema.parse(raw);
  return {
    id: r.id,
    threadId: r.thread_id,
    title: r.title,
    statusLine: r.status_line,
    settledAt: r.settled_at,
    wakeCursor: r.wake_cursor,
    wakeDueAt: r.wake_due_at,
    wakeInFlightSeq: r.wake_in_flight_seq,
    maxCrew: r.max_crew,
    settleMs: r.settle_ms,
    maxHoldMs: r.max_hold_ms,
    rulesCaptain: r.rules_captain,
    rulesCrew: r.rules_crew,
    rulesRevision: r.rules_revision,
    memory: r.memory,
    memoryRevision: r.memory_revision,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    demotedAt: r.demoted_at,
  };
}

function toWorkItem(raw: unknown): WorkItem {
  const r = workItemRowSchema.parse(raw);
  return {
    captainId: r.captain_id,
    key: r.key,
    title: r.title,
    doneWhen: r.done_when,
    brief: r.brief,
    isolation: r.isolation,
    baseBranch: r.base_branch,
    providerId: r.provider_id,
    model: r.model,
    threadId: r.thread_id,
    threadState: r.thread_state,
    lastActiveAt: r.last_active_at,
    lastError: r.last_error,
    quietNotifiedAt: r.quiet_notified_at,
    workState: r.work_state,
    declaredStanding: r.declared_standing,
    lastSummary: r.last_summary,
    proof: r.proof,
    reviewRounds: r.review_rounds,
    settledAt: r.settled_at,
    prState: r.pr_state,
    prUrl: r.pr_url,
    prNumber: r.pr_number,
    prIsDraft: r.pr_is_draft !== 0,
    prHeadSha: r.pr_head_sha,
    prChecksStatus: r.pr_checks_status,
    prMergeable: r.pr_mergeable,
    prCiWakes: r.pr_ci_wakes,
    prReviewWakes: r.pr_review_wakes,
    prLastCommentAt: r.pr_last_comment_at,
    prConsecutiveMisses: r.pr_consecutive_misses,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function toEvent(raw: unknown): CaptainEvent {
  const r = eventRowSchema.parse(raw);
  return {
    seq: r.seq,
    captainId: r.captain_id,
    kind: r.kind,
    workKey: r.work_key,
    urgent: r.urgent !== 0,
    summary: r.summary,
    payload: parseJsonRecord(r.payload_json),
    at: r.at,
  };
}

function toDecision(raw: unknown): Decision {
  const r = decisionRowSchema.parse(raw);
  return {
    id: r.id,
    captainId: r.captain_id,
    revision: r.revision,
    status: r.status,
    author: r.author,
    workKey: r.work_key,
    prUrl: r.pr_url,
    title: r.title,
    summary: r.summary,
    recommendation: r.recommendation,
    proof: r.proof,
    risks: r.risks,
    options: decisionOptionsSchema.parse(JSON.parse(r.options_json)),
    answeredOptionId: r.answered_option_id,
    answeredNote: r.answered_note,
    answeredAt: r.answered_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function toGoal(raw: unknown): Goal {
  const r = goalRowSchema.parse(raw);
  return {
    id: r.id,
    captainId: r.captain_id,
    key: r.key,
    kind: r.kind,
    title: r.title,
    baseline: r.baseline,
    currentValue: r.current_value,
    targetValue: r.target_value,
    unit: r.unit,
    guardrailLabel: r.guardrail_label,
    guardrailMin: r.guardrail_min,
    guardrailMax: r.guardrail_max,
    guardrailValue: r.guardrail_value,
    constraints: r.constraints,
    doneWhen: r.done_when,
    status: r.status,
    silentNudges: r.silent_nudges,
    measuredNudges: r.measured_nudges,
    targetHeldSince: r.target_held_since,
    lastNudgeAt: r.last_nudge_at,
    lastMeasuredAt: r.last_measured_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function toEffect(raw: unknown): EffectRecord {
  const r = effectRowSchema.parse(raw);
  return {
    id: r.id,
    captainId: r.captain_id,
    decisionId: r.decision_id,
    workKey: r.work_key,
    kind: r.kind,
    state: r.state,
    payload: parseJsonRecord(r.payload_json),
    result: r.result_json ? parseJsonRecord(r.result_json) : null,
    error: r.error,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export interface CaptainStore {
  transaction<T>(work: () => T): T;
  createCaptain(captain: Captain): void;
  getCaptain(id: CaptainId): Captain | null;
  getCaptainByThread(threadId: ThreadId): Captain | null;
  listActiveCaptains(): Captain[];
  updateCaptain(id: CaptainId, patch: Partial<Pick<Captain, 'title' | 'statusLine' | 'settledAt' | 'wakeCursor' | 'wakeDueAt' | 'wakeInFlightSeq' | 'maxCrew' | 'demotedAt' | 'updatedAt'>>): void;
  updateRulesCas(input: {
    readonly id: CaptainId;
    readonly expectedRevision: number;
    readonly rulesCaptain: string;
    readonly rulesCrew: string;
    readonly now: number;
  }): { ok: true; revision: number } | { ok: false; currentRevision: number };
  updateMemoryCas(id: CaptainId, expectedRevision: number, memory: string, now: number): { ok: true; revision: number } | { ok: false; currentRevision: number };

  /** Atomic claim: inserts work item if absent, else returns { claimed: false, existing }. */
  claimWorkItem(item: WorkItem): { claimed: true; item: WorkItem } | { claimed: false; existing: WorkItem };
  getWorkItem(captainId: CaptainId, key: WorkKey): WorkItem | null;
  findWorkItemByThread(threadId: ThreadId): WorkItem | null;
  listWorkItems(captainId: CaptainId): WorkItem[];
  listWatchingPrItems(): WorkItem[];
  updateWorkItem(captainId: CaptainId, key: WorkKey, patch: Partial<WorkItem>): WorkItem | null;

  appendEvent(input: {
    readonly captainId: CaptainId;
    readonly kind: CaptainEventKind;
    readonly workKey: WorkKey | null;
    readonly urgent: boolean;
    readonly summary: string;
    readonly payload: Readonly<Record<string, unknown>>;
    readonly at: number;
  }): CaptainEvent;
  listEventsAfter(captainId: CaptainId, afterSeq: number, limit?: number): CaptainEvent[];
  listRecentEvents(captainId: CaptainId, limit?: number): CaptainEvent[];

  createDecision(decision: Decision): void;
  getDecision(id: DecisionId): Decision | null;
  listOpenDecisions(captainId: CaptainId): Decision[];
  listClosedDecisions(captainId: CaptainId, limit?: number): Decision[];
  listDecisions(captainId: CaptainId, status?: DecisionStatus): Decision[];
  updateDecision(id: DecisionId, patch: Partial<Decision>): Decision | null;
  closeOpenDecisionsForPr(captainId: CaptainId, prUrl: string, now: number): number;

  upsertGoal(goal: Goal): void;
  getGoal(captainId: CaptainId, key: string): Goal | null;
  listGoals(captainId: CaptainId): Goal[];
  updateGoal(id: GoalId, patch: Partial<Goal>): Goal | null;

  createEffect(effect: EffectRecord): void;
  getEffect(id: EffectId): EffectRecord | null;
  listPendingEffects(): EffectRecord[];
  listRecentEffects(captainId: CaptainId, limit?: number): EffectRecord[];
  updateEffect(id: EffectId, patch: Partial<Pick<EffectRecord, 'state' | 'result' | 'error' | 'updatedAt'>>): void;

  /** Returns true if key was already claimed. */
  hasDedupeKey(key: string): boolean;
  /** Returns true if key was newly claimed; false if already seen. */
  claimDedupeKey(key: string, now: number): boolean;
}

export function createStore(db: Sql): CaptainStore {
  let txDepth = 0;
  const transaction = <T>(work: () => T): T => {
    if (txDepth > 0) return work();
    db.exec('BEGIN IMMEDIATE');
    txDepth += 1;
    try {
      const out = work();
      db.exec('COMMIT');
      return out;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    } finally {
      txDepth -= 1;
    }
  };

  return {
    transaction,

    createCaptain(c) {
      db.prepare(
        `INSERT INTO captains (
          id, thread_id, title, status_line, settled_at, wake_cursor, wake_due_at, wake_in_flight_seq,
          max_crew, settle_ms, max_hold_ms, rules_captain, rules_crew, rules_revision,
          memory, memory_revision, created_at, updated_at, demoted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        c.id, c.threadId, c.title, c.statusLine, c.settledAt, c.wakeCursor, c.wakeDueAt, c.wakeInFlightSeq,
        c.maxCrew, c.settleMs, c.maxHoldMs, c.rulesCaptain, c.rulesCrew, c.rulesRevision,
        c.memory, c.memoryRevision, c.createdAt, c.updatedAt, c.demotedAt,
      );
    },

    getCaptain(id) {
      const row = db.prepare('SELECT * FROM captains WHERE id = ?').get(id);
      return row ? toCaptain(row) : null;
    },

    getCaptainByThread(threadId) {
      const row = db.prepare('SELECT * FROM captains WHERE thread_id = ?').get(threadId);
      return row ? toCaptain(row) : null;
    },

    listActiveCaptains() {
      return db.prepare('SELECT * FROM captains WHERE demoted_at IS NULL ORDER BY updated_at DESC').all().map(toCaptain);
    },

    updateCaptain(id, patch) {
      const current = this.getCaptain(id);
      if (!current) return;
      const next = { ...current, ...patch };
      db.prepare(
        `UPDATE captains SET
          title = ?, status_line = ?, settled_at = ?, wake_cursor = ?, wake_due_at = ?,
          wake_in_flight_seq = ?, max_crew = ?, demoted_at = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        next.title, next.statusLine, next.settledAt, next.wakeCursor, next.wakeDueAt,
        next.wakeInFlightSeq, next.maxCrew, next.demotedAt, next.updatedAt, id,
      );
    },

    updateRulesCas({ id, expectedRevision, rulesCaptain, rulesCrew, now }) {
      return transaction(() => {
        const current = this.getCaptain(id);
        if (!current) return { ok: false, currentRevision: 0 };
        if (current.rulesRevision !== expectedRevision) {
          return { ok: false, currentRevision: current.rulesRevision };
        }
        const revision = current.rulesRevision + 1;
        db.prepare('UPDATE captains SET rules_captain = ?, rules_crew = ?, rules_revision = ?, updated_at = ? WHERE id = ?').run(
          rulesCaptain, rulesCrew, revision, now, id,
        );
        return { ok: true, revision };
      });
    },

    updateMemoryCas(id, expectedRevision, memory, now) {
      return transaction(() => {
        const current = this.getCaptain(id);
        if (!current) return { ok: false, currentRevision: 0 };
        if (current.memoryRevision !== expectedRevision) {
          return { ok: false, currentRevision: current.memoryRevision };
        }
        const revision = current.memoryRevision + 1;
        db.prepare('UPDATE captains SET memory = ?, memory_revision = ?, updated_at = ? WHERE id = ?').run(
          memory, revision, now, id,
        );
        return { ok: true, revision };
      });
    },

    claimWorkItem(item) {
      return transaction(() => {
        const existing = this.getWorkItem(item.captainId, item.key);
        if (existing) return { claimed: false, existing };
        db.prepare(
          `INSERT INTO work_items (
            captain_id, key, title, done_when, brief, isolation, base_branch, provider_id, model,
            thread_id, thread_state, last_active_at, last_error, quiet_notified_at,
            work_state, declared_standing, last_summary, proof, review_rounds, settled_at,
            pr_state, pr_url, pr_number, pr_is_draft, pr_head_sha, pr_checks_status, pr_mergeable,
            pr_ci_wakes, pr_review_wakes, pr_last_comment_at, pr_consecutive_misses,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          item.captainId, item.key, item.title, item.doneWhen, item.brief, item.isolation, item.baseBranch, item.providerId, item.model,
          item.threadId, item.threadState, item.lastActiveAt, item.lastError, item.quietNotifiedAt,
          item.workState, item.declaredStanding, item.lastSummary, item.proof, item.reviewRounds, item.settledAt,
          item.prState, item.prUrl, item.prNumber, item.prIsDraft ? 1 : 0, item.prHeadSha, item.prChecksStatus, item.prMergeable,
          item.prCiWakes, item.prReviewWakes, item.prLastCommentAt, item.prConsecutiveMisses,
          item.createdAt, item.updatedAt,
        );
        return { claimed: true, item };
      });
    },

    getWorkItem(captainId, key) {
      const row = db.prepare('SELECT * FROM work_items WHERE captain_id = ? AND key = ?').get(captainId, key);
      return row ? toWorkItem(row) : null;
    },

    findWorkItemByThread(threadId) {
      const row = db.prepare('SELECT * FROM work_items WHERE thread_id = ?').get(threadId);
      return row ? toWorkItem(row) : null;
    },

    listWorkItems(captainId) {
      return db.prepare('SELECT * FROM work_items WHERE captain_id = ? ORDER BY created_at DESC').all(captainId).map(toWorkItem);
    },

    listWatchingPrItems() {
      return db
        .prepare(
          `SELECT w.* FROM work_items w
           INNER JOIN captains c ON c.id = w.captain_id
           WHERE c.demoted_at IS NULL AND w.work_state != 'dropped' AND w.pr_state = 'watching' AND w.pr_url IS NOT NULL
           ORDER BY w.updated_at ASC`,
        )
        .all()
        .map(toWorkItem);
    },

    updateWorkItem(captainId, key, patch) {
      const current = this.getWorkItem(captainId, key);
      if (!current) return null;
      const next = { ...current, ...patch };
      db.prepare(
        `UPDATE work_items SET
          title = ?, done_when = ?, brief = ?, isolation = ?, base_branch = ?, provider_id = ?, model = ?,
          thread_id = ?, thread_state = ?, last_active_at = ?, last_error = ?, quiet_notified_at = ?,
          work_state = ?, declared_standing = ?, last_summary = ?, proof = ?, review_rounds = ?, settled_at = ?,
          pr_state = ?, pr_url = ?, pr_number = ?, pr_is_draft = ?, pr_head_sha = ?, pr_checks_status = ?,
          pr_mergeable = ?, pr_ci_wakes = ?, pr_review_wakes = ?, pr_last_comment_at = ?, pr_consecutive_misses = ?,
          updated_at = ?
         WHERE captain_id = ? AND key = ?`,
      ).run(
        next.title, next.doneWhen, next.brief, next.isolation, next.baseBranch, next.providerId, next.model,
        next.threadId, next.threadState, next.lastActiveAt, next.lastError, next.quietNotifiedAt,
        next.workState, next.declaredStanding, next.lastSummary, next.proof, next.reviewRounds, next.settledAt,
        next.prState, next.prUrl, next.prNumber, next.prIsDraft ? 1 : 0, next.prHeadSha, next.prChecksStatus,
        next.prMergeable, next.prCiWakes, next.prReviewWakes, next.prLastCommentAt, next.prConsecutiveMisses,
        next.updatedAt, captainId, key,
      );
      return next;
    },

    appendEvent(input) {
      return transaction(() => {
        const row = maxSeqRowSchema.parse(
          db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events WHERE captain_id = ?').get(input.captainId),
        );
        const seq = row.max_seq + 1;
        db.prepare(
          'INSERT INTO events (captain_id, seq, kind, work_key, urgent, summary, payload_json, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        ).run(
          input.captainId, seq, input.kind, input.workKey, input.urgent ? 1 : 0, input.summary, JSON.stringify(input.payload), input.at,
        );
        return {
          seq,
          captainId: input.captainId,
          kind: input.kind,
          workKey: input.workKey,
          urgent: input.urgent,
          summary: input.summary,
          payload: input.payload,
          at: input.at,
        };
      });
    },

    listEventsAfter(captainId, afterSeq, limit = 100) {
      return db
        .prepare('SELECT * FROM events WHERE captain_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
        .all(captainId, afterSeq, limit)
        .map(toEvent);
    },

    listRecentEvents(captainId, limit = 30) {
      return db
        .prepare('SELECT * FROM events WHERE captain_id = ? ORDER BY seq DESC LIMIT ?')
        .all(captainId, limit)
        .map(toEvent)
        .reverse();
    },

    createDecision(d) {
      db.prepare(
        `INSERT INTO decisions (
          id, captain_id, revision, status, author, work_key, pr_url, title, summary,
          recommendation, proof, risks, options_json, answered_option_id, answered_note,
          answered_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        d.id, d.captainId, d.revision, d.status, d.author, d.workKey, d.prUrl, d.title, d.summary,
        d.recommendation, d.proof, d.risks, JSON.stringify(d.options), d.answeredOptionId, d.answeredNote,
        d.answeredAt, d.createdAt, d.updatedAt,
      );
    },

    getDecision(id) {
      const row = db.prepare('SELECT * FROM decisions WHERE id = ?').get(id);
      return row ? toDecision(row) : null;
    },

    listOpenDecisions(captainId) {
      return db
        .prepare(`SELECT * FROM decisions WHERE captain_id = ? AND status = 'open' ORDER BY created_at ASC`)
        .all(captainId)
        .map(toDecision);
    },

    listClosedDecisions(captainId, limit = 30) {
      return db
        .prepare(`SELECT * FROM decisions WHERE captain_id = ? AND status != 'open' ORDER BY updated_at DESC LIMIT ?`)
        .all(captainId, limit)
        .map(toDecision);
    },

    listDecisions(captainId, status) {
      if (status === 'open') return this.listOpenDecisions(captainId);
      if (status) {
        return db
          .prepare('SELECT * FROM decisions WHERE captain_id = ? AND status = ? ORDER BY created_at DESC LIMIT 50')
          .all(captainId, status)
          .map(toDecision);
      }
      return [...this.listOpenDecisions(captainId), ...this.listClosedDecisions(captainId, 30)];
    },

    updateDecision(id, patch) {
      const current = this.getDecision(id);
      if (!current) return null;
      const next = { ...current, ...patch };
      db.prepare(
        `UPDATE decisions SET
          revision = ?, status = ?, title = ?, summary = ?, recommendation = ?, proof = ?, risks = ?,
          options_json = ?, answered_option_id = ?, answered_note = ?, answered_at = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        next.revision, next.status, next.title, next.summary, next.recommendation, next.proof, next.risks,
        JSON.stringify(next.options), next.answeredOptionId, next.answeredNote, next.answeredAt, next.updatedAt, id,
      );
      return next;
    },

    closeOpenDecisionsForPr(captainId, prUrl, now) {
      const open = this.listDecisions(captainId, 'open').filter(d => d.prUrl === prUrl);
      for (const d of open) {
        this.updateDecision(d.id, { status: 'withdrawn', updatedAt: now });
      }
      return open.length;
    },

    upsertGoal(g) {
      db.prepare(
        `INSERT INTO goals (
          id, captain_id, key, kind, title, baseline, current_value, target_value, unit,
          guardrail_label, guardrail_min, guardrail_max, guardrail_value, constraints, done_when,
          status, silent_nudges, measured_nudges, target_held_since, last_nudge_at, last_measured_at,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(captain_id, key) DO UPDATE SET
          title = excluded.title, target_value = excluded.target_value, unit = excluded.unit,
          guardrail_label = excluded.guardrail_label, guardrail_min = excluded.guardrail_min,
          guardrail_max = excluded.guardrail_max, guardrail_value = excluded.guardrail_value,
          constraints = excluded.constraints, done_when = excluded.done_when, status = excluded.status,
          updated_at = excluded.updated_at`,
      ).run(
        g.id, g.captainId, g.key, g.kind, g.title, g.baseline, g.currentValue, g.targetValue, g.unit,
        g.guardrailLabel, g.guardrailMin, g.guardrailMax, g.guardrailValue, g.constraints, g.doneWhen,
        g.status, g.silentNudges, g.measuredNudges, g.targetHeldSince, g.lastNudgeAt, g.lastMeasuredAt,
        g.createdAt, g.updatedAt,
      );
    },

    getGoal(captainId, key) {
      const row = db.prepare('SELECT * FROM goals WHERE captain_id = ? AND key = ?').get(captainId, key);
      return row ? toGoal(row) : null;
    },

    listGoals(captainId) {
      return db.prepare('SELECT * FROM goals WHERE captain_id = ? ORDER BY created_at ASC').all(captainId).map(toGoal);
    },

    updateGoal(id, patch) {
      const row = db.prepare('SELECT * FROM goals WHERE id = ?').get(id);
      if (!row) return null;
      const next = { ...toGoal(row), ...patch };
      db.prepare(
        `UPDATE goals SET
          title = ?, current_value = ?, target_value = ?, guardrail_min = ?, guardrail_max = ?,
          guardrail_value = ?, constraints = ?, done_when = ?, status = ?, silent_nudges = ?,
          measured_nudges = ?, target_held_since = ?, last_nudge_at = ?, last_measured_at = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        next.title, next.currentValue, next.targetValue, next.guardrailMin, next.guardrailMax,
        next.guardrailValue, next.constraints, next.doneWhen, next.status, next.silentNudges,
        next.measuredNudges, next.targetHeldSince, next.lastNudgeAt, next.lastMeasuredAt, next.updatedAt, id,
      );
      return next;
    },

    createEffect(e) {
      db.prepare(
        `INSERT INTO effects (
          id, captain_id, decision_id, work_key, kind, state, payload_json, result_json, error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        e.id, e.captainId, e.decisionId, e.workKey, e.kind, e.state,
        JSON.stringify(e.payload), e.result ? JSON.stringify(e.result) : null, e.error, e.createdAt, e.updatedAt,
      );
    },

    getEffect(id) {
      const row = db.prepare('SELECT * FROM effects WHERE id = ?').get(id);
      return row ? toEffect(row) : null;
    },

    listPendingEffects() {
      return db.prepare(`SELECT * FROM effects WHERE state IN ('intended', 'executing') ORDER BY created_at ASC`).all().map(toEffect);
    },

    listRecentEffects(captainId, limit = 20) {
      return db
        .prepare('SELECT * FROM effects WHERE captain_id = ? ORDER BY updated_at DESC LIMIT ?')
        .all(captainId, limit)
        .map(toEffect);
    },

    updateEffect(id, patch) {
      const current = this.getEffect(id);
      if (!current) return;
      const next = { ...current, ...patch };
      db.prepare('UPDATE effects SET state = ?, result_json = ?, error = ?, updated_at = ? WHERE id = ?').run(
        next.state, next.result ? JSON.stringify(next.result) : null, next.error, next.updatedAt, id,
      );
    },

    hasDedupeKey(key) {
      return Boolean(db.prepare('SELECT dedupe_key FROM dedupe_keys WHERE dedupe_key = ?').get(key));
    },

    claimDedupeKey(key, now) {
      return transaction(() => {
        const existing = db.prepare('SELECT dedupe_key FROM dedupe_keys WHERE dedupe_key = ?').get(key);
        if (existing) return false;
        db.prepare('INSERT INTO dedupe_keys (dedupe_key, created_at) VALUES (?, ?)').run(key, now);
        return true;
      });
    },
  };
}
