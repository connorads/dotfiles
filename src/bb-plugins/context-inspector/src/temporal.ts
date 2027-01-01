import type { Step } from './steps';
import type { BucketId } from './taxonomy';

/** `tokens` is everything the bin's requests added. `largest` is its biggest single request, which sets the bar's height. */
export interface AddedBin { tokens: number; largest: number; first: number; last: number; bucket: BucketId | null; buckets: ReadonlySet<BucketId>; boundary: Step['boundary'] }

export function addedBins(steps: readonly Step[], maxBins: number): AddedBin[] {
  const count = Math.min(maxBins, steps.length);
  return Array.from({ length: count }, (_, bin) => {
    // Multiply before dividing: a rounded quotient can put two neighbouring edges on one step and leave a bin empty.
    const slice = steps.slice(Math.floor(bin * steps.length / count), Math.floor((bin + 1) * steps.length / count));
    const byBucket = new Map<BucketId, number>();
    for (const step of slice) if (step.bucket) byBucket.set(step.bucket, (byBucket.get(step.bucket) ?? 0) + step.added);
    const [largest] = [...byBucket].sort((a, b) => b[1] - a[1]);
    return { tokens: slice.reduce((sum, step) => sum + step.added, 0), largest: Math.max(...slice.map(step => step.added)), first: slice[0].index, last: slice[slice.length - 1].index,
      bucket: largest?.[0] ?? null, buckets: new Set(byBucket.keys()), boundary: slice.find(step => step.boundary)?.boundary ?? null };
  });
}
export interface AddedScale {
  /** The tokens of a full-height bar: always one request, so it reads the same however the requests are grouped. */
  tokens: number;
  bin: number;
  /** The first request holds the whole setup prompt and exceeds the scale it would otherwise flatten. */
  clipped: boolean;
}
export function addedScale(bins: readonly AddedBin[]): AddedScale {
  const largest = (from: number) => bins.reduce((peak, { largest: tokens }, bin) => bin >= from && tokens > peak.tokens ? { tokens, bin } : peak, { tokens: 0, bin: from });
  const all = largest(0);
  const rest = largest(1);
  // Few bars need no second scale, and one that nothing follows has no other scale to use.
  if (bins.length >= 4 && bins[0].first === 1 && all.bin === 0 && rest.tokens > 0) return { ...rest, clipped: rest.tokens < all.tokens };
  return { tokens: Math.max(1, all.tokens), bin: all.bin, clipped: false };
}

export const chartSize = { width: 480, height: 44 };
const inset = { left: 2, right: 5, top: 6, bottom: 3 };
interface Point { x: number; y: number; step: Step }
export interface TotalChart<Kind extends string> {
  /** One line per unbroken run of requests. */
  lines: Point[][];
  breaks: { x: number; reason: NonNullable<Step['boundary']> }[];
  ceilings: { kind: Kind; tokens: number; y: number }[];
  baseline: number;
}
export function totalChart<Kind extends string>(steps: readonly Step[], marks: readonly { kind: Kind; tokens: number }[]): TotalChart<Kind> {
  const peak = Math.max(1, ...steps.map(step => step.prompt));
  // A ceiling joins the scale only when the curve still fills over half the height under it.
  const near = marks.filter(mark => mark.tokens <= peak * 1.8);
  const top = Math.max(peak * 1.16, ...near.map(mark => mark.tokens * 1.08));
  const plot = { width: chartSize.width - inset.left - inset.right, height: chartSize.height - inset.top - inset.bottom };
  const y = (tokens: number) => inset.top + plot.height * (1 - tokens / top);
  const x = (index: number) => inset.left + plot.width * (steps.length > 1 ? index / (steps.length - 1) : 0.5);
  const lines: Point[][] = [];
  const breaks: TotalChart<Kind>['breaks'] = [];
  for (const [index, step] of steps.entries()) {
    if (index > 0 && step.boundary) breaks.push({ x: (x(index - 1) + x(index)) / 2, reason: step.boundary });
    if (index === 0 || step.boundary) lines.push([]);
    lines[lines.length - 1].push({ x: x(index), y: y(step.prompt), step });
  }
  return { lines, breaks, ceilings: near.map(({ kind, tokens }) => ({ kind, tokens, y: y(tokens) })), baseline: inset.top + plot.height };
}

export interface CacheBar { index: number; share: number; state: 'cold' | 'hit' | 'miss' }
export interface CacheChart {
  /** The latest requests. `share` and `misses` cover these bars alone. */
  bars: CacheBar[];
  misses: number;
  share: number;
  latest: number;
  /** Every request in the kept history. */
  history: { requests: number; share: number };
}
const cacheBarLimit = 48;
function cacheShare(steps: readonly { prompt: number; read: number }[]): number {
  return steps.reduce((sum, step) => sum + step.read, 0) / steps.reduce((sum, step) => sum + step.prompt, 0);
}
/** Null when no request carries cache counters. That is missing telemetry, not a 0% hit rate. */
export function cacheBars(steps: readonly Step[]): CacheChart | null {
  const counted = steps.flatMap(({ index, prompt, cacheRead, boundary }) => cacheRead === null ? [] : [{ index, prompt, read: cacheRead, boundary }]);
  if (!counted.length) return null;
  const shown = counted.slice(-cacheBarLimit);
  const bars = shown.map(({ index, prompt, read, boundary }): CacheBar => {
    const share = Math.min(1, read / prompt);
    // The first request and one after a reset have no warm prefix to read.
    const fresh = index === 1 || boundary === 'compaction' || boundary === 'clear';
    return { index, share, state: share >= 0.5 ? 'hit' : fresh ? 'cold' : 'miss' };
  });
  return { bars, misses: bars.filter(bar => bar.state === 'miss').length, share: cacheShare(shown), latest: bars[bars.length - 1].share,
    history: { requests: counted.length, share: cacheShare(counted) } };
}
