import type Database from 'better-sqlite3';
import { z } from 'zod';
import type {
  Bm25Candidate,
  ChunkKind,
  LifecycleFilter,
  ProjectSummary,
  StoredThreadRecord,
  ThreadDocument,
  ThreadTurn,
} from '../core/domain.ts';
import {
  cosineSimilarity,
  isRecurringAutomation,
  normalizeVector,
  packFloat32,
  unpackFloat32,
} from '../core/ranking.ts';
import type { IndexStorePort } from '../ports.ts';

export type SqlParam = string | number | Uint8Array | null;

export interface SqliteStatement {
  run(...params: SqlParam[]): unknown;
  get(...params: SqlParam[]): unknown;
  all(...params: SqlParam[]): unknown[];
}

/** Structural subset shared by better-sqlite3 (BB runtime) and node:sqlite (tests). */
export interface SqliteDb {
  exec(sql: string): unknown;
  prepare(sql: string): SqliteStatement;
}

function adaptDatabase(db: Database.Database | SqliteDb): SqliteDb {
  if ('inTransaction' in db) {
    return {
      exec: (sql) => db.exec(sql),
      prepare: (sql) => db.prepare<unknown[]>(sql),
    };
  }
  return db;
}

function runInTransaction<T>(db: SqliteDb, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (cause) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Ignore rollback error if SQLite already aborted the transaction.
    }
    throw cause;
  }
}

const BM25_AND_BOOST = 2.0;
const BM25_RECURRING_PENALTY = 0.5;
const VECTOR_RECURRING_PENALTY = 0.85;
// SQLite FTS5 uses a 1e-6 IDF floor on prefix queries and high-frequency terms;
// keep the positive floor tiny so small bm25() ranks never collapse to a tie.
const MIN_POSITIVE_BM25 = Number.MIN_VALUE;
const SQL_IN_BATCH_SIZE = 400;

export const INDEX_MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS indexed_threads (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    project_name TEXT NOT NULL,
    title TEXT NOT NULL,
    title_fallback TEXT NOT NULL DEFAULT '',
    body_text TEXT NOT NULL DEFAULT '',
    archived_at INTEGER,
    updated_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    origin_plugin_id TEXT,
    turns_json TEXT NOT NULL
  )`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS threads_fts USING fts5(
    thread_id UNINDEXED,
    title,
    project,
    user_text,
    assistant_text,
    tokenize = 'porter unicode61 remove_diacritics 2'
  )`,
  `CREATE TABLE IF NOT EXISTS thread_chunks (
    thread_id TEXT NOT NULL,
    chunk_idx INTEGER NOT NULL,
    chunk_kind TEXT NOT NULL,
    dim INTEGER NOT NULL,
    vector BLOB NOT NULL,
    PRIMARY KEY (thread_id, chunk_idx)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_indexed_threads_updated ON indexed_threads (updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_indexed_threads_project_archived ON indexed_threads (project_id, archived_at, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_indexed_threads_title ON indexed_threads (title)`,
];

const storedTurnSchema = z.object({
  role: z.enum(['user', 'assistant']),
  text: z.string(),
  messageSeq: z.number(),
  createdAt: z.number(),
});

const storedTurnsArraySchema = z.array(storedTurnSchema);

const indexedThreadRowSchema = z.object({
  id: z.string(),
  project_id: z.string(),
  project_name: z.string(),
  title: z.string(),
  title_fallback: z.string(),
  body_text: z.string(),
  archived_at: z.number().nullable(),
  updated_at: z.number(),
  created_at: z.number(),
  origin_plugin_id: z.string().nullable(),
  turns_json: z.string(),
});

const updatedAtRowSchema = z.object({
  updated_at: z.number(),
});

const countRowSchema = z.object({
  count: z.number(),
});

const bm25RowSchema = z.object({
  thread_id: z.string(),
  rank: z.number(),
  updated_at: z.number(),
  title_count: z.number(),
  origin_plugin_id: z.string().nullable(),
});

