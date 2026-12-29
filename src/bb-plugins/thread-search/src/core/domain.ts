export type ChunkKind = 'opening' | 'followups' | 'conclusion';

export type LifecycleFilter = 'all' | 'active' | 'archived';

export type MatchKind = 'hybrid' | 'bm25' | 'vector';

export type SearchMode = 'hybrid' | 'bm25' | 'recent';

export type EmbedderState = 'ready' | 'idle' | 'unavailable';

export type EmbedFailureReason = 'model_missing' | 'runtime_missing' | 'failed';

export type EmbedResult =
  | {
      readonly ok: true;
      readonly vector: Float32Array;
    }
  | {
      readonly ok: false;
      readonly reason: EmbedFailureReason;
      readonly message: string;
    };

export interface EmbedderStatus {
  readonly state: EmbedderState;
  readonly detail: string | null;
}

export interface ThreadTurn {
  readonly role: 'user' | 'assistant';
  readonly text: string;
  readonly messageSeq: number;
  readonly createdAt: number;
}

export interface ThreadSummary {
  readonly threadId: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly title: string;
  readonly archivedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ThreadDocument extends ThreadSummary {
  readonly turns: readonly ThreadTurn[];
  readonly bodyText: string;
}

export interface StoredThreadRecord {
  readonly threadId: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly title: string;
  readonly bodyText: string;
  readonly turns: readonly ThreadTurn[];
  readonly archivedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ThreadChunk {
  readonly kind: ChunkKind;
  readonly text: string;
  readonly messageSeq: number | null;
}

export interface HighlightRange {
  readonly start: number;
  readonly end: number;
}

export interface SnippetResult {
  readonly snippet: string;
  readonly highlightRanges: readonly HighlightRange[];
  readonly messageSeq: number | null;
}

export interface StoredChunkVector {
  readonly threadId: string;
  readonly kind: ChunkKind;
  readonly vector: Float32Array;
}

export interface Bm25Candidate {
  readonly threadId: string;
  readonly score: number;
  readonly matchedIn: 'and' | 'or';
}

export interface VectorCandidate {
  readonly threadId: string;
  readonly score: number;
}

export interface RankedThread {
  readonly threadId: string;
  readonly score: number;
  readonly matchKind: MatchKind;
}

export interface SearchRequest {
  readonly query: string;
  readonly lifecycle: LifecycleFilter;
  readonly projectId: string | null;
  readonly limit: number;
}

export interface ProjectSummary {
  readonly id: string;
  readonly name: string;
  readonly threadCount: number;
}

export interface IndexCounts {
  readonly indexedThreads: number;
  readonly embeddedThreads: number;
  readonly totalChunks: number;
}
