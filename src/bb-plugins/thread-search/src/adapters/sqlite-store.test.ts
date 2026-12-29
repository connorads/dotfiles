import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ThreadDocument } from '../core/domain.ts';
import { buildFtsExpressions, tokenizeQuery } from '../core/tokenizer.ts';
import { createSqliteIndexStore, INDEX_MIGRATIONS } from './sqlite-store.ts';

function makeDoc(overrides: Partial<ThreadDocument> = {}): ThreadDocument {
  const threadId = overrides.threadId ?? 'thr_1';
  return {
    threadId,
    projectId: overrides.projectId ?? 'proj_alpha',
    projectName: overrides.projectName ?? 'Alpha',
    title: overrides.title ?? 'Default Thread Title',
    archivedAt: overrides.archivedAt ?? null,
    createdAt: overrides.createdAt ?? 1_000,
    updatedAt: overrides.updatedAt ?? 2_000,
    turns: overrides.turns ?? [
      {
        role: 'user',
        text: 'How do we migrate the database schema?',
        messageSeq: 1,
        createdAt: 1_000,
      },
      {
        role: 'assistant',
        text: 'Use append-only SQL migrations inside a transaction.',
        messageSeq: 2,
        createdAt: 1_500,
      },
    ],
    bodyText:
      overrides.bodyText ??
      'How do we migrate the database schema?\n\nUse append-only SQL migrations inside a transaction.',
  };
}

function applyMigrations(db: DatabaseSync): void {
  for (const statement of INDEX_MIGRATIONS) {
    db.exec(statement);
  }
}

