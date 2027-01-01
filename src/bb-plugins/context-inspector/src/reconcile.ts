/** How the estimated parts compare with the prompt size the provider reported. */
export type Reconcile =
  /** The provider has reported no request to compare with. */
  | { kind: 'no_request' }
  /** The parts explain less than the measured prompt. `residual` tokens have no known source. */
  | { kind: 'under'; residual: number; share: number }
  /** Up to 5% over: scaled without comment. */
  | { kind: 'tolerance'; over: number; scale: number }
  /** 5% to 15% over: scaled, with a note about tokenizer drift. */
  | { kind: 'drift'; over: number; scale: number }
  /** More than 15% over: the parts do not describe this prompt, so nothing is scaled. */
  | { kind: 'mismatch'; over: number };

const toleranceLimit = 0.05;
const driftLimit = 0.15;

export function computeReconcile(estimated: number, measured: number): Reconcile {
  if (!(measured > 0)) return { kind: 'no_request' };
  if (estimated < measured) return { kind: 'under', residual: measured - estimated, share: (measured - estimated) / measured };
  const over = (estimated - measured) / measured;
  if (over > driftLimit) return { kind: 'mismatch', over };
  return { kind: over > toleranceLimit ? 'drift' : 'tolerance', over, scale: measured / estimated };
}

/** Compares the parts with the measured total, and scales them to it when they run a little over. */
export function reconcileParts(parts: readonly number[], measured: number): { reconcile: Reconcile; tokens: readonly number[] } {
  const reconcile = computeReconcile(parts.reduce((sum, value) => sum + value, 0), measured);
  return { reconcile, tokens: reconcile.kind === 'tolerance' || reconcile.kind === 'drift' ? scaleToTotal(parts, measured) : parts };
}

/** Whole-number shares of `total` in proportion to `values`, by largest remainder, so they always sum to it. */
export function scaleToTotal(values: readonly number[], total: number): number[] {
  const sum = values.reduce((acc, value) => acc + value, 0);
  if (sum <= 0) return values.map(() => 0);
  const exact = values.map(value => value / sum * total);
  const result = exact.map(Math.floor);
  let left = Math.round(total) - result.reduce((acc, value) => acc + value, 0);
  const byRemainder = exact.map((value, index) => ({ index, remainder: value - Math.floor(value) })).sort((a, b) => b.remainder - a.remainder);
  for (const { index } of byRemainder) {
    if (left-- <= 0) break;
    result[index] += 1;
  }
  return result;
}
