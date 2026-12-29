import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLlamaEmbedder } from './adapters/llama-embedder.ts';
import { createSqliteIndexStore, INDEX_MIGRATIONS } from './adapters/sqlite-store.ts';
import type { EmbedResult, EmbedderState, ThreadDocument, ThreadSummary } from './core/domain.ts';
import type { ClockPort, EmbedderPort, ThreadSourcePort } from './ports.ts';
import { SearchService } from './service.ts';

function createFakeSource(docs: readonly ThreadDocument[]): {
  source: ThreadSourcePort;
  loadedIds: string[];
} {
  const byId = new Map<string, ThreadDocument>();
  for (const doc of docs) {
    byId.set(doc.threadId, doc);
  }
  const loadedIds: string[] = [];

  const toSummary = (doc: ThreadDocument): ThreadSummary => ({
    threadId: doc.threadId,
    projectId: doc.projectId,
    projectName: doc.projectName,
    title: doc.title,
    archivedAt: doc.archivedAt,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  });

  const source: ThreadSourcePort = {
    async listVisibleThreadSummaries({ archived, limit, offset }) {
      const matching = Array.from(byId.values())
        .filter((doc) => (archived ? doc.archivedAt !== null : doc.archivedAt === null))
        .sort((left, right) => right.updatedAt - left.updatedAt)
        .map(toSummary);
      return matching.slice(offset, offset + limit);
    },
    async listProjects() {
      const seen = new Map<string, string>();
      for (const doc of byId.values()) {
        seen.set(doc.projectId, doc.projectName);
      }
      return Array.from(seen.entries()).map(([id, name]) => ({ id, name }));
    },
    async loadThreadDocument(summary) {
      loadedIds.push(summary.threadId);
      return byId.get(summary.threadId) ?? null;
    },
    async getThreadDocument(threadId) {
      loadedIds.push(threadId);
      return byId.get(threadId) ?? null;
    },
  };

  return { source, loadedIds };
}

function createFakeEmbedder(
  handler: (input: string, kind: 'document' | 'query') => EmbedResult,
  initialState: { state: EmbedderState; detail: string | null } = {
    state: 'ready',
    detail: null,
  },
): EmbedderPort & { disposed: boolean; queries: string[] } {
  const state = { ...initialState };
  const queries: string[] = [];
  let disposed = false;

  return {
    get disposed() {
      return disposed;
    },
    queries,
    async embedDocument(text) {
      const res = handler(text, 'document');
      if (!res.ok) {
        state.state = 'unavailable';
        state.detail = res.message;
      }
      return res;
    },
    async embedQuery(query) {
      queries.push(query);
      const res = handler(query, 'query');
      if (!res.ok) {
        state.state = 'unavailable';
        state.detail = res.message;
      }
      return res;
    },
    getState() {
      return { ...state };
    },
    async dispose() {
      disposed = true;
    },
  };
}

function makeDoc(overrides: Partial<ThreadDocument> & { threadId: string }): ThreadDocument {
  return {
    threadId: overrides.threadId,
    projectId: overrides.projectId ?? 'proj_main',
    projectName: overrides.projectName ?? 'Main',
    title: overrides.title ?? `Thread ${overrides.threadId}`,
    archivedAt: overrides.archivedAt ?? null,
    createdAt: overrides.createdAt ?? 1_000,
    updatedAt: overrides.updatedAt ?? 2_000,
    turns: overrides.turns ?? [
      {
        role: 'user',
        text: overrides.bodyText ?? 'Default body text',
        messageSeq: 1,
        createdAt: 1_000,
      },
    ],
    bodyText: overrides.bodyText ?? 'Default body text',
  };
}

