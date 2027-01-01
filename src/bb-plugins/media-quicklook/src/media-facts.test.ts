// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { useMediaFacts } from './media-facts.ts';
import type { MediaItem } from './media-index.ts';

/** Each image the page asked for. The test decides what becomes of it. */
let asked: FakeImage[] = [];
class FakeImage {
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  naturalWidth = 640;
  naturalHeight = 400;
  src = '';
  constructor() { asked.push(this); }
}
beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal('Image', FakeImage); asked = []; });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const image = (src: string): MediaItem => ({ kind: 'image', id: src, rowId: 't1:1', name: src, origin: 'viewed', src });
const show = (...sources: string[]) => renderHook(() => useMediaFacts(sources.map(image))).result;
const size = { width: 640, height: 400, duration: null };

test('views of one file share one read, and a later view has it at once', () => {
  const [first, second] = [show('/shared.png'), show('/shared.png')];
  expect(asked).toHaveLength(1);
  expect(first.current).toBeNull();
  act(() => asked[0]?.onload?.());
  expect([first.current?.get('/shared.png'), second.current?.get('/shared.png')]).toEqual([size, size]);
  expect(show('/shared.png').current?.get('/shared.png')).toEqual(size);
  expect(asked).toHaveLength(1);
});

test('a failed file is told to the views that wait, and read again by the next', () => {
  const first = show('/flaky.png');
  act(() => asked[0]?.onerror?.());
  expect(first.current?.get('/flaky.png')).toBeNull();
  const second = show('/flaky.png');
  expect(asked).toHaveLength(2);
  act(() => asked[1]?.onload?.());
  expect(second.current?.get('/flaky.png')).toEqual(size);
  expect(first.current?.get('/flaky.png')).toBeNull();
});

test('a file settles once: what arrives after the time limit changes nothing', () => {
  const view = show('/slow.png');
  const late = asked[0]?.onload;
  act(() => { vi.advanceTimersByTime(10_000); });
  expect(view.current?.get('/slow.png')).toBeNull();
  expect([asked[0]?.onload, asked[0]?.onerror, asked[0]?.src]).toEqual([null, null, '']);
  expect(late).not.toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

test('the last view to leave stops the read', () => {
  const views = [0, 1].map(() => renderHook(() => useMediaFacts([image('/left.png')])));
  views[0]?.unmount();
  expect(asked[0]?.src).toBe('/left.png');
  views[1]?.unmount();
  expect([asked[0]?.src, asked[0]?.onload, vi.getTimerCount()]).toEqual(['', null, 0]);
  show('/left.png');
  expect(asked).toHaveLength(2);
});
