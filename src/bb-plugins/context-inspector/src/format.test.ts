import { expect, test } from 'vitest';
import { formatShare, formatTokens, plural } from './format';

test.each([[0, '0'], [842, '842'], [1000, '1k'], [4_240, '4.2k'], [142_800, '142.8k'], [999_960, '1M'], [1_048_576, '1M'], [1_250_000, '1.3M']])('%d tokens read %s', (value, text) => {
  expect(formatTokens(value)).toBe(text);
});
test.each([[0, '0%'], [0.0004, '<0.1%'], [0.004, '0.4%'], [0.131, '13%'], [1, '100%']])('a share of %d reads %s', (value, text) => {
  expect(formatShare(value)).toBe(text);
});
test('plurals agree with their count', () => {
  expect([plural(1, 'dir'), plural(2, 'dir'), plural(2, 'cache miss', 'cache misses')]).toEqual(['1 dir', '2 dirs', '2 cache misses']);
});
