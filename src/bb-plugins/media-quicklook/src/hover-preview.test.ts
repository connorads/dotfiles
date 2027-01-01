// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { hoverRestMs, posterTime, previewOnRest } from './hover-preview.ts';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function clip({ paused = true, at = 0 } = {}) {
  const video = document.createElement('video');
  const state = { paused, time: at };
  Object.defineProperties(video, {
    paused: { get: () => state.paused },
    duration: { get: () => 20 },
    currentTime: { get: () => state.time, set: (value: number) => { state.time = value; } },
  });
  video.play = vi.fn(() => { state.paused = false; return Promise.resolve(); });
  video.pause = vi.fn(() => { state.paused = true; });
  return video;
}

test('plays silently from the poster frame once the pointer rests', () => {
  const video = clip();
  const phases: string[] = [];
  const preview = previewOnRest(video, phase => phases.push(phase));
  vi.advanceTimersByTime(hoverRestMs - 1);
  expect(Reflect.get(video, 'play')).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(Reflect.get(video, 'play')).toHaveBeenCalled();
  expect([video.muted, video.currentTime]).toEqual([true, 2]);
  expect(phases).toEqual(['arming', 'playing']);
  preview.leave();
  expect([video.paused, video.muted, video.currentTime]).toEqual([true, false, 0]);
  expect(phases.at(-1)).toBe('idle');
});

test('movement restarts the rest', () => {
  const video = clip();
  const preview = previewOnRest(video);
  vi.advanceTimersByTime(200);
  preview.move();
  vi.advanceTimersByTime(200);
  expect(Reflect.get(video, 'play')).not.toHaveBeenCalled();
  vi.advanceTimersByTime(100);
  expect(Reflect.get(video, 'play')).toHaveBeenCalled();
});

test('leaves a clip the user is playing alone', () => {
  const video = clip({ paused: false, at: 7 });
  const preview = previewOnRest(video);
  vi.advanceTimersByTime(1000);
  preview.leave();
  expect([video.paused, video.currentTime, video.muted]).toEqual([false, 7, false]);
});

test('a kept preview carries on after the pointer leaves', () => {
  const video = clip();
  const preview = previewOnRest(video);
  vi.advanceTimersByTime(hoverRestMs);
  preview.keep();
  preview.leave();
  expect(video.paused).toBe(false);
});

test('posterTime is a tenth in, from the start of a short clip and at most 30 s', () => {
  expect([2, 18, 900, Number.NaN, Number.POSITIVE_INFINITY].map(posterTime)).toEqual([0, 1.8, 30, 0, 0]);
});
