import assert from 'node:assert/strict';
import { test } from 'node:test';
import { folder, niceTicks, tokens, tokensShort, usd, usdShort } from './format.ts';

test('axis ticks round up to clean steps and stay distinct when formatted', () => {
  assert.deepEqual(niceTicks(1830), [0, 500, 1000, 1500, 2000]);
  assert.deepEqual(niceTicks(9), [0, 2.5, 5, 7.5, 10]);
  assert.deepEqual(niceTicks(0), [0, 1]);
  assert.deepEqual(niceTicks(1.9).map(usdShort), ['$0', '$0.50', '$1', '$1.50', '$2']);
  assert.deepEqual(niceTicks(9).map(usdShort), ['$0', '$2.50', '$5', '$7.50', '$10']);
  for (const max of [0.009, 0.03, 0.9, 1.9, 9, 37, 95, 999, 1830, 12_400]) {
    const labels = niceTicks(max).map(usdShort);
    assert.equal(new Set(labels).size, labels.length, `duplicate labels for max=${max}: ${labels.join(', ')}`);
  }
  for (const max of [9, 900, 9_000, 90_000, 900_000, 9_000_000]) {
    const labels = niceTicks(max).map(tokensShort);
    assert.equal(new Set(labels).size, labels.length, `duplicate token labels for max=${max}: ${labels.join(', ')}`);
  }
});

test('dollar and token amounts stay readable at every size and unit boundary', () => {
  assert.deepEqual([usd(0.004), usd(4.2), usd(999.999), usd(12_706.97)], ['<$0.01', '$4.20', '$1,000', '$12,707']);
  assert.deepEqual([usdShort(950), usdShort(999.6), usdShort(1500), usdShort(12_400), usdShort(0.4)], ['$950', '$1k', '$1.5k', '$12k', '$0.40']);
  assert.deepEqual([tokens(0), tokens(42.6), tokens(999.6), tokens(1500), tokens(12_400), tokens(999_950), tokens(2_500_000), tokens(999_999_999), tokens(1_800_000_000)],
    ['0', '43', '1.0k', '1.5k', '12k', '1.0M', '2.5M', '1.0B', '1.8B']);
  assert.deepEqual([tokensShort(0), tokensShort(500), tokensShort(1000), tokensShort(999_950), tokensShort(2_500_000), tokensShort(25_000_000), tokensShort(999_999_999), tokensShort(2_000_000_000)],
    ['0', '500', '1k', '1M', '2.5M', '25M', '1B', '2B']);
  assert.equal(folder('/work/slay-the-agent/'), 'slay-the-agent');
});
