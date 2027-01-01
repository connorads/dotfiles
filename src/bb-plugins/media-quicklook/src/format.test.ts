import { expect, test } from 'vitest';
import { describeFacts, formatTime } from './format.ts';

test('formatTime reads like a player clock', () => {
  expect([formatTime(18), formatTime(4.36, true), formatTime(59.97, true), formatTime(3729), formatTime(Number.NaN)]).toEqual(['0:18', '0:04.3', '0:59.9', '1:02:09', '0:00']);
});
test('describeFacts gives a size, a length, or the kind alone', () => {
  const image = { kind: 'image', id: 'a', rowId: 'r', name: 'a.png', origin: 'viewed', src: '/a.png' } as const;
  expect(describeFacts(image, { width: 1440, height: 900, duration: null })).toBe('1440×900');
  expect(describeFacts({ ...image, kind: 'video' }, { width: 640, height: 360, duration: 18.2 })).toBe('0:18');
  expect(describeFacts(image, null)).toBe('Image');
});
