import { describe, expect, test } from 'vitest';
import { computeHeaderShedding, fullHeader, shedCount, type HeaderFit } from './header.ts';

/** A header whose labels disappear in order. `needed` is what it would measure with `shed` of them hidden. */
function header(base: number, labels: number[]) {
  const needed = (shed: number) => base + labels.slice(shed).reduce((sum, width) => sum + width, 0);
  /**
   * Lays out until the fit stops changing, as a layout effect does. Fails when it never settles.
   * The bound lets every step come back, hide again and be measured once.
   */
  const settle = (fit: HeaderFit, available: number) => {
    for (let layout = 0; layout <= labels.length * 2 + 2; layout++) {
      const next = computeHeaderShedding(fit, { available, needed: needed(shedCount(fit)), steps: labels.length });
      if (next === fit) return fit;
      fit = next;
    }
    throw new Error(`did not settle at ${available}px`);
  };
  return { needed, settle };
}

test('a header that fits sheds nothing and keeps its state', () => {
  expect(computeHeaderShedding(fullHeader, { available: 300, needed: 300, steps: 2 })).toBe(fullHeader);
});

test('sheds one step per layout and records what each step freed', () => {
  const first = computeHeaderShedding(fullHeader, { available: 200, needed: 300, steps: 3 });
  expect(shedCount(first)).toBe(1);
  const second = computeHeaderShedding(first, { available: 200, needed: 240, steps: 3 });
  expect(shedCount(second)).toBe(2);
  const settled = computeHeaderShedding(second, { available: 200, needed: 190, steps: 3 });
  expect(settled).toEqual({ phase: 'settled', saved: [60, 50] });
  expect(computeHeaderShedding(settled, { available: 200, needed: 190, steps: 3 })).toBe(settled);
});

test('takes a step back only once the width it freed is there again', () => {
  const shed: HeaderFit = { phase: 'settled', saved: [60] };
  expect(computeHeaderShedding(shed, { available: 299, needed: 240, steps: 1 })).toBe(shed);
  expect(computeHeaderShedding(shed, { available: 301, needed: 240, steps: 1 })).toEqual(fullHeader);
});

test('a wide jump restores every step that fits in one layout', () => {
  const shed: HeaderFit = { phase: 'settled', saved: [60, 50, 40] };
  expect(computeHeaderShedding(shed, { available: 1000, needed: 150, steps: 3 })).toEqual(fullHeader);
  expect(computeHeaderShedding(shed, { available: 245, needed: 150, steps: 3 })).toEqual({ phase: 'settled', saved: [60] });
});

test('stops at the last step when the header still overflows', () => {
  const { settle } = header(200, [30, 30]);
  const fit = settle(fullHeader, 100);
  expect(shedCount(fit)).toBe(2);
});

describe('every pane width settles', () => {
  // The zero is a chip with no label: its step frees nothing.
  const { needed, settle } = header(120, [70, 0, 45, 33.4]);
  const widths = Array.from({ length: 260 }, (_, i) => 60 + i);

  test('while the pane narrows and widens again, and the result fits where it can', () => {
    let fit = fullHeader;
    for (const width of [...widths].reverse().concat(widths)) {
      fit = settle(fit, width);
      if (width >= needed(4)) expect(needed(shedCount(fit))).toBeLessThanOrEqual(width);
    }
    expect(fit).toEqual(fullHeader);
  });
});

test('a label that grew while hidden sheds again and then stays shed', () => {
  const before = header(100, [40]).settle(fullHeader, 120);
  const grown = header(100, [80]);
  const fit = grown.settle(before, 150);
  expect(shedCount(fit)).toBe(1);
  expect(grown.settle(fit, 150)).toBe(fit);
  expect(shedCount(grown.settle(fit, 182))).toBe(0);
});

test('a header with fewer chips forgets the steps it no longer has', () => {
  const shed: HeaderFit = { phase: 'settled', saved: [60, 50] };
  expect(shedCount(computeHeaderShedding(shed, { available: 100, needed: 100, steps: 1 }))).toBe(1);
  expect(computeHeaderShedding({ phase: 'measuring', saved: [60], before: 200 }, { available: 100, needed: 100, steps: 0 })).toEqual(fullHeader);
});

test('an unlaid-out header, such as one in a hidden pane, changes nothing', () => {
  const shed: HeaderFit = { phase: 'measuring', saved: [60], before: 200 };
  expect(computeHeaderShedding(shed, { available: 0, needed: 0, steps: 2 })).toBe(shed);
  expect(computeHeaderShedding(shed, { available: Number.NaN, needed: 100, steps: 2 })).toBe(shed);
});
