import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applySlotExperiments, formatModel, initialState, observe, shortToken } from './experiment.ts';

test('baseline-only latches leave experiments empty', () => {
  let state = initialState();
  state = observe(state, { kind: 'latch', atis: '', at: null });
  state = observe(state, { kind: 'request', at: 1000, model: 'claude-sonnet-5-5', effort: 'xhigh' });
  assert.equal(state.active, null);
  assert.equal(state.totalLatches, 1);
  assert.equal(state.experimentLatches, 0);
  assert.deepEqual(state.experiments, []);
});

test('active experiment backfills timestamp and dedupes repeated assistant blocks', () => {
  const seen = new Set<string>();
  let state = initialState();
  state = observe(state, { kind: 'latch', atis: '604969e91dab83cd', at: null }, seen);
  state = observe(state, { kind: 'request', at: 10_000, model: 'claude-opus-5-5', effort: 'medium' }, seen);
  state = observe(state, { kind: 'latch', atis: '604969e91dab83cd', at: null }, seen);
  state = observe(state, { kind: 'assistant', id: 'msg_1', at: 14_000, model: 'claude-opus-5-5' }, seen);
  state = observe(state, { kind: 'assistant', id: 'msg_1', at: 14_100, model: 'claude-opus-5-5' }, seen);
  state = observe(state, { kind: 'assistant', id: 'msg_2', at: 20_000, model: 'claude-opus-5-5' }, seen);

  assert.equal(state.active, '604969e91dab83cd');
  assert.equal(state.totalLatches, 2);
  assert.equal(state.experimentLatches, 2);
  assert.equal(state.lastEffort, 'medium');
  assert.deepEqual(state.experiments, [{
    atis: '604969e91dab83cd',
    latches: 2,
    requests: 2,
    firstSeenAt: 10_000,
    lastSeenAt: 20_000,
    models: ['claude-opus-5-5'],
    experimentKey: null,
  }]);
});

test('returning to baseline keeps earlier experiment history and marks active null', () => {
  let state = initialState();
  state = observe(state, { kind: 'latch', atis: 'ac0d0280b7b3618b', at: 1000 });
  state = observe(state, { kind: 'latch', atis: '', at: 2000 });
  assert.equal(state.active, null);
  assert.equal(state.totalLatches, 2);
  assert.equal(state.experimentLatches, 1);
  assert.equal(state.experiments.length, 1);
  assert.equal(state.experiments[0]?.atis, 'ac0d0280b7b3618b');
});

test('tracks multiple distinct hashes and attaches experimentKey from slot metadata', () => {
  let state = initialState();
  state = observe(state, { kind: 'latch', atis: 'attic-parcel-meridian', at: 1000 });
  state = observe(state, { kind: 'latch', atis: '604969e91dab83cd', at: 2000 });
  state = applySlotExperiments(state, [
    { atis: 'attic-parcel-meridian', experimentKey: 'claude_code_attic_parcel_experiment', model: 'claude-opus-4-8' },
  ]);
  assert.equal(state.active, '604969e91dab83cd');
  assert.equal(state.experiments.length, 2);
  assert.equal(state.experiments[0]?.experimentKey, 'claude_code_attic_parcel_experiment');
  assert.equal(state.experiments[1]?.experimentKey, null);
});

test('shortToken and formatModel format compact labels', () => {
  assert.equal(shortToken('604969e91dab83cd'), '604969');
  assert.equal(shortToken('short-slug'), 'short-slug');
  assert.equal(shortToken('attic-parcel-meridian'), 'attic-parce…');
  assert.equal(formatModel('claude-sonnet-5-5'), 'sonnet-5-5');
  assert.equal(formatModel(null), 'Unknown');
});
