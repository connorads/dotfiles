import { describe, it, expect } from 'vitest';
import { describeObservation, reconcileMessage } from './observation';
import { fixtures, fixtureTarget } from './fixtures';

describe('recorded observation', () => {
  it('keeps counts without manufacturing detail or identity', () => {
    const result = describeObservation(fixtureTarget, fixtures['Count only']);
    expect(result.usage?.usedTokens).toBe(12000);
    expect(result.snapshot).toBeUndefined();
    expect(result.message).toContain('Attribution unavailable');
  });
  it('labels same-response categories without verified provider identity', () => {
    const result = describeObservation(fixtureTarget, fixtures.Categories);
    expect(result.snapshot?.categories[0].tokens).toBe(1000);
    expect(result.message).toContain('unverified');
    expect(result.snapshot?.categories[0].entries).toEqual([]);
  });
  it('withholds known session conflicts even with identical totals', () => {
    const state = structuredClone(fixtures.Categories);
    if (state.kind !== 'recorded') throw new Error('Expected recorded fixture');
    state.observation.target.providerSessionId = 'session-selected';
    const result = describeObservation(state.observation.target, state);
    expect(result.usage?.usedTokens).toBe(12000);
    expect(result.snapshot).toBeUndefined();
    expect(result.message).toContain('session conflict');
  });
  it('keeps categories whose total differs and says how they reconcile', () => {
    const describe = (used: number, category: number) => {
      const state = structuredClone(fixtures.Categories);
      if (state.kind !== 'recorded' || !state.observation.context.usage?.snapshot) throw new Error('Expected recorded fixture');
      state.observation.context.usage.usedTokens = used;
      state.observation.context.usage.snapshot.categories[0].tokens = category;
      return describeObservation(fixtureTarget, state);
    };
    expect(describe(15000, 1000)).toMatchObject({ snapshot: {}, reconcile: { kind: 'under', residual: 14000 } });
    expect(describe(10000, 10300)).toMatchObject({ snapshot: {}, reconcile: { kind: 'tolerance' } });
    expect(describe(10000, 11000)).toMatchObject({ snapshot: {}, reconcile: { kind: 'drift' } });
    expect(describe(10000, 12000)).toMatchObject({ snapshot: {}, reconcile: { kind: 'mismatch' } });
  });
  it('explains every state that changes what is shown', () => {
    expect(reconcileMessage({ kind: 'tolerance', over: 0.03, scale: 0.97 })).toBeNull();
    expect(reconcileMessage({ kind: 'under', residual: 4200, share: 0.42 })).toBe('4.2k tokens (42%) have no known source.');
    expect(reconcileMessage({ kind: 'drift', over: 0.1, scale: 0.9 })).toContain('tokenizer drift');
    expect(reconcileMessage({ kind: 'mismatch', over: 0.2 })).toContain('unscaled');
  });
  it('has no count between a compaction and the next request', () => {
    const state = structuredClone(fixtures.Categories);
    if (state.kind !== 'recorded') throw new Error('Expected recorded fixture');
    state.observation.boundary = 'compacted';
    const result = describeObservation(fixtureTarget, state);
    expect(result).toMatchObject({ kind: 'unmeasured', boundary: 'compacted', window: 100000 });
    expect(result.usage).toBeUndefined();
  });
  it('does not show a late response from another target', () => {
    const result = describeObservation(fixtureTarget, fixtures['Late other target']);
    expect(result.kind).toBe('loading');
    expect(result.usage).toBeUndefined();
  });
  it('shows unavailable usage explicitly', () => {
    expect(describeObservation(fixtureTarget, fixtures.Unavailable).kind).toBe('unavailable');
  });
});
