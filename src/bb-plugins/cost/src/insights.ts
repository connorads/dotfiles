import { providers, type Provider } from './records.ts';
import type { UsageRow } from './ledger.ts';
import { pricer, type Unit } from './report.ts';
import { sumParts, type RateCards } from './prices.ts';

/** One BB thread, or a thread with its sub-threads folded in, over the chosen period. */
export interface InsightPoint {
  threadId: string; title: string; provider: Provider; usd: number; tokens: number;
  requests: number; turns: number; peakContext: number; subThreads: number;
}
export type Metric = 'requests' | 'turns' | 'peakContext';

export const pointValue = (point: InsightPoint, unit: Unit) => unit === 'tokens' ? point.tokens : point.usd;

/** Follow parent links to the thread that started the chain. Bounded, so a cycle in bad data cannot hang. */
export function rootOf(parents: ReadonlyMap<string, string>, threadId: string): string {
  let current = threadId;
  for (let hop = 0; hop < 32; hop += 1) {
    const parent = parents.get(current);
    if (!parent) return current;
    current = parent;
  }
  return current;
}

/** Fold each sub-thread into its root: cost, requests and turns add up; peak context is the largest any thread reached. */
export function foldThreads(points: readonly InsightPoint[], parents: ReadonlyMap<string, string>,
  describe: (threadId: string) => { title: string; provider: Provider } | undefined): InsightPoint[] {
  const roots = new Map<string, InsightPoint>();
  for (const point of points) {
    const id = rootOf(parents, point.threadId);
    const known = roots.get(id);
    if (!known) {
      const info = id === point.threadId ? point : describe(id) ?? point;
      roots.set(id, { ...point, threadId: id, title: info.title, provider: info.provider, subThreads: id === point.threadId ? 0 : 1 });
      continue;
    }
    known.usd += point.usd; known.tokens += point.tokens; known.requests += point.requests; known.turns += point.turns;
    known.peakContext = Math.max(known.peakContext, point.peakContext);
    known.subThreads += 1;
  }
  return [...roots.values()];
}

export function quantile(sorted: readonly number[], p: number): number {
  if (!sorted.length) return 0;
  const index = (sorted.length - 1) * p;
  const low = Math.floor(index);
  return sorted[low]! + (sorted[Math.ceil(index)]! - sorted[low]!) * (index - low);
}

export interface Stats { count: number; total: number; mean: number; median: number; p90: number; max: number; topTenShare: number }
export function stats(values: readonly number[]): Stats {
  const sorted = [...values].sort((a, b) => a - b);
  const total = sorted.reduce((sum, value) => sum + value, 0);
  const top = sorted.slice(sorted.length - Math.ceil(sorted.length / 10)).reduce((sum, value) => sum + value, 0);
  return { count: sorted.length, total, mean: sorted.length ? total / sorted.length : 0, median: quantile(sorted, 0.5),
    p90: quantile(sorted, 0.9), max: sorted[sorted.length - 1] ?? 0, topTenShare: total ? top / total : 0 };
}

/** Thread cost in decades, since costs span four orders of magnitude. */
export const costBins = [
  { label: 'Under 10¢', lo: 0, hi: 0.1 }, { label: '10¢-$1', lo: 0.1, hi: 1 }, { label: '$1-10', lo: 1, hi: 10 },
  { label: '$10-100', lo: 10, hi: 100 }, { label: '$100+', lo: 100, hi: Infinity },
] as const;
/** Thread tokens in decades, covering small single-turn threads up to multi-hundred-million-token runs. */
export const tokenBins = [
  { label: 'Under 100k', lo: 0, hi: 100_000 }, { label: '100k-1M', lo: 100_000, hi: 1_000_000 },
  { label: '1M-10M', lo: 1_000_000, hi: 10_000_000 }, { label: '10M-100M', lo: 10_000_000, hi: 100_000_000 },
  { label: '100M+', lo: 100_000_000, hi: Infinity },
] as const;
export function histogram(points: readonly InsightPoint[], unit: Unit = 'cost') {
  const bins = unit === 'tokens' ? tokenBins : costBins;
  return bins.map(bin => {
    const inside = points.filter(point => { const value = pointValue(point, unit); return value >= bin.lo && value < bin.hi; });
    return { ...bin, count: inside.length, value: inside.reduce((sum, point) => sum + pointValue(point, unit), 0) };
  });
}

