// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { VideoControls } from './video-controls.tsx';

afterEach(cleanup);

test('updates the seek slider and clock when a paused video fires seeked', () => {
  const video = document.createElement('video');
  let time = 0;
  Object.defineProperties(video, {
    duration: { configurable: true, value: 40 },
    paused: { configurable: true, value: true },
    muted: { configurable: true, value: true },
    currentTime: { configurable: true, get: () => time, set: (value: number) => { time = value; } },
  });

  render(<VideoControls video={video} onToggle={vi.fn()} />);
  expect(screen.getByRole('slider', { name: 'Seek' }).getAttribute('aria-valuetext')).toBe('0:00 of 0:40');

  time = 12.5;
  act(() => { video.dispatchEvent(new Event('seeked')); });
  expect(screen.getByRole('slider', { name: 'Seek' }).getAttribute('aria-valuetext')).toBe('0:13 of 0:40');
  expect(screen.getByText('0:12.5 / 0:40.0')).toBeTruthy();
});
