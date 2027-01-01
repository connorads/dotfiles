import assert from 'node:assert/strict';
import { test } from 'node:test';
import { effectiveView, measureWidth, resizeSettleMs, settleWidth, unmeasured, type SplitWidth } from './split-width.ts';

const at = (width: number): SplitWidth => measureWidth(unmeasured, width, 0);

test('the first measurement counts at once, so a narrow panel never flashes split', () => {
  assert.equal(at(679.9).band, 'compact');
  assert.equal(at(680).band, 'wide');
  assert.equal(unmeasured.band, 'wide');
});

test('a drag across the threshold changes nothing until the width settles', () => {
  let state = measureWidth(at(900), 600, 100);
  assert.equal(state.band, 'wide');
  assert.equal(state.dueAt, 100 + resizeSettleMs);
  state = measureWidth(state, 500, 200);
  assert.equal(state.dueAt, 200 + resizeSettleMs, 'each move restarts the wait');
  assert.equal(settleWidth(state, 200 + resizeSettleMs - 1).band, 'wide');
  assert.deepEqual(settleWidth(state, 200 + resizeSettleMs), { band: 'compact', next: 'compact', dueAt: null });
});

test('a drag that comes back leaves no change waiting', () => {
  const state = measureWidth(measureWidth(at(900), 600, 100), 800, 150);
  assert.equal(state.dueAt, null);
  assert.equal(settleWidth(state, 10_000).band, 'wide');
});

test('leaving compact needs two more pixels than entering it', () => {
  const compact = at(600);
  assert.equal(measureWidth(compact, 681.9, 10).dueAt, null);
  assert.equal(settleWidth(measureWidth(compact, 682, 10), 10 + resizeSettleMs).band, 'wide');
  assert.equal(measureWidth(at(700), 680, 10).dueAt, null);
});

test('a hidden panel measures zero, which keeps the band it had', () => {
  for (const width of [0, -1, Number.NaN]) {
    const wide = at(900);
    assert.equal(measureWidth(wide, width, 10), wide, String(width));
    assert.equal(measureWidth(unmeasured, width, 10), unmeasured);
  }
});

test('compact draws unified and leaves the saved choice alone', () => {
  assert.equal(effectiveView('split', 'compact'), 'unified');
  assert.equal(effectiveView('split', 'wide'), 'split');
  assert.equal(effectiveView('unified', 'wide'), 'unified');
});
