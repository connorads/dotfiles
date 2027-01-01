/**
 * How far a header has given way so its content fits. Labels hide in a fixed order, one step per layout.
 * `saved` holds the pixels each hidden step freed. A step comes back only when that much room is there again,
 * so showing a label never causes the overflow that hides it.
 */
export type HeaderFit =
  | { readonly phase: 'settled'; readonly saved: readonly number[] }
  /** One more step than `saved` is hidden. The next layout tells what it freed from the `before` width. */
  | { readonly phase: 'measuring'; readonly saved: readonly number[]; readonly before: number };

/** What one layout measured. */
export type HeaderMeasure = {
  /** The width the content may use. It must not depend on what is shed. */
  available: number;
  /** The width the content needs as drawn now, with `shedCount(fit)` steps hidden. */
  needed: number;
  /** How many steps the header can shed. */
  steps: number;
};

export const fullHeader: HeaderFit = { phase: 'settled', saved: [] };

/** How many steps to hide, from the first. */
export function shedCount(fit: HeaderFit): number {
  return fit.saved.length + (fit.phase === 'measuring' ? 1 : 0);
}

/** Room beyond the exact fit before a step comes back, so sub-pixel rounding cannot flip it. */
const slack = 1;

/** The fit after one layout. Returns the same object when nothing changes, so a state setter can bail out. */
export function computeHeaderShedding(fit: HeaderFit, { available, needed, steps }: HeaderMeasure): HeaderFit {
  // A hidden pane measures nothing. Its fit still holds when it shows again.
  if (!(available > 0) || !Number.isFinite(needed)) return fit;

  const measured = fit.phase === 'measuring' ? [...fit.saved, Math.max(0, fit.before - needed)] : fit.saved;
  const saved = measured.length > steps ? measured.slice(0, steps) : measured;

  if (needed > available) {
    if (saved.length < steps) return { phase: 'measuring', saved, before: needed };
    return saved === fit.saved ? fit : { phase: 'settled', saved };
  }

  let kept = saved.length;
  let room = available - needed - slack;
  for (let freed = saved.at(-1); freed !== undefined && freed <= room; freed = saved[kept - 1]) {
    room -= freed;
    kept--;
  }
  if (kept === saved.length && saved === fit.saved) return fit;
  return kept === 0 ? fullHeader : { phase: 'settled', saved: saved.slice(0, kept) };
}
