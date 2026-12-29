import type { MatchKind } from './domain.ts';

const BYTES_PER_FLOAT32 = 4;
const DEFAULT_RRF_K = 30;
const DEFAULT_BM25_WEIGHT = 1.0;
const DEFAULT_VECTOR_WEIGHT = 1.2;
const RECURRING_TITLE_THRESHOLD = 5;

export function normalizeVector(input: Float32Array | readonly number[]): Float32Array {
  let maxAbs = 0;
  for (let i = 0; i < input.length; i += 1) {
    const val = input[i] ?? 0;
    if (Number.isFinite(val)) {
      const abs = Math.abs(val);
      if (abs > maxAbs) {
        maxAbs = abs;
      }
    }
  }

  const out = new Float32Array(input.length);
  if (maxAbs === 0) {
    return out;
  }

  // Scale by maxAbs so extreme magnitudes in number[] never overflow or underflow float64.
  let scaledSumSq = 0;
  for (let i = 0; i < input.length; i += 1) {
    const val = input[i] ?? 0;
    const scaled = Number.isFinite(val) ? val / maxAbs : 0;
    scaledSumSq += scaled * scaled;
  }

  const scaledNorm = Math.sqrt(scaledSumSq);
  if (scaledNorm === 0 || !Number.isFinite(scaledNorm)) {
    return out;
  }

  for (let i = 0; i < input.length; i += 1) {
    const val = input[i] ?? 0;
    const scaled = Number.isFinite(val) ? val / maxAbs : 0;
    out[i] = scaled / scaledNorm;
  }
  return out;
}

export function packFloat32(vec: Float32Array): Uint8Array {
  const buffer = new ArrayBuffer(vec.length * BYTES_PER_FLOAT32);
  const view = new DataView(buffer);
  for (let i = 0; i < vec.length; i += 1) {
    view.setFloat32(i * BYTES_PER_FLOAT32, vec[i] ?? 0, true);
  }
  return new Uint8Array(buffer);
}

export function unpackFloat32(bytes: Uint8Array): Float32Array {
  const count = Math.floor(bytes.byteLength / BYTES_PER_FLOAT32);
  const view = new DataView(bytes.buffer, bytes.byteOffset, count * BYTES_PER_FLOAT32);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = view.getFloat32(i * BYTES_PER_FLOAT32, true);
  }
  return out;
}

function clampUnit(value: number): number {
  if (value > 1) {
    return 1;
  }
  if (value < -1) {
    return -1;
  }
  return value;
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) {
    return 0;
  }

  let dot = 0;
  let normASq = 0;
  let normBSq = 0;

  for (let i = 0; i < a.length; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (!Number.isFinite(av) || !Number.isFinite(bv)) {
      return 0;
    }
    dot += av * bv;
    normASq += av * av;
    normBSq += bv * bv;
  }

  if (normASq === 0 || normBSq === 0) {
    return 0;
  }

  const denom = Math.sqrt(normASq) * Math.sqrt(normBSq);
  if (denom === 0 || !Number.isFinite(denom)) {
    return 0;
  }

  return clampUnit(dot / denom);
}

export function isRecurringAutomation(args: {
  titleCount: number;
  originPluginId: string | null;
}): boolean {
  return args.titleCount >= RECURRING_TITLE_THRESHOLD || args.originPluginId === 'automations';
}

interface FusionAccumulator {
  bm25Score: number;
  vecScore: number;
  hasBm25: boolean;
  hasVec: boolean;
  bestRank: number;
}

function deduplicateIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const id of ids) {
    if (!seen.has(id)) {
      seen.add(id);
      unique.push(id);
    }
  }
  return unique;
}

function matchKindPriority(kind: MatchKind): number {
  if (kind === 'hybrid') {
    return 0;
  }
  if (kind === 'vector') {
    return 1;
  }
  return 2;
}

export function fuseRankings(args: {
  bm25Ids: readonly string[];
  vectorIds: readonly string[];
  limit: number;
  k?: number;
  bm25Weight?: number;
  vecWeight?: number;
}): Array<{ threadId: string; score: number; matchKind: 'hybrid' | 'bm25' | 'vector' }> {
  const limit = Math.floor(args.limit);
  if (limit <= 0) {
    return [];
  }

  const k = args.k ?? DEFAULT_RRF_K;
  const bm25Weight = args.bm25Weight ?? DEFAULT_BM25_WEIGHT;
  const vecWeight = args.vecWeight ?? DEFAULT_VECTOR_WEIGHT;
  const entries = new Map<string, FusionAccumulator>();

  const uniqueBm25 = deduplicateIds(args.bm25Ids);
  for (let idx = 0; idx < uniqueBm25.length; idx += 1) {
    const id = uniqueBm25[idx];
    if (id === undefined) {
      continue;
    }
    const rank = idx + 1;
    const denom = k + rank;
    const score = denom > 0 ? bm25Weight / denom : 0;
    entries.set(id, {
      bm25Score: score,
      vecScore: 0,
      hasBm25: true,
      hasVec: false,
      bestRank: rank,
    });
  }

  const uniqueVec = deduplicateIds(args.vectorIds);
  for (let idx = 0; idx < uniqueVec.length; idx += 1) {
    const id = uniqueVec[idx];
    if (id === undefined) {
      continue;
    }
    const rank = idx + 1;
    const denom = k + rank;
    const score = denom > 0 ? vecWeight / denom : 0;
    const existing = entries.get(id);
    if (existing !== undefined) {
      existing.vecScore = score;
      existing.hasVec = true;
      existing.bestRank = Math.min(existing.bestRank, rank);
    } else {
      entries.set(id, {
        bm25Score: 0,
        vecScore: score,
        hasBm25: false,
        hasVec: true,
        bestRank: rank,
      });
    }
  }

  const ranked = Array.from(entries.entries()).map(([threadId, acc]) => {
    const matchKind: MatchKind =
      acc.hasBm25 && acc.hasVec ? 'hybrid' : acc.hasBm25 ? 'bm25' : 'vector';
    return {
      threadId,
      score: acc.bm25Score + acc.vecScore,
      matchKind,
      bestRank: acc.bestRank,
    };
  });

  ranked.sort(
    (left, right) =>
      right.score - left.score ||
      matchKindPriority(left.matchKind) - matchKindPriority(right.matchKind) ||
      left.bestRank - right.bestRank ||
      left.threadId.localeCompare(right.threadId),
  );

  return ranked.slice(0, limit).map(({ threadId, score, matchKind }) => ({
    threadId,
    score,
    matchKind,
  }));
}
