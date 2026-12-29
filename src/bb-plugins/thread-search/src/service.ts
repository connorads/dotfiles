import type { IndexStatus, ProjectOption, SearchHit, SearchOutput } from '../contracts.ts';
import { buildSearchSnippet, buildThreadChunks } from './core/chunks.ts';
import type {
  ChunkKind,
  SearchMode,
  SearchRequest,
  StoredThreadRecord,
  ThreadDocument,
  ThreadSummary,
} from './core/domain.ts';
import { fuseRankings } from './core/ranking.ts';
import { buildFtsExpressions, tokenizeQuery } from './core/tokenizer.ts';
import type { ClockPort, EmbedderPort, IndexStorePort, ThreadSourcePort } from './ports.ts';

const BACKFILL_PAGE_SIZE = 100;
const CANDIDATE_MULTIPLIER = 3;
const MIN_CANDIDATE_POOL = 60;

export interface SearchServicePorts {
  readonly source: ThreadSourcePort;
  readonly store: IndexStorePort;
  readonly embedder: EmbedderPort;
  readonly clock: ClockPort;
  readonly log?: {
    readonly info: (message: string) => void;
    readonly warn: (message: string) => void;
  };
}

export interface BackfillResult {
  readonly processed: number;
  readonly skipped: number;
  readonly totalVisible: number;
  readonly aborted: boolean;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

function buildHitFromRecord(args: {
  record: StoredThreadRecord;
  tokens: readonly string[];
  score: number;
  matchKind: 'hybrid' | 'bm25' | 'vector';
}): SearchHit {
  const snippetResult = buildSearchSnippet({
    doc: args.record,
    tokens: args.tokens,
  });

  return {
    threadId: args.record.threadId,
    projectId: args.record.projectId,
    projectName: args.record.projectName,
    title: args.record.title,
    archived: args.record.archivedAt !== null,
    updatedAt: args.record.updatedAt,
    score: args.score,
    matchKind: args.matchKind,
    snippet: snippetResult.snippet,
    highlightRanges: [...snippetResult.highlightRanges],
    messageSeq: snippetResult.messageSeq,
  };
}

export class SearchService {
  private readonly source: ThreadSourcePort;
  private readonly store: IndexStorePort;
  private readonly embedder: EmbedderPort;
  private readonly clock: ClockPort;
  private readonly log?: {
    readonly info: (message: string) => void;
    readonly warn: (message: string) => void;
  };

  private backfilling = false;
  private totalVisibleThreads = 0;

  constructor(ports: SearchServicePorts) {
    this.source = ports.source;
    this.store = ports.store;
    this.embedder = ports.embedder;
    this.clock = ports.clock;
    this.log = ports.log;
  }

  getStatus(): IndexStatus {
    const counts = this.store.getCounts();
    const embedState = this.embedder.getState();
    return {
      indexedThreads: counts.indexedThreads,
      totalVisibleThreads: Math.max(this.totalVisibleThreads, counts.indexedThreads),
      embeddedThreads: counts.embeddedThreads,
      totalChunks: counts.totalChunks,
      backfilling: this.backfilling,
      embedderState: embedState.state,
      embedderDetail: embedState.detail,
    };
  }

  listProjects(): ProjectOption[] {
    return this.store.listProjects().map((project) => ({
      id: project.id,
      name: project.name,
      threadCount: project.threadCount,
    }));
  }

  isBackfilling(): boolean {
    return this.backfilling;
  }

  async search(req: SearchRequest): Promise<SearchOutput> {
    const startMs = this.clock.now();
    const trimmed = req.query.trim();

    if (trimmed.length === 0) {
      const recent = this.store.listRecent({
        lifecycle: req.lifecycle,
        projectId: req.projectId,
        limit: req.limit,
      });
      const hits = recent.map((record) =>
        buildHitFromRecord({
          record,
          tokens: [],
          score: 1,
          matchKind: 'bm25',
        }),
      );
      return {
        hits,
        durationMs: Math.max(0, this.clock.now() - startMs),
        mode: 'recent',
        status: this.getStatus(),
      };
    }

    const tokens = tokenizeQuery(trimmed);
    const ftsExpr = buildFtsExpressions(tokens);
    const candidateLimit = Math.max(req.limit * CANDIDATE_MULTIPLIER, MIN_CANDIDATE_POOL);

    const bm25Candidates =
      ftsExpr !== null
        ? this.store.searchBm25({
            andExpr: ftsExpr.andExpr,
            orExpr: ftsExpr.orExpr,
            lifecycle: req.lifecycle,
            projectId: req.projectId,
            limit: candidateLimit,
          })
        : [];

    const counts = this.store.getCounts();
    let mode: SearchMode = 'bm25';
    let ranked: Array<{ threadId: string; score: number; matchKind: 'hybrid' | 'bm25' | 'vector' }>;

    if (counts.embeddedThreads > 0) {
      const embedResult = await this.embedder.embedQuery(trimmed);
      if (embedResult.ok) {
        const vectorCandidates = this.store.searchVectors({
          queryVector: embedResult.vector,
          lifecycle: req.lifecycle,
          projectId: req.projectId,
          limit: candidateLimit,
        });
        mode = 'hybrid';
        ranked = fuseRankings({
          bm25Ids: bm25Candidates.map((item) => item.threadId),
          vectorIds: vectorCandidates.map((item) => item.threadId),
          limit: req.limit,
        });
      } else {
        ranked = bm25Candidates.slice(0, req.limit).map((item) => ({
          threadId: item.threadId,
          score: item.score,
          matchKind: 'bm25' as const,
        }));
      }
    } else {
      ranked = bm25Candidates.slice(0, req.limit).map((item) => ({
        threadId: item.threadId,
        score: item.score,
        matchKind: 'bm25' as const,
      }));
    }

    const records = this.store.getThreadRecords(ranked.map((item) => item.threadId));
    const hits: SearchHit[] = [];
    for (const item of ranked) {
      const record = records.get(item.threadId);
      if (record === undefined) {
        continue;
      }
      hits.push(
        buildHitFromRecord({
          record,
          tokens,
          score: item.score,
          matchKind: item.matchKind,
        }),
      );
    }

    return {
      hits,
      durationMs: Math.max(0, this.clock.now() - startMs),
      mode,
      status: this.getStatus(),
    };
  }

