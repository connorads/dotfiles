import { expect, it } from 'vitest';
import { longContextTier, thresholdMarks } from './thresholds';

it.each([
  ['gpt-6.3-astra', 272_000, 2], ['gpt-5.5', 272_000, 2], ['gemini-3.1-pro-preview', 200_000, 2], ['xai/grok-4.7', 200_000, 2], ['claude-haiku-5-5', 100_000, 5],
])('%s charges more past its tier', (model, tokens, multiplier) => {
  expect(longContextTier(model)).toEqual({ tokens, multiplier });
});
it.each(['claude-opus-5-6', 'gpt-5.4-mini', null, 'gemini-4-demo', 'demo-model'])('claims no tier for %s', model => {
  expect(longContextTier(model)).toBeNull();
});

const input = { model: 'gpt-6.3-astra', window: 1_000_000, autoCompactAt: null, prompt: 100_000 };
it('orders the ticks and says whether each is upcoming or active', () => {
  expect(thresholdMarks({ ...input, autoCompactAt: 900_000 })).toMatchObject([
    { kind: 'price', ratio: 0.272, active: false, label: '272k 2× price · upcoming' }, { kind: 'compact', ratio: 0.9, active: false, label: '900k auto-compact' },
  ]);
  expect(thresholdMarks({ ...input, prompt: 300_000 })[0]).toMatchObject({ active: true, label: '272k 2× price · active' });
  expect(thresholdMarks({ ...input, prompt: 272_000 })[0]).toMatchObject({ active: false });
});
it('omits a tick the window can never reach and an auto-compact point nobody reported', () => {
  expect(thresholdMarks({ ...input, window: 258_400 })).toEqual([]);
});
it('has no tick where the price stays flat', () => {
  expect(thresholdMarks({ ...input, model: 'claude-opus-5-6', prompt: 400_000 })).toEqual([]);
});
it('claims no price state for a request nobody measured', () => {
  expect(thresholdMarks({ ...input, prompt: null })[0]).toMatchObject({ active: false, label: '272k 2× price' });
});
