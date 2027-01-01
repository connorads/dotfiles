import { expect, test } from 'vitest';
import { springProgress } from '@bb-plugins/chip/motion';
import { flightKeyframe, springEasing } from './flight.ts';

test('a tile that shows its whole picture only moves and scales', () => {
  const frame = flightKeyframe({ box: { x: 10, y: 20, width: 200, height: 100 }, fit: 'cover', radius: 8 }, { x: 100, y: 60, width: 800, height: 400 });
  expect(frame).toEqual({ transform: 'translate(-90px, -40px) scale(0.25)', clipPath: 'inset(0px 0px 0px 0px round 32px)' });
});
test('a cropped tile starts clipped to what it showed', () => {
  // A 2:1 picture in a square tile shows its middle half.
  const { transform, clipPath } = flightKeyframe({ box: { x: 0, y: 0, width: 100, height: 100 }, fit: 'cover', radius: 0 }, { x: 0, y: 0, width: 400, height: 200 });
  expect(transform).toBe('translate(-50px, 0px) scale(0.5)');
  expect(clipPath).toBe('inset(0px 100px 0px 100px round 0px)');
});
test('a letterboxed tile starts from the picture, not its bars', () => {
  const { transform, clipPath } = flightKeyframe({ box: { x: 0, y: 0, width: 100, height: 100 }, fit: 'contain', radius: 0 }, { x: 0, y: 0, width: 400, height: 200 });
  expect(transform).toBe('translate(0px, 25px) scale(0.25)');
  expect(clipPath).toBe('inset(0px 0px 0px 0px round 0px)');
});
test('springEasing starts at 0 and lands on exactly 1', () => {
  const stops = springEasing(springProgress).slice('linear('.length, -1).split(', ').map(Number);
  expect([stops[0], stops.at(-1)]).toEqual([0, 1]);
  expect(stops.every((stop, i) => i === 0 || stop >= (stops[i - 1] ?? 0))).toBe(true);
});
