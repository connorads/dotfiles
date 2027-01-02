import { z } from 'zod';
import {
  captainSchema,
  decisionSchema,
  effectSchema,
  eventSchema,
  workItemSchema,
  type Captain,
  type CaptainEvent,
  type CaptainEventKind,
  type CaptainId,
  type Decision,
  type DecisionId,
  type EffectId,
  type EffectRecord,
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

/* Column names are the snake_case form of entity keys; JSON columns add a `_json` suffix. */
const JSON_KEYS = new Set(['options', 'payload', 'result']);
const BOOLEAN_KEYS = new Set(['prIsDraft', 'urgent']);
const maxSeqRowSchema = z.object({ max_seq: z.number() });

function column(key: string): string {
  return key.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`) + (JSON_KEYS.has(key) ? '_json' : '');
}

function encode(value: unknown): string | number | null {
  if (value === null || typeof value === 'string' || typeof value === 'number') return value;
  return typeof value === 'boolean' ? (value ? 1 : 0) : JSON.stringify(value);
}

function decode<S extends z.ZodType>(schema: S, row: unknown): z.infer<S> {
  if (typeof row !== 'object' || row === null) {
    throw new Error('Expected SQLite row object.');
  }
  const entity: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(row)) {
    const key = name.replace(/_json$/, '').replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
    entity[key] = BOOLEAN_KEYS.has(key)
      ? value !== 0
      : JSON_KEYS.has(key) && typeof value === 'string'
        ? JSON.parse(value)
        : value;
  }
  return schema.parse(entity);
}

export interface CaptainStore {
  transaction<T>(work: () => T): T;
  createCaptain(captain: Captain): void;
  getCaptain(id: CaptainId): Captain | null;
  getCaptainByThread(threadId: ThreadId): Captain | null;
  listActiveCaptains(): Captain[];
  updateCaptain(id: CaptainId, patch: Partial<Pick<Captain, 'title' | 'statusLine' | 'wakeCursor' | 'wakeDueAt' | 'maxCrew' | 'demotedAt' | 'updatedAt'>>): void;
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
  updateWorkItem(captainId: CaptainId, key: WorkKey, patch: Partial<WorkItem>): void;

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
  updateDecision(id: DecisionId, patch: Partial<Decision>): void;
  closeOpenDecisionsForPr(captainId: CaptainId, prUrl: string, now: number): void;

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

  const one = <S extends z.ZodType>(schema: S, sql: string, ...params: (string | number | null)[]): z.infer<S> | null => {
    const row = db.prepare(sql).get(...params);
    return row ? decode(schema, row) : null;
  };
  const many = <S extends z.ZodType>(schema: S, sql: string, ...params: (string | number | null)[]): z.infer<S>[] =>
    db.prepare(sql).all(...params).map(row => decode(schema, row));
  const insert = (table: string, entity: object) => {
    const entries = Object.entries(entity).filter(([, value]) => value !== undefined);
    db.prepare(`INSERT INTO ${table} (${entries.map(([key]) => column(key)).join(', ')}) VALUES (${entries.map(() => '?').join(', ')})`).run(
      ...entries.map(([, value]) => encode(value)),
    );
  };
  const update = (table: string, patch: object, where: string, ...params: (string | number | null)[]) => {
    const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
    if (entries.length === 0) return;
    db.prepare(`UPDATE ${table} SET ${entries.map(([key]) => `${column(key)} = ?`).join(', ')} WHERE ${where}`).run(
      ...entries.map(([, value]) => encode(value)),
      ...params,
    );
  };

  return {
    transaction,

    createCaptain: captain => insert('captains', captain),
    getCaptain: id => one(captainSchema, 'SELECT * FROM captains WHERE id = ?', id),
    getCaptainByThread: threadId => one(captainSchema, 'SELECT * FROM captains WHERE thread_id = ?', threadId),
    listActiveCaptains: () => many(captainSchema, 'SELECT * FROM captains WHERE demoted_at IS NULL ORDER BY updated_at DESC'),
    updateCaptain: (id, patch) => update('captains', patch, 'id = ?', id),

    updateRulesCas({ id, expectedRevision, rulesCaptain, rulesCrew, now }) {
      return transaction(() => {
        const current = this.getCaptain(id);
        if (current?.rulesRevision !== expectedRevision) {
          return { ok: false, currentRevision: current?.rulesRevision ?? 0 };
        }
        const revision = expectedRevision + 1;
        update('captains', { rulesCaptain, rulesCrew, rulesRevision: revision, updatedAt: now }, 'id = ?', id);
        return { ok: true, revision };
      });
    },

    updateMemoryCas(id, expectedRevision, memory, now) {
      return transaction(() => {
        const current = this.getCaptain(id);
        if (current?.memoryRevision !== expectedRevision) {
          return { ok: false, currentRevision: current?.memoryRevision ?? 0 };
        }
        const revision = expectedRevision + 1;
        update('captains', { memory, memoryRevision: revision, updatedAt: now }, 'id = ?', id);
        return { ok: true, revision };
      });
    },

    claimWorkItem(item) {
      return transaction(() => {
        const existing = this.getWorkItem(item.captainId, item.key);
        if (existing) return { claimed: false, existing };
        insert('work_items', item);
        return { claimed: true, item };
      });
    },

    getWorkItem: (captainId, key) => one(workItemSchema, 'SELECT * FROM work_items WHERE captain_id = ? AND key = ?', captainId, key),
    findWorkItemByThread: threadId => one(workItemSchema, 'SELECT * FROM work_items WHERE thread_id = ?', threadId),
    listWorkItems: captainId => many(workItemSchema, 'SELECT * FROM work_items WHERE captain_id = ? ORDER BY created_at DESC', captainId),
    listWatchingPrItems: () =>
      many(
        workItemSchema,
        `SELECT w.* FROM work_items w
         INNER JOIN captains c ON c.id = w.captain_id
         WHERE c.demoted_at IS NULL AND w.work_state != 'dropped' AND w.pr_state = 'watching' AND w.pr_url IS NOT NULL
         ORDER BY w.updated_at ASC`,
      ),
    updateWorkItem(captainId, key, patch) {
      const { captainId: _c, key: _k, createdAt: _created, ...mutable } = patch;
      update('work_items', mutable, 'captain_id = ? AND key = ?', captainId, key);
    },

    appendEvent(input) {
      return transaction(() => {
        const row = maxSeqRowSchema.parse(
          db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events WHERE captain_id = ?').get(input.captainId),
        );
        const event: CaptainEvent = { seq: row.max_seq + 1, ...input, payload: { ...input.payload } };
        insert('events', event);
        return event;
      });
    },

    listEventsAfter: (captainId, afterSeq, limit = 100) =>
      many(eventSchema, 'SELECT * FROM events WHERE captain_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?', captainId, afterSeq, limit),

    listRecentEvents: (captainId, limit = 30) =>
      many(eventSchema, 'SELECT * FROM events WHERE captain_id = ? ORDER BY seq DESC LIMIT ?', captainId, limit).reverse(),

    createDecision: decision => insert('decisions', decision),
    getDecision: id => one(decisionSchema, 'SELECT * FROM decisions WHERE id = ?', id),
    listOpenDecisions: captainId =>
      many(decisionSchema, `SELECT * FROM decisions WHERE captain_id = ? AND status = 'open' ORDER BY created_at ASC`, captainId),
    listClosedDecisions: (captainId, limit = 30) =>
      many(decisionSchema, `SELECT * FROM decisions WHERE captain_id = ? AND status != 'open' ORDER BY updated_at DESC LIMIT ?`, captainId, limit),
    updateDecision(id, patch) {
      const { id: _id, captainId: _c, author: _a, createdAt: _created, ...mutable } = patch;
      update('decisions', mutable, 'id = ?', id);
    },
    closeOpenDecisionsForPr(captainId, prUrl, now) {
      db.prepare(`UPDATE decisions SET status = 'withdrawn', updated_at = ? WHERE captain_id = ? AND status = 'open' AND pr_url = ?`).run(
        now,
        captainId,
        prUrl,
      );
    },

    createEffect: effect => insert('effects', effect),
    getEffect: id => one(effectSchema, 'SELECT * FROM effects WHERE id = ?', id),
    listPendingEffects: () =>
      many(effectSchema, `SELECT * FROM effects WHERE state IN ('intended', 'executing') ORDER BY created_at ASC`),
    listRecentEffects: (captainId, limit = 20) =>
      many(effectSchema, 'SELECT * FROM effects WHERE captain_id = ? ORDER BY updated_at DESC LIMIT ?', captainId, limit),
    updateEffect: (id, patch) => update('effects', patch, 'id = ?', id),

    hasDedupeKey: key => Boolean(db.prepare('SELECT dedupe_key FROM dedupe_keys WHERE dedupe_key = ?').get(key)),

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
