import type {
  Bm25Candidate,
  ChunkKind,
  EmbedResult,
  EmbedderState,
  LifecycleFilter,
  ProjectSummary,
  StoredThreadRecord,
  ThreadDocument,
  ThreadSummary,
} from './core/domain.ts';

export interface ThreadSourcePort {
  listVisibleThreadSummaries(options: {
    archived: boolean;
    limit: number;
    offset: number;
  }): Promise<ThreadSummary[]>;
  listProjects(): Promise<Array<{ id: string; name: string }>>;
  loadThreadDocument(summary: ThreadSummary): Promise<ThreadDocument | null>;
  getThreadDocument(threadId: string): Promise<ThreadDocument | null>;
}

export interface IndexStorePort {
  upsertThread(
    doc: ThreadDocument,
    chunks: ReadonlyArray<{ kind: ChunkKind; vector: Float32Array | null }>,
  ): void;
  markArchived(threadId: string, archivedAt: number | null, updatedAt: number): void;
  deleteThread(threadId: string): void;
  getIndexedUpdatedAt(threadId: string): number | null;
  hasVectors(threadId: string): boolean;
  searchBm25(args: {
    andExpr: string;
    orExpr: string;
    lifecycle: LifecycleFilter;
    projectId: string | null;
    limit: number;
  }): Bm25Candidate[];
  searchVectors(args: {
    queryVector: Float32Array;
    lifecycle: LifecycleFilter;
    projectId: string | null;
    limit: number;
  }): Array<{ threadId: string; score: number }>;
  listRecent(args: {
    lifecycle: LifecycleFilter;
    projectId: string | null;
    limit: number;
  }): StoredThreadRecord[];
  getThreadRecords(threadIds: readonly string[]): Map<string, StoredThreadRecord>;
  listProjects(): ProjectSummary[];
  getCounts(): { indexedThreads: number; embeddedThreads: number; totalChunks: number };
}

export interface EmbedderPort {
  embedDocument(text: string): Promise<EmbedResult>;
  embedQuery(query: string): Promise<EmbedResult>;
  getState(): { state: EmbedderState; detail: string | null };
  dispose(): Promise<void>;
}

export interface ClockPort {
  now(): number;
}
