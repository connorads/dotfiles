import { describe, expect, it } from 'vitest';
import { buildContextView, type ContextInput, type ContextView } from './view-model';
import type { CategoryInput } from './taxonomy';

const used = (label: string, tokens: number, extra: Partial<CategoryInput> = {}): CategoryInput => ({ id: label, label, kind: 'used', tokens, entries: [], ...extra });
const input = (categories: CategoryInput[] | null, extra: Partial<ContextInput> = {}): ContextInput => ({
  model: 'claude-demo', used: 1000, prompt: 1000, window: 10_000, estimated: false, boundary: null, autoCompactAt: null,
  attribution: categories && { source: 'snapshot', capturedAt: null, categories, measured: 1000, request: null }, missing: 'No attribution.', ...extra,
});
function measured(view: ContextView) { if (view.kind !== 'measured') throw new Error(view.kind); return view; }
const sum = (view: ReturnType<typeof measured>) => view.segments.reduce((total, segment) => total + segment.tokens, 0) + view.unattributed;

describe('buildContextView', () => {
  it('keeps an unexplained remainder apart so that everything sums to the measured total', () => {
    const view = measured(buildContextView(input([used('Messages', 600), used('System prompt', 100)])));
    expect(view).toMatchObject({ unattributed: 300, reconcile: { kind: 'under' }, barsShown: true });
    expect(view.segments.map(segment => segment.id)).toEqual(['chat', 'baseline']);
    expect(sum(view)).toBe(1000);
  });
  it.each([[1030, 'tolerance'], [1100, 'drift']])('scales an estimate of %i to the measured total (%s)', (estimate, kind) => {
    const view = measured(buildContextView(input([used('Messages', estimate - 100, { entries: [{ id: 'a', label: 'User messages', tokens: 500 }] }), used('Skills', 100)])));
    expect(view.reconcile?.kind).toBe(kind);
    expect(sum(view)).toBe(1000);
    expect(view.segments[0].items[0].tokens).toBeLessThan(500);
  });
  it('leaves a mismatch unscaled and draws nothing from it', () => {
    const view = measured(buildContextView(input([used('Messages', 1500)])));
    expect(view).toMatchObject({ reconcile: { kind: 'mismatch' }, barsShown: false, unattributed: 0 });
    expect(view.segments[0].tokens).toBe(1500);
  });
  it('treats missing attribution as missing, not as an unattributed prompt', () => {
    expect(measured(buildContextView(input(null)))).toMatchObject({ segments: [], unattributed: 0, reconcile: null, barsShown: false, note: 'No attribution.' });
  });
  it('compares the parts with their request, not with what the window holds after the response', () => {
    const categories = [used('Messages', 200_000)];
    const codex = (prompt: number) => measured(buildContextView(input(null, { model: 'gpt-6-demo', window: 475_000, used: 273_000, prompt,
      attribution: { source: 'codex-trace', capturedAt: null, categories, measured: prompt, request: null } })));
    expect(codex(271_000)).toMatchObject({ used: 273_000, whole: 271_000, unattributed: 71_000, marks: [{ kind: 'price', active: false }] });
    expect(codex(272_500).marks[0].active).toBe(true);
  });
  it('shows estimates against their own sum while their request is unmeasured', () => {
    const view = measured(buildContextView(input(null, { attribution: { source: 'codex-trace', capturedAt: null, categories: [used('Messages', 600), used('Skills', 200)], measured: null, request: null } })));
    expect(view).toMatchObject({ whole: 800, unattributed: 0, reconcile: null, barsShown: true, note: expect.stringContaining('estimates') });
  });
  it('has no numbers after a compaction or without usage', () => {
    expect(buildContextView(input([used('Messages', 600)], { boundary: 'compacted' }))).toEqual({ kind: 'unmeasured', boundary: 'compacted', window: 10_000 });
    expect(buildContextView(input(null, { used: null }))).toMatchObject({ kind: 'unavailable' });
  });
  it('keeps an unknown window unknown', () => {
    const view = measured(buildContextView(input([used('Messages', 1000)], { window: 0 })));
    expect(view).toMatchObject({ window: null, marks: [] });
  });
  it('passes the reported auto-compact trigger to the marks', () => {
    expect(measured(buildContextView(input(null, { window: 1_000_000, autoCompactAt: 967_000 }))).marks.map(mark => mark.kind)).toEqual(['compact']);
  });
});