  async syncThread(threadId: string): Promise<boolean> {
    const doc = await this.source.getThreadDocument(threadId);
    if (doc === null) {
      return false;
    }
    await this.indexDocument(doc, false);
    return true;
  }

  markArchived(threadId: string, archivedAt: number | null, updatedAt: number): void {
    this.store.markArchived(threadId, archivedAt, updatedAt);
  }

  deleteThread(threadId: string): void {
    this.store.deleteThread(threadId);
  }

  async runBackfill(
    signal: AbortSignal,
    opts: { readonly force?: boolean } = {},
  ): Promise<BackfillResult> {
    if (this.backfilling) {
      return {
        processed: 0,
        skipped: 0,
        totalVisible: this.totalVisibleThreads,
        aborted: signal.aborted,
      };
    }

    this.backfilling = true;
    const force = opts.force ?? false;
    let processed = 0;
    let skipped = 0;
    let totalVisible = this.totalVisibleThreads;

    try {
      const active = await this.collectVisibleSummaries(false, signal);
      if (signal.aborted) {
        return { processed, skipped, totalVisible, aborted: true };
      }

      const archived = await this.collectVisibleSummaries(true, signal);
      if (signal.aborted) {
        return { processed, skipped, totalVisible, aborted: true };
      }

      active.sort((left, right) => right.updatedAt - left.updatedAt);
      archived.sort((left, right) => right.updatedAt - left.updatedAt);

      const ordered = [...active, ...archived];
      totalVisible = ordered.length;
      this.totalVisibleThreads = totalVisible;

      let embedderPermanentlyMissing = false;

      for (const summary of ordered) {
        if (signal.aborted) {
          return { processed, skipped, totalVisible, aborted: true };
        }

        if (!force && this.shouldSkipSummary(summary, embedderPermanentlyMissing)) {
          skipped += 1;
          continue;
        }

        const doc = await this.source.loadThreadDocument(summary);
        if (signal.aborted) {
          return { processed, skipped, totalVisible, aborted: true };
        }
        if (doc === null) {
          skipped += 1;
          continue;
        }

        const permanentlyMissing = await this.indexDocument(doc, embedderPermanentlyMissing);
        if (permanentlyMissing) {
          embedderPermanentlyMissing = true;
        }
        processed += 1;

        await yieldToEventLoop();
      }

      return { processed, skipped, totalVisible, aborted: signal.aborted };
    } finally {
      this.backfilling = false;
    }
  }

  private shouldSkipSummary(summary: ThreadSummary, embedderPermanentlyMissing: boolean): boolean {
    const indexedUpdatedAt = this.store.getIndexedUpdatedAt(summary.threadId);
    if (indexedUpdatedAt === null || indexedUpdatedAt < summary.updatedAt) {
      return false;
    }
    if (embedderPermanentlyMissing) {
      return true;
    }
    return this.store.hasVectors(summary.threadId);
  }

  private async collectVisibleSummaries(
    archived: boolean,
    signal: AbortSignal,
  ): Promise<ThreadSummary[]> {
    const collected: ThreadSummary[] = [];
    let offset = 0;

    while (!signal.aborted) {
      const page = await this.source.listVisibleThreadSummaries({
        archived,
        limit: BACKFILL_PAGE_SIZE,
        offset,
      });
      collected.push(...page);
      if (page.length < BACKFILL_PAGE_SIZE) {
        break;
      }
      offset += page.length;
    }

    return collected;
  }

  private async indexDocument(doc: ThreadDocument, skipEmbedding: boolean): Promise<boolean> {
    const chunks = buildThreadChunks(doc);
    const embeddedChunks: Array<{ kind: ChunkKind; vector: Float32Array | null }> = [];
    let permanentlyMissing = skipEmbedding;

    for (const chunk of chunks) {
      if (permanentlyMissing) {
        embeddedChunks.push({ kind: chunk.kind, vector: null });
        continue;
      }

      const result = await this.embedder.embedDocument(chunk.text);
      if (result.ok) {
        embeddedChunks.push({ kind: chunk.kind, vector: result.vector });
      } else {
        embeddedChunks.push({ kind: chunk.kind, vector: null });
        if (result.reason === 'model_missing' || result.reason === 'runtime_missing') {
          permanentlyMissing = true;
          this.log?.warn(`Embedder unavailable (${result.reason}): ${result.message}`);
        }
      }
    }

    this.store.upsertThread(doc, embeddedChunks);
    return permanentlyMissing;
  }
}

export function createSearchService(ports: SearchServicePorts): SearchService {
  return new SearchService(ports);
}
