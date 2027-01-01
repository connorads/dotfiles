// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { MediaBento } from './media-bento.tsx';
import type { MediaItem, MediaTurn } from './media-index.ts';

const sizes: Record<string, [number, number]> = { '/one.png': [1440, 900], '/two.png': [1440, 900], '/tall.png': [390, 844], '/three.png': [1280, 720] };
const image = (id: string, src: string): MediaItem => ({ kind: 'image', id, rowId: `t1:${id}`, name: src.slice(1), origin: 'viewed', src });
const turnOf = (items: MediaItem[]): MediaTurn => ({ key: 't1:1', number: 1, startedAt: 0, messageSeq: 1, replyId: 't1:9', items });

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 734 });
  vi.stubGlobal('Image', class {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    naturalWidth = 0;
    naturalHeight = 0;
    set src(value: string) {
      const size = sizes[value];
      queueMicrotask(() => {
        if (!size) { this.onerror?.(); return; }
        [this.naturalWidth, this.naturalHeight] = size;
        this.onload?.();
      });
    }
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function show(items: MediaItem[]) {
  const onOpen = vi.fn();
  render(<MediaBento turn={turnOf(items)} onOpen={onOpen} />);
  await act(async () => { await Promise.resolve(); });
  return { onOpen };
}
const tiles = () => screen.queryAllByRole('button', { name: /^Open / });

test('shows each asset once and tells how many repeats it hid', async () => {
  await show([image('a', '/one.png'), image('b', '/tall.png'), image('c', '/one.png'), image('d', '/one.png')]);
  expect(tiles()).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: 'Show 2 duplicates' }));
  expect(tiles()).toHaveLength(4);
  fireEvent.click(screen.getByRole('button', { name: 'Hide 2 duplicates' }));
  expect(tiles()).toHaveLength(2);
});

test('opens the tile among the media of its whole turn', async () => {
  const { onOpen } = await show([image('a', '/one.png'), image('b', '/two.png')]);
  const second = tiles()[1];
  if (!second) throw new Error('no tile');
  fireEvent.click(second);
  expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ index: 1, from: second }));
});

/** jsdom has no pointer events. */
class FakePointerEvent extends MouseEvent {
  readonly pointerId: number;
  readonly pointerType: string;
  constructor(type: string, { pointerId = 0, pointerType = 'mouse', ...init }: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = pointerId;
    this.pointerType = pointerType;
  }
}

test('a mouse lights a tile up, and a tap does not', async () => {
  vi.stubGlobal('PointerEvent', FakePointerEvent);
  await show([image('a', '/one.png')]);
  const [tile] = tiles();
  if (!tile) throw new Error('no tile');
  fireEvent.pointerEnter(tile, { pointerType: 'touch' });
  expect(tile.dataset.linked).toBeUndefined();
  fireEvent.pointerEnter(tile, { pointerType: 'mouse' });
  expect(tile.dataset.linked).toBe('true');
  fireEvent.pointerLeave(tile, { pointerType: 'mouse' });
  expect(tile.dataset.linked).toBeUndefined();
});

test('leaves out a file that does not load, and shows nothing when none does', async () => {
  await show([image('a', '/one.png'), image('b', '/gone.png')]);
  expect(tiles()).toHaveLength(1);
  cleanup();
  await show([image('b', '/gone.png')]);
  expect(document.body.textContent).toBe('');
});

test('renders a scaled scriptless preview frame for own HTML pages and keeps external links as a badge', async () => {
  const ownUrl = '/api/v1/threads/thr_demo/thread-storage/files/reports/budget.html';
  const fetchPage = vi.fn(() => Promise.resolve(new Response('<h1>Budget</h1>', { headers: { 'content-type': 'text/html; charset=utf-8' } })));
  vi.stubGlobal('fetch', fetchPage);
  const ownPage: MediaItem = { kind: 'html', id: 'p1', rowId: 't1:p1', name: 'budget.html', origin: 'linked', page: { kind: 'url', url: ownUrl } };
  const otherPage: MediaItem = { kind: 'html', id: 'p2', rowId: 't1:p2', name: 'ext.html', origin: 'linked', page: { kind: 'url', url: 'https://example.com/ext.html' } };

  await show([ownPage, otherPage]);
  await act(async () => { await Promise.resolve(); });

  const [first, second] = tiles();
  const frame = first?.querySelector('iframe');
  expect(fetchPage).toHaveBeenCalledTimes(1);
  expect(frame?.getAttribute('sandbox')).toBe('');
  expect(frame?.hasAttribute('inert')).toBe(true);
  expect(frame?.srcdoc).toContain('<h1>Budget</h1>');
  expect(second?.querySelector('iframe')).toBeNull();
  expect(second?.textContent).toContain('HTML');
});