describe('SearchService', () => {
  let db: DatabaseSync;
  let nowMs: number;
  let clock: ClockPort;

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    for (const stmt of INDEX_MIGRATIONS) {
      db.exec(stmt);
    }
    nowMs = 10_000;
    clock = {
      now: () => {
        nowMs += 5;
        return nowMs;
      },
    };
  });

  afterEach(() => {
    db.close();
  });

  it('fuses BM25 and vector candidates via hybrid RRF and builds highlighted snippets', async () => {
    const docs = [
      makeDoc({
        threadId: 'thr_hybrid',
        title: 'OAuth Token Refresh Bug',
        turns: [
          {
            role: 'user',
            text: 'Fix OAuth token refresh loop on mobile clients.',
            messageSeq: 4,
            createdAt: 1_000,
          },
        ],
        bodyText: 'Fix OAuth token refresh loop on mobile clients.',
      }),
      makeDoc({
        threadId: 'thr_semantic_only',
        title: 'Session Expiry Handling',
        turns: [
          {
            role: 'user',
            text: 'Renew expired credentials automatically without forcing sign-in.',
            messageSeq: 7,
            createdAt: 1_000,
          },
        ],
        bodyText: 'Renew expired credentials automatically without forcing sign-in.',
      }),
      makeDoc({
        threadId: 'thr_bm25_only',
        title: 'OAuth Documentation',
        turns: [
          {
            role: 'user',
            text: 'Write OAuth onboarding docs for new engineers.',
            messageSeq: 2,
            createdAt: 1_000,
          },
        ],
        bodyText: 'Write OAuth onboarding docs for new engineers.',
      }),
    ];

    const { source } = createFakeSource(docs);
    const store = createSqliteIndexStore(db);
    const embedder = createFakeEmbedder((text, kind) => {
      if (kind === 'query') {
        return { ok: true, vector: new Float32Array([1, 0, 0]) };
      }
      if (text.includes('OAuth Token Refresh Bug')) {
        return { ok: true, vector: new Float32Array([0.95, 0.31, 0]) };
      }
      if (text.includes('Session Expiry Handling')) {
        return { ok: true, vector: new Float32Array([0.99, 0.14, 0]) };
      }
      return { ok: true, vector: new Float32Array([0, 0, 1]) };
    });

    const service = new SearchService({ source, store, embedder, clock });
    await service.runBackfill(new AbortController().signal);

    const response = await service.search({
      query: 'oauth refresh',
      lifecycle: 'all',
      projectId: null,
      limit: 10,
    });

    expect(response.mode).toBe('hybrid');
    expect(response.durationMs).toBeGreaterThanOrEqual(5);
    expect(response.hits[0]?.threadId).toBe('thr_hybrid');
    expect(response.hits[0]?.matchKind).toBe('hybrid');
    expect(response.hits[0]?.messageSeq).toBe(4);
    expect(response.hits[0]?.highlightRanges.length).toBeGreaterThan(0);

    const semanticHit = response.hits.find((hit) => hit.threadId === 'thr_semantic_only');
    expect(semanticHit?.matchKind).toBe('vector');
    expect(semanticHit?.messageSeq).toBe(7);

    const bm25Hit = response.hits.find((hit) => hit.threadId === 'thr_bm25_only');
    expect(bm25Hit?.matchKind).toBe('bm25');
  });

  it('falls back to pure BM25 automatically when embedder returns model_missing', async () => {
    const docs = [
      makeDoc({
        threadId: 'thr_1',
        title: 'SQLite WAL Checkpoint',
        bodyText: 'Investigate WAL file growth under heavy writes.',
      }),
    ];
    const { source } = createFakeSource(docs);
    const store = createSqliteIndexStore(db);
    const embedder = createFakeEmbedder(
      () => ({
        ok: false,
        reason: 'model_missing',
        message: 'Model file not found',
      }),
      { state: 'unavailable', detail: 'Model file not found' },
    );

    const service = new SearchService({ source, store, embedder, clock });
    await service.runBackfill(new AbortController().signal);

    const response = await service.search({
      query: 'checkpoint',
      lifecycle: 'all',
      projectId: null,
      limit: 10,
    });

    expect(response.mode).toBe('bm25');
    expect(response.hits.map((hit) => hit.threadId)).toEqual(['thr_1']);
    expect(response.hits[0]?.matchKind).toBe('bm25');
    expect(response.status.embedderState).toBe('unavailable');
    expect(response.status.embeddedThreads).toBe(0);
    expect(response.status.indexedThreads).toBe(1);
  });

  it('returns recent threads in recent mode when query is empty and honours filters', async () => {
    const docs = [
      makeDoc({
        threadId: 'thr_old',
        projectId: 'proj_a',
        projectName: 'Alpha',
        updatedAt: 1_000,
      }),
      makeDoc({
        threadId: 'thr_new',
        projectId: 'proj_a',
        projectName: 'Alpha',
        updatedAt: 5_000,
      }),
      makeDoc({
        threadId: 'thr_arch',
        projectId: 'proj_b',
        projectName: 'Beta',
        archivedAt: 4_000,
        updatedAt: 6_000,
      }),
    ];

    const { source } = createFakeSource(docs);
    const store = createSqliteIndexStore(db);
    const embedder = createFakeEmbedder(() => ({
      ok: true,
      vector: new Float32Array([1, 0]),
    }));

    const service = new SearchService({ source, store, embedder, clock });
    await service.runBackfill(new AbortController().signal);

    const recentActive = await service.search({
      query: '   ',
      lifecycle: 'active',
      projectId: null,
      limit: 10,
    });
    expect(recentActive.mode).toBe('recent');
    expect(recentActive.hits.map((hit) => hit.threadId)).toEqual(['thr_new', 'thr_old']);
    expect(embedder.queries).toHaveLength(0);

    const recentArchived = await service.search({
      query: '',
      lifecycle: 'archived',
      projectId: 'proj_b',
      limit: 10,
    });
    expect(recentArchived.hits.map((hit) => hit.threadId)).toEqual(['thr_arch']);
    expect(recentArchived.hits[0]?.archived).toBe(true);
  });

  it('syncs individual threads, skips missing/non-visible threads, and reflects archive/delete', async () => {
    const docs = [
      makeDoc({
        threadId: 'thr_live',
        title: 'Tailscale Funnel Debugging',
        updatedAt: 3_000,
      }),
    ];
    const { source } = createFakeSource(docs);
    const store = createSqliteIndexStore(db);
    const embedder = createFakeEmbedder(() => ({
      ok: true,
      vector: new Float32Array([1, 0]),
    }));

    const service = new SearchService({ source, store, embedder, clock });

    expect(await service.syncThread('thr_missing')).toBe(false);
    expect(await service.syncThread('thr_live')).toBe(true);

    service.markArchived('thr_live', 4_000, 4_000);
    const archivedHits = await service.search({
      query: 'tailscale',
      lifecycle: 'archived',
      projectId: null,
      limit: 10,
    });
    expect(archivedHits.hits.map((hit) => hit.threadId)).toEqual(['thr_live']);

    service.deleteThread('thr_live');
    const afterDelete = await service.search({
      query: 'tailscale',
      lifecycle: 'all',
      projectId: null,
      limit: 10,
    });
    expect(afterDelete.hits).toHaveLength(0);
  });

  it('runs active threads before archived, supports clean abort and resumable backfill, and honours force', async () => {
    const docs = [
      makeDoc({ threadId: 'thr_active_1', updatedAt: 10_000 }),
      makeDoc({ threadId: 'thr_active_2', updatedAt: 8_000 }),
      makeDoc({ threadId: 'thr_archived_1', archivedAt: 5_000, updatedAt: 9_000 }),
    ];

    const { source, loadedIds } = createFakeSource(docs);
    const store = createSqliteIndexStore(db);
    const abortController = new AbortController();

    let embedCalls = 0;
    const embedder = createFakeEmbedder(() => {
      embedCalls += 1;
      if (embedCalls === 1) {
        // Abort right after first thread finishes embedding.
        abortController.abort();
      }
      return { ok: true, vector: new Float32Array([1, 0]) };
    });

    const service = new SearchService({ source, store, embedder, clock });

    const firstPass = await service.runBackfill(abortController.signal);
    expect(firstPass.aborted).toBe(true);
    expect(firstPass.processed).toBe(1);
    expect(loadedIds).toEqual(['thr_active_1']);
    expect(service.isBackfilling()).toBe(false);

    // Resume: skips thr_active_1, indexes thr_active_2 then thr_archived_1.
    const secondPass = await service.runBackfill(new AbortController().signal);
    expect(secondPass.aborted).toBe(false);
    expect(secondPass.skipped).toBe(1);
    expect(secondPass.processed).toBe(2);
    expect(loadedIds).toEqual(['thr_active_1', 'thr_active_2', 'thr_archived_1']);

    // Force reindex processes all 3 again.
    const forcePass = await service.runBackfill(new AbortController().signal, { force: true });
    expect(forcePass.processed).toBe(3);
    expect(forcePass.skipped).toBe(0);
  });
});

