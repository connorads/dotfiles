import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gap, tokens } from './format.ts';

test('token counts switch to millions once they pass 999.5k', () => {
  assert.deepEqual([999, 9_400, 168_250, 999_499, 999_500, 1_234_567, 37_530_865].map(tokens),
    ['999', '9.4k', '168k', '999k', '1.0M', '1.2M', '38M']);
});

test('token counts round up to the next unit without a stray decimal', () => {
  assert.deepEqual([9_949, 9_950, 9_999, 10_000].map(tokens), ['9.9k', '10k', '10k', '10k']);
});

test('gaps roll from 59.6s to 1m and switch to days from 24 hours', () => {
  const hour = 3_600_000;
  assert.deepEqual(
    [45_000, 59_499, 59_600, 7 * 60_000, 2 * hour + 5 * 60_000, 24 * hour, 27 * hour, 7 * 24 * hour + 5 * 60_000].map(gap),
    ['45s', '59s', '1m', '7m', '2h 5m', '1d', '1d 3h', '7d'],
  );
});
