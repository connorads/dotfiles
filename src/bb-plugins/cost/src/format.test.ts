import assert from 'node:assert/strict';
import { test } from 'node:test';
import { folder, niceTicks, tokens, tokensShort, usd, usdShort } from './format.ts';

test('axis ticks round up to clean steps', () => {
  assert.deepEqual(niceTicks(1830), [0, 500, 1000, 1500, 2000]);
  assert.deepEqual(niceTicks(9), [0, 2.5, 5, 7.5, 10]);
  assert.deepEqual(niceTicks(0), [0, 1]);
});

test('dollar and token amounts stay readable at every size', () => {
  assert.deepEqual([usd(0.004), usd(4.2), usd(12_706.97)], ['<$0.01', '$4.20', '$12,707']);
  assert.deepEqual([usdShort(950), usdShort(1500), usdShort(12_400), usdShort(0.4)], ['$950', '$1.5k', '$12k', '$0.40']);
  assert.deepEqual([tokens(0), tokens(42.6), tokens(1500), tokens(12_400), tokens(2_500_000), tokens(1_800_000_000)],
    ['0', '43', '1.5k', '12k', '2.5M', '1.8B']);
  assert.deepEqual([tokensShort(0), tokensShort(500), tokensShort(1000), tokensShort(2_500_000), tokensShort(25_000_000), tokensShort(2_000_000_000)],
    ['0', '500', '1k', '2.5M', '25M', '2B']);
  assert.equal(folder('/work/slay-the-agent/'), 'slay-the-agent');
});