const chunkRowSchema = z.object({
  thread_id: z.string(),
  vector: z.instanceof(Uint8Array),
});

const vectorMetaRowSchema = z.object({
  id: z.string(),
  project_id: z.string(),
  archived_at: z.number().nullable(),
  title: z.string(),
  origin_plugin_id: z.string().nullable(),
});

const projectRowSchema = z.object({
  project_id: z.string(),
  project_name: z.string(),
  thread_count: z.number(),
});

interface ThreadVectorMeta {
  projectId: string;
  archivedAt: number | null;
  title: string;
  originPluginId: string | null;
}

interface VectorCache {
  readonly vectors: Map<string, Float32Array[]>;
  readonly meta: Map<string, ThreadVectorMeta>;
  readonly titleCounts: Map<string, number>;
}

function parseTurnsJson(raw: string): ThreadTurn[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    const result = storedTurnsArraySchema.safeParse(parsed);
    return result.success ? result.data : [];
  } catch {
    return [];
  }
}

function rowToStoredRecord(row: z.infer<typeof indexedThreadRowSchema>): StoredThreadRecord {
  return {
    threadId: row.id,
    projectId: row.project_id,
    projectName: row.project_name,
    title: row.title,
    bodyText: row.body_text,
    turns: parseTurnsJson(row.turns_json),
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function splitTurnText(doc: ThreadDocument): { userText: string; assistantText: string } {
  const userParts: string[] = [];
  const assistantParts: string[] = [];

  for (const turn of doc.turns) {
    if (turn.role === 'user') {
      userParts.push(turn.text);
    } else {
      assistantParts.push(turn.text);
    }
  }

  if (userParts.length === 0 && assistantParts.length === 0 && doc.bodyText.length > 0) {
    return { userText: doc.bodyText, assistantText: '' };
  }

  return {
    userText: userParts.join('\n'),
    assistantText: assistantParts.join('\n'),
  };
}

function buildFilterClauses(args: {
  lifecycle: LifecycleFilter;
  projectId: string | null;
  alias: string;
}): { sql: string; params: Array<string | number> } {
  const clauses: string[] = [];
  const params: Array<string | number> = [];

  if (args.lifecycle === 'active') {
    clauses.push(`${args.alias}.archived_at IS NULL`);
  } else if (args.lifecycle === 'archived') {
    clauses.push(`${args.alias}.archived_at IS NOT NULL`);
  }

  if (args.projectId !== null) {
    clauses.push(`${args.alias}.project_id = ?`);
    params.push(args.projectId);
  }

  return {
    sql: clauses.length > 0 ? ` AND ${clauses.join(' AND ')}` : '',
    params,
  };
}

function matchesFilter(
  meta: ThreadVectorMeta,
  lifecycle: LifecycleFilter,
  projectId: string | null,
): boolean {
  if (lifecycle === 'active' && meta.archivedAt !== null) {
    return false;
  }
  if (lifecycle === 'archived' && meta.archivedAt === null) {
    return false;
  }
  if (projectId !== null && meta.projectId !== projectId) {
    return false;
  }
  return true;
}

function adjustTitleCount(counts: Map<string, number>, title: string, delta: number): void {
  const next = (counts.get(title) ?? 0) + delta;
  if (next <= 0) {
    counts.delete(title);
  } else {
    counts.set(title, next);
  }
}

function isZeroVector(vec: Float32Array): boolean {
  for (let i = 0; i < vec.length; i += 1) {
    if ((vec[i] ?? 0) !== 0) {
      return false;
    }
  }
  return true;
}

function maxChunkSimilarity(queryVector: Float32Array, chunkVectors: readonly Float32Array[]): number {
  let best = 0;
  for (const chunkVec of chunkVectors) {
    if (chunkVec.length !== queryVector.length) {
      continue;
    }
    const sim = cosineSimilarity(queryVector, chunkVec);
    if (sim > best) {
      best = sim;
    }
  }
  return best;
}

function loadVectorCache(db: SqliteDb): VectorCache {
  const vectors = new Map<string, Float32Array[]>();
  const meta = new Map<string, ThreadVectorMeta>();
  const titleCounts = new Map<string, number>();

  const metaRows = db
    .prepare(
      `SELECT id, project_id, archived_at, title, origin_plugin_id
       FROM indexed_threads`,
    )
    .all();

  for (const raw of metaRows) {
    const parsed = vectorMetaRowSchema.safeParse(raw);
    if (!parsed.success) {
      continue;
    }
    const row = parsed.data;
    meta.set(row.id, {
      projectId: row.project_id,
      archivedAt: row.archived_at,
      title: row.title,
      originPluginId: row.origin_plugin_id,
    });
    adjustTitleCount(titleCounts, row.title, 1);
  }

  const chunkRows = db
    .prepare(
      `SELECT thread_id, vector
       FROM thread_chunks
       ORDER BY thread_id, chunk_idx`,
    )
    .all();

  for (const raw of chunkRows) {
    const parsed = chunkRowSchema.safeParse(raw);
    if (!parsed.success) {
      continue;
    }
    const unpacked = unpackFloat32(parsed.data.vector);
    if (unpacked.length === 0) {
      continue;
    }
    const list = vectors.get(parsed.data.thread_id);
    if (list !== undefined) {
      list.push(unpacked);
    } else {
      vectors.set(parsed.data.thread_id, [unpacked]);
    }
  }

  return { vectors, meta, titleCounts };
}

function runFtsQuery(args: {
  db: SqliteDb;
  expr: string;
  lifecycle: LifecycleFilter;
  projectId: string | null;
  fetchLimit: number;
}): Array<z.infer<typeof bm25RowSchema>> {
  if (args.expr.trim().length === 0) {
    return [];
  }

  const filter = buildFilterClauses({
    lifecycle: args.lifecycle,
    projectId: args.projectId,
    alias: 't',
  });

  // SQLite FTS5 bm25() returns negative scores (more negative = stronger match).
  const sql = `SELECT
      f.thread_id AS thread_id,
      bm25(threads_fts, 0.0, 6.0, 1.5, 3.0, 1.0) AS rank,
      t.updated_at AS updated_at,
      (SELECT COUNT(*) FROM indexed_threads t2 WHERE t2.title = t.title) AS title_count,
      t.origin_plugin_id AS origin_plugin_id
    FROM threads_fts f
    INNER JOIN indexed_threads t ON t.id = f.thread_id
    WHERE threads_fts MATCH ?${filter.sql}
    ORDER BY rank ASC
    LIMIT ?`;

  try {
    const rawRows = args.db.prepare(sql).all(args.expr, ...filter.params, args.fetchLimit);
    const parsedRows: Array<z.infer<typeof bm25RowSchema>> = [];
    for (const raw of rawRows) {
      const parsed = bm25RowSchema.safeParse(raw);
      if (parsed.success) {
        parsedRows.push(parsed.data);
      }
    }
    return parsedRows;
  } catch {
    return [];
  }
}

export function createSqliteIndexStore(rawDb: Database.Database | SqliteDb): IndexStorePort {
  const db = adaptDatabase(rawDb);
  let cache: VectorCache | null = null;

  const ensureCache = (): VectorCache => {
    if (cache === null) {
      cache = loadVectorCache(db);
    }
    return cache;
  };

  const upsertThreadSql = db.prepare(
    `INSERT INTO indexed_threads (
      id, project_id, project_name, title, title_fallback, body_text,
      archived_at, updated_at, created_at, origin_plugin_id, turns_json
    ) VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, NULL, ?)
    ON CONFLICT(id) DO UPDATE SET
      project_id = excluded.project_id,
      project_name = excluded.project_name,
      title = excluded.title,
      body_text = excluded.body_text,
      archived_at = excluded.archived_at,
      updated_at = excluded.updated_at,
      created_at = excluded.created_at,
      turns_json = excluded.turns_json`,
  );

  const deleteFtsSql = db.prepare('DELETE FROM threads_fts WHERE thread_id = ?');
  const insertFtsSql = db.prepare(
    `INSERT INTO threads_fts (thread_id, title, project, user_text, assistant_text)
     VALUES (?, ?, ?, ?, ?)`,
  );

  const deleteChunksSql = db.prepare('DELETE FROM thread_chunks WHERE thread_id = ?');
  const insertChunkSql = db.prepare(
    `INSERT INTO thread_chunks (thread_id, chunk_idx, chunk_kind, dim, vector)
     VALUES (?, ?, ?, ?, ?)`,
  );

  const markArchivedSql = db.prepare(
    'UPDATE indexed_threads SET archived_at = ?, updated_at = ? WHERE id = ?',
  );
  const deleteThreadSql = db.prepare('DELETE FROM indexed_threads WHERE id = ?');
  const getUpdatedAtSql = db.prepare('SELECT updated_at FROM indexed_threads WHERE id = ?');
  const hasVectorsSql = db.prepare('SELECT COUNT(*) AS count FROM thread_chunks WHERE thread_id = ?');
  const countIndexedSql = db.prepare('SELECT COUNT(*) AS count FROM indexed_threads');
  const countEmbeddedSql = db.prepare('SELECT COUNT(DISTINCT thread_id) AS count FROM thread_chunks');
  const countChunksSql = db.prepare('SELECT COUNT(*) AS count FROM thread_chunks');
  const listProjectsSql = db.prepare(
    `SELECT project_id, project_name, COUNT(*) AS thread_count
     FROM indexed_threads
     GROUP BY project_id, project_name
     ORDER BY thread_count DESC, project_name ASC`,
  );

  const runUpsertTx = (
    doc: ThreadDocument,
    chunks: ReadonlyArray<{ kind: ChunkKind; vector: Float32Array | null }>,
  ): Float32Array[] =>
    runInTransaction(db, () => {
      const { userText, assistantText } = splitTurnText(doc);
      upsertThreadSql.run(
        doc.threadId,
        doc.projectId,
        doc.projectName,
        doc.title,
        doc.bodyText,
        doc.archivedAt,
        doc.updatedAt,
        doc.createdAt,
        JSON.stringify(doc.turns),
      );

      deleteFtsSql.run(doc.threadId);
      insertFtsSql.run(doc.threadId, doc.title, doc.projectName, userText, assistantText);

      deleteChunksSql.run(doc.threadId);
      const storedVectors: Float32Array[] = [];
      for (let idx = 0; idx < chunks.length; idx += 1) {
        const chunk = chunks[idx];
        if (chunk === undefined || chunk.vector === null || chunk.vector.length === 0) {
          continue;
        }
        const normalized = normalizeVector(chunk.vector);
        if (isZeroVector(normalized)) {
          continue;
        }
        const packed = packFloat32(normalized);
        insertChunkSql.run(doc.threadId, idx, chunk.kind, normalized.length, packed);
        storedVectors.push(normalized);
      }
      return storedVectors;
    });

  const runDeleteTx = (threadId: string): void => {
    runInTransaction(db, () => {
      deleteThreadSql.run(threadId);
      deleteFtsSql.run(threadId);
      deleteChunksSql.run(threadId);
    });
  };

  const updateCacheOnUpsert = (doc: ThreadDocument, storedVectors: Float32Array[]): void => {
    if (cache === null) {
      return;
    }
    const prevMeta = cache.meta.get(doc.threadId);
    if (prevMeta !== undefined) {
      adjustTitleCount(cache.titleCounts, prevMeta.title, -1);
    }
    cache.meta.set(doc.threadId, {
      projectId: doc.projectId,
      archivedAt: doc.archivedAt,
      title: doc.title,
      originPluginId: prevMeta?.originPluginId ?? null,
    });
    adjustTitleCount(cache.titleCounts, doc.title, 1);

    if (storedVectors.length > 0) {
      cache.vectors.set(doc.threadId, storedVectors);
    } else {
      cache.vectors.delete(doc.threadId);
    }
  };

  return {
    upsertThread(doc, chunks) {
      const storedVectors = runUpsertTx(doc, chunks);
      updateCacheOnUpsert(doc, storedVectors);
    },

    markArchived(threadId, archivedAt, updatedAt) {
      markArchivedSql.run(archivedAt, updatedAt, threadId);
      if (cache !== null) {
        const meta = cache.meta.get(threadId);
        if (meta !== undefined) {
          meta.archivedAt = archivedAt;
        }
      }
    },

    deleteThread(threadId) {
      runDeleteTx(threadId);
      if (cache !== null) {
        const prevMeta = cache.meta.get(threadId);
        if (prevMeta !== undefined) {
          adjustTitleCount(cache.titleCounts, prevMeta.title, -1);
          cache.meta.delete(threadId);
        }
        cache.vectors.delete(threadId);
      }
    },

    getIndexedUpdatedAt(threadId) {
      const raw = getUpdatedAtSql.get(threadId);
      if (raw === undefined) {
        return null;
      }
      const parsed = updatedAtRowSchema.safeParse(raw);
      return parsed.success ? parsed.data.updated_at : null;
    },

    hasVectors(threadId) {
      const parsed = countRowSchema.safeParse(hasVectorsSql.get(threadId));
      return parsed.success && parsed.data.count > 0;
    },

    searchBm25({ andExpr, orExpr, lifecycle, projectId, limit }) {
      const clampedLimit = Math.max(0, Math.floor(limit));
      if (clampedLimit === 0) {
        return [];
      }

      const fetchLimit = Math.max(clampedLimit * 4, 100);
      const andRows = runFtsQuery({ db, expr: andExpr, lifecycle, projectId, fetchLimit });
      const orRows =
        orExpr === andExpr
          ? []
          : runFtsQuery({ db, expr: orExpr, lifecycle, projectId, fetchLimit });

      const merged = new Map<
        string,
        { threadId: string; score: number; matchedIn: 'and' | 'or'; updatedAt: number }
      >();

      const addRows = (rows: ReadonlyArray<z.infer<typeof bm25RowSchema>>, kind: 'and' | 'or') => {
        const boost = kind === 'and' ? BM25_AND_BOOST : 1.0;
        for (const row of rows) {
          if (merged.has(row.thread_id)) {
            continue;
          }
          const positive = Math.max(MIN_POSITIVE_BM25, -row.rank);
          const recurring = isRecurringAutomation({
            titleCount: row.title_count,
            originPluginId: row.origin_plugin_id,
          });
          const score = positive * boost * (recurring ? BM25_RECURRING_PENALTY : 1.0);
          merged.set(row.thread_id, {
            threadId: row.thread_id,
            score,
            matchedIn: kind,
            updatedAt: row.updated_at,
          });
        }
      };

      addRows(andRows, 'and');
      addRows(orRows, 'or');

      const sorted = Array.from(merged.values());
      sorted.sort(
        (left, right) =>
          right.score - left.score ||
          right.updatedAt - left.updatedAt ||
          left.threadId.localeCompare(right.threadId),
      );

      return sorted.slice(0, clampedLimit).map(({ threadId, score, matchedIn }): Bm25Candidate => ({
        threadId,
        score,
        matchedIn,
      }));
    },

    searchVectors({ queryVector, lifecycle, projectId, limit }) {
      const clampedLimit = Math.max(0, Math.floor(limit));
      if (clampedLimit === 0 || queryVector.length === 0) {
        return [];
      }

      const normQuery = normalizeVector(queryVector);
      if (isZeroVector(normQuery)) {
        return [];
      }

      const loaded = ensureCache();
      const scored: Array<{ threadId: string; score: number }> = [];

      for (const [threadId, chunkVectors] of loaded.vectors.entries()) {
        const meta = loaded.meta.get(threadId);
        if (meta === undefined || !matchesFilter(meta, lifecycle, projectId)) {
          continue;
        }
        const bestSim = maxChunkSimilarity(normQuery, chunkVectors);
        if (bestSim <= 0) {
          continue;
        }
        const titleCount = loaded.titleCounts.get(meta.title) ?? 1;
        const recurring = isRecurringAutomation({
          titleCount,
          originPluginId: meta.originPluginId,
        });
        const adjusted = recurring ? bestSim * VECTOR_RECURRING_PENALTY : bestSim;
        scored.push({ threadId, score: adjusted });
      }

      scored.sort(
        (left, right) =>
          right.score - left.score || left.threadId.localeCompare(right.threadId),
      );
      return scored.slice(0, clampedLimit);
    },

    listRecent({ lifecycle, projectId, limit }) {
      const clampedLimit = Math.max(0, Math.floor(limit));
      if (clampedLimit === 0) {
        return [];
      }

      const filter = buildFilterClauses({ lifecycle, projectId, alias: 't' });
      const sql = `SELECT
          t.id, t.project_id, t.project_name, t.title, t.title_fallback,
          t.body_text, t.archived_at, t.updated_at, t.created_at,
          t.origin_plugin_id, t.turns_json
        FROM indexed_threads t
        WHERE 1 = 1${filter.sql}
        ORDER BY t.updated_at DESC
        LIMIT ?`;

      const rawRows = db.prepare(sql).all(...filter.params, clampedLimit);
      const records: StoredThreadRecord[] = [];
      for (const raw of rawRows) {
        const parsed = indexedThreadRowSchema.safeParse(raw);
        if (parsed.success) {
          records.push(rowToStoredRecord(parsed.data));
        }
      }
      return records;
    },

    getThreadRecords(threadIds) {
      const records = new Map<string, StoredThreadRecord>();
      if (threadIds.length === 0) {
        return records;
      }

      const uniqueIds = Array.from(new Set(threadIds));
      for (let start = 0; start < uniqueIds.length; start += SQL_IN_BATCH_SIZE) {
        const batch = uniqueIds.slice(start, start + SQL_IN_BATCH_SIZE);
        const placeholders = batch.map(() => '?').join(', ');
        const sql = `SELECT
            id, project_id, project_name, title, title_fallback, body_text,
            archived_at, updated_at, created_at, origin_plugin_id, turns_json
          FROM indexed_threads
          WHERE id IN (${placeholders})`;
        const rawRows = db.prepare(sql).all(...batch);
        for (const raw of rawRows) {
          const parsed = indexedThreadRowSchema.safeParse(raw);
          if (parsed.success) {
            records.set(parsed.data.id, rowToStoredRecord(parsed.data));
          }
        }
      }
      return records;
    },

    listProjects() {
      const rawRows = listProjectsSql.all();
      const projects: ProjectSummary[] = [];
      for (const raw of rawRows) {
        const parsed = projectRowSchema.safeParse(raw);
        if (parsed.success) {
          projects.push({
            id: parsed.data.project_id,
            name: parsed.data.project_name,
            threadCount: parsed.data.thread_count,
          });
        }
      }
      return projects;
    },

    getCounts() {
      const indexed = countRowSchema.safeParse(countIndexedSql.get());
      const embedded = countRowSchema.safeParse(countEmbeddedSql.get());
      const chunks = countRowSchema.safeParse(countChunksSql.get());
      return {
        indexedThreads: indexed.success ? indexed.data.count : 0,
        embeddedThreads: embedded.success ? embedded.data.count : 0,
        totalChunks: chunks.success ? chunks.data.count : 0,
      };
    },
  };
}