describe('createSqliteIndexStore', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    applyMigrations(db);
  });

  afterEach(() => {
    db.close();
  });

  it('applies migrations idempotently and reports initial zero counts', () => {
    applyMigrations(db);
    const store = createSqliteIndexStore(db);
    expect(store.getCounts()).toEqual({
      indexedThreads: 0,
      embeddedThreads: 0,
      totalChunks: 0,
    });
    expect(store.listProjects()).toEqual([]);
  });

  it('supports FTS5 porter stemming and BM25 title over assistant weighting', () => {
    const store = createSqliteIndexStore(db);

    store.upsertThread(
      makeDoc({
        threadId: 'thr_title',
        title: 'Database Migration Plan',
        turns: [
          { role: 'user', text: 'Let us review the rollout.', messageSeq: 1, createdAt: 100 },
        ],
        bodyText: 'Let us review the rollout.',
      }),
      [],
    );

    store.upsertThread(
      makeDoc({
        threadId: 'thr_assistant',
        title: 'Weekly Sync Notes',
        turns: [
          { role: 'user', text: 'Any updates?', messageSeq: 1, createdAt: 100 },
          {
            role: 'assistant',
            text: 'We discussed migrating the legacy billing tables.',
            messageSeq: 2,
            createdAt: 200,
          },
        ],
        bodyText: 'Any updates?\n\nWe discussed migrating the legacy billing tables.',
      }),
      [],
    );

    const expr = buildFtsExpressions(tokenizeQuery('migrated'));
    expect(expr).not.toBeNull();
    if (expr === null) {
      return;
    }

    const hits = store.searchBm25({
      andExpr: expr.andExpr,
      orExpr: expr.orExpr,
      lifecycle: 'all',
      projectId: null,
      limit: 10,
    });

    expect(hits.map((hit) => hit.threadId)).toEqual(['thr_title', 'thr_assistant']);
    expect(hits[0]?.score).toBeGreaterThan(hits[1]?.score ?? 0);
  });

  it('boosts AND matches 2.0x over OR-only matches', () => {
    const store = createSqliteIndexStore(db);

    store.upsertThread(
      makeDoc({
        threadId: 'thr_both',
        title: 'Postgres Indexing Notes',
        turns: [{ role: 'user', text: 'Tuning postgres and sqlite', messageSeq: 1, createdAt: 100 }],
        bodyText: 'Tuning postgres and sqlite',
      }),
      [],
    );

    store.upsertThread(
      makeDoc({
        threadId: 'thr_one',
        title: 'Postgres Postgres Postgres',
        turns: [{ role: 'user', text: 'Postgres configuration only', messageSeq: 1, createdAt: 100 }],
        bodyText: 'Postgres configuration only',
      }),
      [],
    );

    const expr = buildFtsExpressions(tokenizeQuery('postgres sqlite'));
    expect(expr).not.toBeNull();
    if (expr === null) {
      return;
    }

    const hits = store.searchBm25({
      andExpr: expr.andExpr,
      orExpr: expr.orExpr,
      lifecycle: 'all',
      projectId: null,
      limit: 10,
    });

    expect(hits).toHaveLength(2);
    expect(hits[0]?.threadId).toBe('thr_both');
    expect(hits[0]?.matchedIn).toBe('and');
    expect(hits[1]?.threadId).toBe('thr_one');
    expect(hits[1]?.matchedIn).toBe('or');
  });

  it('down-ranks recurring automated threads 0.5x in BM25 without hiding them', () => {
    const store = createSqliteIndexStore(db);

    for (let i = 1; i <= 5; i += 1) {
      store.upsertThread(
        makeDoc({
          threadId: `thr_auto_${i}`,
          title: 'Daily Telemetry Digest',
          updatedAt: 5_000 + i,
          turns: [
            {
              role: 'user',
              text: 'Check telemetry latency and cache hit rate.',
              messageSeq: 1,
              createdAt: 5_000 + i,
            },
          ],
          bodyText: 'Check telemetry latency and cache hit rate.',
        }),
        [],
      );
    }

    store.upsertThread(
      makeDoc({
        threadId: 'thr_unique',
        title: 'Telemetry Investigation',
        updatedAt: 3_000,
        turns: [
          {
            role: 'user',
            text: 'Check telemetry latency and cache hit rate.',
            messageSeq: 1,
            createdAt: 3_000,
          },
        ],
        bodyText: 'Check telemetry latency and cache hit rate.',
      }),
      [],
    );

    const expr = buildFtsExpressions(tokenizeQuery('telemetry latency'));
    expect(expr).not.toBeNull();
    if (expr === null) {
      return;
    }

    const hits = store.searchBm25({
      andExpr: expr.andExpr,
      orExpr: expr.orExpr,
      lifecycle: 'all',
      projectId: null,
      limit: 10,
    });

    expect(hits).toHaveLength(6);
    expect(hits[0]?.threadId).toBe('thr_unique');

    // Also verify origin_plugin_id = 'automations' triggers the 0.5x penalty.
    db.prepare(`UPDATE indexed_threads SET origin_plugin_id = 'automations' WHERE id = ?`).run(
      'thr_unique',
    );
    const hitsAfterOrigin = store.searchBm25({
      andExpr: expr.andExpr,
      orExpr: expr.orExpr,
      lifecycle: 'all',
      projectId: null,
      limit: 10,
    });
    const uniqueScoreBefore = hits[0]?.score ?? 0;
    const uniqueScoreAfter = hitsAfterOrigin.find((h) => h.threadId === 'thr_unique')?.score ?? 0;
    expect(uniqueScoreAfter).toBeCloseTo(uniqueScoreBefore * 0.5, 4);
  });

  it('persists vector BLOBs across reload, takes max chunk similarity, and applies 0.85x recurring penalty', () => {
    const store1 = createSqliteIndexStore(db);

    store1.upsertThread(
      makeDoc({ threadId: 'thr_a', title: 'Alpha Deep Dive' }),
      [
        { kind: 'opening', vector: new Float32Array([0, 1, 0, 0]) },
        { kind: 'conclusion', vector: new Float32Array([1, 0, 0, 0]) },
      ],
    );

    store1.upsertThread(
      makeDoc({ threadId: 'thr_b', title: 'Beta Summary' }),
      [{ kind: 'opening', vector: new Float32Array([0.9, 0.4359, 0, 0]) }],
    );

    db.prepare(`UPDATE indexed_threads SET origin_plugin_id = 'automations' WHERE id = ?`).run(
      'thr_a',
    );

    // Reload via a brand new store instance to prove SQLite BLOB deserialisation works.
    const store2 = createSqliteIndexStore(db);
    expect(store2.hasVectors('thr_a')).toBe(true);
    expect(store2.getCounts()).toEqual({
      indexedThreads: 2,
      embeddedThreads: 2,
      totalChunks: 3,
    });

    const vecHits = store2.searchVectors({
      queryVector: new Float32Array([1, 0, 0, 0]),
      lifecycle: 'all',
      projectId: null,
      limit: 10,
    });

    // thr_a has cosine 1.0 * 0.85 = 0.85; thr_b has cosine ~0.90.
    expect(vecHits.map((hit) => hit.threadId)).toEqual(['thr_b', 'thr_a']);
    expect(vecHits[0]?.score).toBeCloseTo(0.9, 2);
    expect(vecHits[1]?.score).toBeCloseTo(0.85, 4);
  });

  it('honours lifecycle and project filters and syncs archive/unarchive/delete across store and cache', () => {
    const store = createSqliteIndexStore(db);

    store.upsertThread(
      makeDoc({
        threadId: 'thr_active_alpha',
        projectId: 'proj_alpha',
        projectName: 'Alpha',
        title: 'Deployment Checklist',
        archivedAt: null,
        updatedAt: 10_000,
      }),
      [{ kind: 'opening', vector: new Float32Array([1, 0, 0]) }],
    );

    store.upsertThread(
      makeDoc({
        threadId: 'thr_archived_beta',
        projectId: 'proj_beta',
        projectName: 'Beta',
        title: 'Deployment Retrospective',
        archivedAt: 9_000,
        updatedAt: 9_000,
      }),
      [{ kind: 'opening', vector: new Float32Array([1, 0, 0]) }],
    );

    // Prime vector cache before mutations.
    expect(
      store
        .searchVectors({
          queryVector: new Float32Array([1, 0, 0]),
          lifecycle: 'active',
          projectId: null,
          limit: 10,
        })
        .map((hit) => hit.threadId),
    ).toEqual(['thr_active_alpha']);

    expect(
      store
        .searchVectors({
          queryVector: new Float32Array([1, 0, 0]),
          lifecycle: 'archived',
          projectId: 'proj_beta',
          limit: 10,
        })
        .map((hit) => hit.threadId),
    ).toEqual(['thr_archived_beta']);

    const expr = buildFtsExpressions(tokenizeQuery('deployment'));
    expect(expr).not.toBeNull();
    if (expr !== null) {
      expect(
        store
          .searchBm25({
            andExpr: expr.andExpr,
            orExpr: expr.orExpr,
            lifecycle: 'archived',
            projectId: null,
            limit: 10,
          })
          .map((hit) => hit.threadId),
      ).toEqual(['thr_archived_beta']);
    }

    expect(
      store
        .listRecent({ lifecycle: 'all', projectId: 'proj_alpha', limit: 10 })
        .map((record) => record.threadId),
    ).toEqual(['thr_active_alpha']);

    expect(store.listProjects()).toEqual([
      { id: 'proj_alpha', name: 'Alpha', threadCount: 1 },
      { id: 'proj_beta', name: 'Beta', threadCount: 1 },
    ]);

    // Archive active thread and verify both SQL and vector cache reflect it.
    store.markArchived('thr_active_alpha', 11_000, 11_000);
    expect(store.getIndexedUpdatedAt('thr_active_alpha')).toBe(11_000);
    expect(
      store.searchVectors({
        queryVector: new Float32Array([1, 0, 0]),
        lifecycle: 'active',
        projectId: null,
        limit: 10,
      }),
    ).toEqual([]);

    // Unarchive and delete.
    store.markArchived('thr_active_alpha', null, 12_000);
    expect(
      store
        .searchVectors({
          queryVector: new Float32Array([1, 0, 0]),
          lifecycle: 'active',
          projectId: null,
          limit: 10,
        })
        .map((hit) => hit.threadId),
    ).toEqual(['thr_active_alpha']);

    store.deleteThread('thr_active_alpha');
    expect(store.getIndexedUpdatedAt('thr_active_alpha')).toBeNull();
    expect(store.hasVectors('thr_active_alpha')).toBe(false);
    expect(store.getThreadRecords(['thr_active_alpha', 'thr_archived_beta']).size).toBe(1);
    expect(
      store
        .searchVectors({
          queryVector: new Float32Array([1, 0, 0]),
          lifecycle: 'all',
          projectId: null,
          limit: 10,
        })
        .map((hit) => hit.threadId),
    ).toEqual(['thr_archived_beta']);
  });
});
