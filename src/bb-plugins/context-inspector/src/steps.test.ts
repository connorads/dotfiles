import { describe, expect, it } from 'vitest';
import { bbObservations, foldSteps, initialSteps, type StepObservation } from './steps';

const request = (prompt: number, extra: Partial<Extract<StepObservation, { kind: 'request' }>> = {}): StepObservation => ({ kind: 'request', at: 0, prompt, cacheRead: null, model: null, ...extra });
const fold = (observations: StepObservation[]) => foldSteps(initialSteps(), observations).steps;

describe('foldSteps', () => {
  it('records what each request added to the prompt', () => {
    expect(fold([request(100), request(160), request(150)]).map(step => [step.index, step.prompt, step.added])).toEqual([[1, 100, 100], [2, 160, 60], [3, 150, 0]]);
  });
  it('starts over after a compaction without counting the summary as growth', () => {
    expect(fold([request(900), { kind: 'boundary', reason: 'compaction' }, request(200), request(230)]))
      .toMatchObject([{ boundary: null }, { boundary: 'compaction', added: 0 }, { boundary: null, added: 30 }]);
  });
  it('marks a model switch, but not a first or unknown model', () => {
    expect(fold([request(10), request(20, { model: 'a' }), request(30, { model: 'a' }), request(40, { model: 'b' }), request(50)]).map(step => step.boundary))
      .toEqual([null, null, null, 'model', null]);
  });
  it('names the largest material before a request and forgets it afterwards', () => {
    expect(fold([
      { kind: 'material', bucket: 'chat', chars: 9 }, request(50),
      { kind: 'material', bucket: 'files', chars: 10 }, { kind: 'material', bucket: 'shell', chars: 30 }, { kind: 'material', bucket: 'files', chars: 25 }, request(100), request(120),
    ]).map(step => step.bucket)).toEqual([null, 'files', null]);
  });
  it('ignores empty requests and bounds the history while the numbering goes on', () => {
    const steps = fold([request(0), ...Array.from({ length: 300 }, (_, index) => request(index + 1))]);
    expect(steps).toHaveLength(240);
    expect(steps.at(-1)?.index).toBe(300);
  });
  it('skips a repeated window reading, but not a request that read cache', () => {
    expect(fold([request(100), request(100), request(120)])).toHaveLength(2);
    expect(fold([request(100, { cacheRead: 0 }), request(100, { cacheRead: 100 })])).toHaveLength(2);
  });
  it('folds the same in one batch or many', () => {
    const all = [request(100), { kind: 'material', bucket: 'chat', chars: 4 } as const, request(150), { kind: 'boundary', reason: 'clear' } as const, request(20)];
    const split = all.reduce((state, observation) => foldSteps(state, [observation]), initialSteps());
    expect(split).toEqual(foldSteps(initialSteps(), all));
  });
});

describe('bbObservations', () => {
  const last = { inputTokens: 100, cachedInputTokens: 60, cacheReadInputTokens: 50, cacheWriteInputTokens: 10 };
  const usage = { type: 'thread/tokenUsage/updated', createdAt: 5, data: { tokenUsage: { last } } } as const;
  const window = { type: 'thread/contextWindowUsage/updated', createdAt: 6, data: { contextWindowUsage: { usedTokens: 300 } } } as const;
  it('reads Codex per-request usage, whose input already includes the cached part', () => {
    expect(bbObservations('codex', [usage, window])).toEqual([{ kind: 'request', at: 5, prompt: 100, cacheRead: 50, model: null }]);
  });
  it('adds the cached part for Pi, which reports it beside the input', () => {
    expect(bbObservations('pi', [usage])).toMatchObject([{ prompt: 160, cacheRead: 50 }]);
  });
  it('uses the window reading for providers without cache counters', () => {
    expect(bbObservations('acp-demo', [usage, window])).toEqual([{ kind: 'request', at: 6, prompt: 300, cacheRead: null, model: null }]);
  });
  it('turns compaction and clears into boundaries', () => {
    expect(bbObservations('codex', [{ type: 'thread/compacted', createdAt: 1, data: {} }, { type: 'thread/context/cleared', createdAt: 2, data: {} }]))
      .toEqual([{ kind: 'boundary', reason: 'compaction' }, { kind: 'boundary', reason: 'clear' }]);
  });
});