export const lengthBands: Record<Metric, { label: string; lo: number; hi: number }[]> = {
  requests: [{ label: '1-10', lo: 1, hi: 10 }, { label: '11-50', lo: 11, hi: 50 }, { label: '51-200', lo: 51, hi: 200 },
    { label: '201-1,000', lo: 201, hi: 1000 }, { label: '1,000+', lo: 1001, hi: Infinity }],
  turns: [{ label: '1', lo: 1, hi: 1 }, { label: '2-5', lo: 2, hi: 5 }, { label: '6-20', lo: 6, hi: 20 },
    { label: '21-50', lo: 21, hi: 50 }, { label: '50+', lo: 51, hi: Infinity }],
  peakContext: [{ label: 'Under 50k', lo: 0, hi: 49_999 }, { label: '50k-150k', lo: 50_000, hi: 149_999 },
    { label: '150k-300k', lo: 150_000, hi: 299_999 }, { label: '300k-600k', lo: 300_000, hi: 599_999 },
    { label: '600k+', lo: 600_000, hi: Infinity }],
};

/** Median total and per-request average in each length band. Per-request figures show where long threads grow dearer. */
export function byLength(points: readonly InsightPoint[], metric: Metric, unit: Unit = 'cost') {
  return lengthBands[metric].map(band => {
    const inside = points.filter(point => point[metric] >= band.lo && point[metric] <= band.hi);
    const total = inside.reduce((sum, point) => sum + pointValue(point, unit), 0);
    const requests = inside.reduce((sum, point) => sum + point.requests, 0);
    return { ...band, count: inside.length, median: quantile(inside.map(point => pointValue(point, unit)).sort((a, b) => a - b), 0.5),
      perRequest: requests ? total / requests : 0 };
  });
}

export function byProvider(points: readonly InsightPoint[], unit: Unit = 'cost') {
  return providers.flatMap(provider => {
    const values = points.filter(point => point.provider === provider).map(point => pointValue(point, unit));
    return values.length ? [{ provider, ...stats(values) }] : [];
  });
}

/** Each request's cost, in order. Unpriced requests count as zero. */
export function requestCosts(rows: readonly UsageRow[], cards: RateCards): number[] {
  const price = pricer(cards);
  return rows.map(row => { const parts = price(row); return parts ? sumParts(parts) : 0; });
}

/** Each request's total tokens, in order. */
export function requestTokens(rows: readonly UsageRow[]): number[] {
  return rows.map(row => row.input + row.cacheRead + row.cacheWrite5m + row.cacheWrite1h + row.output);
}

/** How much larger the thread's last tenth of requests ran than its first tenth, on average. Null for short threads. */
export function growth(values: readonly number[]): number | null {
  if (values.length < 20) return null;
  const tenth = Math.max(1, Math.floor(values.length / 10));
  const mean = (items: readonly number[]) => items.reduce((sum, value) => sum + value, 0) / items.length;
  const first = mean(values.slice(0, tenth));
  return first > 0 ? mean(values.slice(-tenth)) / first : null;
}

/** Average consecutive requests into at most `limit` points, so a long thread draws a readable line. */
export function downsample(costs: readonly number[], tokenCounts: readonly number[], limit = 160): { index: number; usd: number; tokens: number }[] {
  if (costs.length <= limit) return costs.map((usd, index) => ({ index: index + 1, usd, tokens: tokenCounts[index] ?? 0 }));
  const size = costs.length / limit;
  const mean = (items: readonly number[]) => items.reduce((sum, value) => sum + value, 0) / items.length;
  return Array.from({ length: limit }, (_, bucket) => {
    const lo = Math.floor(bucket * size);
    const hi = Math.floor((bucket + 1) * size);
    return { index: Math.round((bucket + 0.5) * size), usd: mean(costs.slice(lo, hi)), tokens: mean(tokenCounts.slice(lo, hi)) };
  });
}