describe('createLlamaEmbedder', () => {
  it('returns model_missing cleanly without throwing when GGUF path does not exist', async () => {
    const embedder = createLlamaEmbedder({
      modelPath: '/nonexistent/path/embeddinggemma.gguf',
    });

    expect(embedder.getState().state).toBe('unavailable');
    const result = await embedder.embedQuery('hello');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('model_missing');
    }
    await embedder.dispose();
  });

  it('formats EmbeddingGemma query prompts, serialises concurrent calls, and disposes cleanly', async () => {
    const calls: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    let contextDisposed = false;
    let modelDisposed = false;

    const embedder = createLlamaEmbedder({
      // Point modelPath and llamaModulePath at existing files so existsSync passes while loadRuntime is faked.
      modelPath: import.meta.filename,
      llamaModulePath: import.meta.filename,
      idleMs: 60_000,
      loadRuntime: async () => ({
        getLlama: async () => ({
          loadModel: async () => ({
            createEmbeddingContext: async () => ({
              getEmbeddingFor: async (input: string) => {
                inFlight += 1;
                maxInFlight = Math.max(maxInFlight, inFlight);
                calls.push(input);
                await new Promise((resolve) => setTimeout(resolve, 10));
                inFlight -= 1;
                return { vector: [3, 4] };
              },
              dispose: async () => {
                contextDisposed = true;
              },
            }),
            dispose: async () => {
              modelDisposed = true;
            },
          }),
        }),
      }),
    });

    const [docRes, queryRes] = await Promise.all([
      embedder.embedDocument('title: Test | text: Hello'),
      embedder.embedQuery('find sqlite bug'),
    ]);

    expect(maxInFlight).toBe(1);
    expect(calls).toEqual([
      'title: Test | text: Hello',
      'task: search result | query: find sqlite bug',
    ]);
    expect(docRes.ok).toBe(true);
    expect(queryRes.ok).toBe(true);
    if (queryRes.ok) {
      expect(queryRes.vector[0]).toBeCloseTo(0.6, 4);
      expect(queryRes.vector[1]).toBeCloseTo(0.8, 4);
    }
    expect(embedder.getState().state).toBe('ready');

    await embedder.dispose();
    expect(contextDisposed).toBe(true);
    expect(modelDisposed).toBe(true);
  });

  it('unloads idle embedding context and model after idleMs and returns to idle state', async () => {
    vi.useFakeTimers();
    let contextDisposeCount = 0;
    let modelDisposeCount = 0;

    try {
      const embedder = createLlamaEmbedder({
        modelPath: import.meta.filename,
        llamaModulePath: import.meta.filename,
        idleMs: 2_000,
        loadRuntime: async () => ({
          getLlama: async () => ({
            loadModel: async () => ({
              createEmbeddingContext: async () => ({
                getEmbeddingFor: async () => ({ vector: [1, 0] }),
                dispose: async () => {
                  contextDisposeCount += 1;
                },
              }),
              dispose: async () => {
                modelDisposeCount += 1;
              },
            }),
          }),
        }),
      });

      const res = await embedder.embedQuery('check idle unload');
      expect(res.ok).toBe(true);
      expect(embedder.getState().state).toBe('ready');

      await vi.advanceTimersByTimeAsync(2_100);
      expect(contextDisposeCount).toBe(1);
      expect(modelDisposeCount).toBe(1);
      expect(embedder.getState().state).toBe('idle');

      await embedder.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
