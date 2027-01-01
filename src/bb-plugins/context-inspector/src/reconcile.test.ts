import { describe, expect, it } from 'vitest';
import { computeReconcile, scaleToTotal } from './reconcile';

describe('computeReconcile', () => {
  it('has nothing to reconcile without a measured request', () => {
    expect(computeReconcile(5_000, 0)).toEqual({ kind: 'no_request' });
    expect(computeReconcile(5_000, Number.NaN)).toEqual({ kind: 'no_request' });
  });
  it('reports the residual when the estimate falls short', () => {
    expect(computeReconcile(80_000, 100_000)).toEqual({ kind: 'under', residual: 20_000, share: 0.2 });
  });
  it('treats an unattributed total as one whole residual', () => {
    expect(computeReconcile(0, 100_000)).toEqual({ kind: 'under', residual: 100_000, share: 1 });
  });
  it.each([
    [100_000, 'tolerance'], [105_000, 'tolerance'], [105_001, 'drift'], [115_000, 'drift'], [115_001, 'mismatch'], [300_000, 'mismatch'],
  ])('maps an estimate of %d against 100,000 to %s', (estimate, kind) => {
    expect(computeReconcile(estimate, 100_000).kind).toBe(kind);
  });
  it('gives a scale only to the states that scale', () => {
    expect(computeReconcile(110_000, 100_000)).toMatchObject({ kind: 'drift', scale: 100 / 110 });
    expect(computeReconcile(200_000, 100_000)).not.toHaveProperty('scale');
  });
});

describe('scaleToTotal', () => {
  it('sums exactly to the total however the parts round', () => {
    const scaled = scaleToTotal([33_333, 33_333, 33_335, 7], 97_001);
    expect(scaled.reduce((sum, value) => sum + value, 0)).toBe(97_001);
    expect(scaled.every(Number.isInteger)).toBe(true);
  });
  it('leaves an empty or zero list alone', () => {
    expect(scaleToTotal([], 10)).toEqual([]);
    expect(scaleToTotal([0, 0], 10)).toEqual([0, 0]);
  });
});
