// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { OpenRequest } from './decorator.ts';
import { Lightbox } from './lightbox.tsx';
import type { MediaItem } from './media-index.ts';

const base = { rowId: 't1:4', origin: 'viewed' } as const;
const image: MediaItem = { ...base, kind: 'image', id: 'a', name: 'dark.png', src: '/files/dark.png' };
const clip: MediaItem = { ...base, kind: 'video', id: 'b', name: 'walk.webm', src: '/files/walk.webm' };
const diagram: MediaItem = { ...base, kind: 'diagram', id: 'c', name: 'flowchart', source: 'flowchart LR\nA-->B', ordinal: 0, total: 1 };
const page: MediaItem = { ...base, kind: 'html', id: 'd', name: 'budget.html', page: { kind: 'url', url: '/files/budget.html' } };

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

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
  HTMLMediaElement.prototype.play = vi.fn(() => Promise.resolve());
  HTMLMediaElement.prototype.pause = vi.fn();
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 1024 });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 624 });
});
afterEach(() => { cleanup(); document.body.replaceChildren(); });

function open(items: readonly MediaItem[], index = 0, extra: Partial<Parameters<typeof Lightbox>[0]> = {}, from: Element | null = null) {
  const onClosed = vi.fn();
  const request: OpenRequest = { items, index, from, via: 'pointer' };
  const Overlay = () => {
    const [isOpen, setOpen] = useState(true);
    return isOpen ? <Lightbox request={request} labelOf={() => 'Turn 2'} onClosed={() => { onClosed(); setOpen(false); }} {...extra} /> : null;
  };
  render(<Overlay />);
  return { onClosed, dialog: screen.getByRole('dialog') };
}
function load(name: string, width: number, height: number) {
  const picture = screen.getByRole('img', { name });
  Object.defineProperties(picture, { naturalWidth: { value: width }, naturalHeight: { value: height } });
  fireEvent.load(picture);
}
const press = (target: Element, key: string, init: KeyboardEventInit = {}) => fireEvent.keyDown(target, { key, ...init });

test('names the media, its turn, its size and its place', () => {
  const { dialog } = open([image, clip]);
  load('dark.png', 2000, 1200);
  expect(dialog.getAttribute('aria-modal')).toBe('true');
  expect(dialog.getAttribute('aria-label')).toBe('dark.png');
  expect(screen.getByText('Turn 2 · 1 of 2 · 2000×1200')).toBeTruthy();
});

test('Escape first undoes the zoom, then closes', async () => {
  const { dialog, onClosed } = open([image]);
  load('dark.png', 2000, 1200);
  press(dialog, '+');
  expect(dialog.dataset.zoomed).toBe('true');
  press(dialog, 'Escape');
  expect(dialog.dataset.zoomed).toBeUndefined();
  expect(onClosed).not.toHaveBeenCalled();
  press(dialog, 'Escape');
  await act(() => Promise.resolve());
  expect(onClosed).toHaveBeenCalledTimes(1);
});

test('one dock shows the video controls, and the zoom controls only once zoomed', () => {
  const { dialog } = open([clip]);
  expect(screen.getAllByRole('group')).toHaveLength(1);
  expect(screen.getByRole('slider', { name: 'Seek' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Zoom in' })).toBeNull();
  const video = dialog.querySelector('video');
  if (!video) throw new Error('no video');
  Object.defineProperties(video, { videoWidth: { value: 1280 }, videoHeight: { value: 720 } });
  fireEvent.loadedMetadata(video);
  press(dialog, '+');
  expect(screen.getByRole('button', { name: 'Zoom in' })).toBeTruthy();
});

test('shows both ends of the clock alike, and the length once', () => {
  const { dialog } = open([clip]);
  const video = dialog.querySelector('video');
  if (!video) throw new Error('no video');
  Object.defineProperties(video, { currentTime: { value: 3.42 }, duration: { value: 18.2 } });
  fireEvent.timeUpdate(video);
  expect(screen.getByRole('group').textContent).toBe('0:03.4 / 0:18.2');
  expect(screen.getByText('Turn 2')).toBeTruthy();
});

test('the close button names the key that does the same', () => {
  const { dialog } = open([image]);
  load('dark.png', 2000, 1200);
  expect(screen.getByRole('button', { name: 'Close' }).title).toBe('Close (Esc)');
  press(dialog, '+');
  expect(screen.getByRole('button', { name: 'Close' }).title).toBe('Close');
  expect(screen.getByRole('button', { name: /Reset$/ }).title).toBe('Reset zoom (0 or Esc)');
});

test('borrows the page\'s own video and gives the same element back', async () => {
  document.body.innerHTML = '<div id="tile" data-mq-media-id="b"><video src="/files/walk.webm"></video></div>';
  const video = document.querySelector('video');
  if (!video) throw new Error('no video');
  video.getBoundingClientRect = () => new DOMRect(0, 0, 320, 180);
  const { dialog } = open([clip]);
  expect(dialog.contains(video)).toBe(true);
  expect(document.querySelectorAll('video')).toHaveLength(1);
  press(dialog, 'Escape');
  await act(() => Promise.resolve());
  expect(document.querySelector('#tile > video')).toBe(video);
});

test('arrows step through the turn, and wrap', () => {
  const { dialog } = open([image, clip, page]);
  press(dialog, 'ArrowRight');
  expect(dialog.getAttribute('aria-label')).toBe('walk.webm');
  press(dialog, 'ArrowLeft');
  press(dialog, 'ArrowLeft');
  expect(dialog.getAttribute('aria-label')).toBe('budget.html');
  expect(dialog.querySelector('iframe')?.getAttribute('sandbox')).toBe('allow-scripts allow-forms');
});

test('Space toggles a video and closes a diagram', async () => {
  const video = open([clip]);
  vi.mocked(Reflect.get(HTMLMediaElement.prototype, 'play')).mockClear();
  press(video.dialog, ' ');
  expect(Reflect.get(HTMLMediaElement.prototype, 'play')).toHaveBeenCalled();
  cleanup();
  const { dialog, onClosed } = open([diagram]);
  press(dialog, ' ');
  await act(() => Promise.resolve());
  expect(onClosed).toHaveBeenCalled();
});

test('keeps the last good diagram while the stream breaks it, and says so', async () => {
  const drawn = (label: string) => `<div role="img" aria-label="Mermaid diagram"><svg id="m" viewBox="0 0 700 216"><text>${label}</text></svg></div>`;
  const row = document.body.appendChild(document.createElement('div'));
  row.dataset.timelineRowId = 't1:4';
  row.innerHTML = drawn('Before');
  const { dialog } = open([diagram]);
  expect(dialog.querySelector('.mq-diagram svg')?.textContent).toBe('Before');
  await act(async () => { row.innerHTML = '<pre><code class="language-mermaid">flowchart LR</code></pre>'; await Promise.resolve(); });
  expect(dialog.querySelector('.mq-diagram svg')?.textContent).toBe('Before');
  expect(dialog.textContent).toContain('last complete diagram');
  await act(async () => { row.innerHTML = drawn('After'); await Promise.resolve(); });
  expect(dialog.querySelector('.mq-diagram svg')?.textContent).toBe('After');
  expect(dialog.textContent).not.toContain('last complete diagram');
});

test('draws a diagram whose message is off the page', () => {
  const { dialog } = open([diagram], 0, {
    renderDiagram: source => <div role="img" aria-label="Mermaid diagram"><svg viewBox="0 0 100 50"><text>{source.slice(0, 9)}</text></svg></div>,
  });
  expect(dialog.querySelector('.mq-diagram svg')?.textContent).toBe('flowchart');
});

test('says when a file does not load', () => {
  const { dialog } = open([image]);
  fireEvent.error(screen.getByRole('img', { name: 'dark.png' }));
  expect(screen.getByRole('alert').textContent).toContain('could not be loaded');
  expect(dialog.contains(screen.getByRole('alert'))).toBe(true);
});

test('a failure is forgotten once the user steps away and back', () => {
  const { dialog } = open([image, page]);
  fireEvent.error(screen.getByRole('img', { name: 'dark.png' }));
  press(dialog, 'ArrowRight');
  expect(screen.queryByRole('alert')).toBeNull();
  press(dialog, 'ArrowLeft');
  expect(screen.queryByRole('alert')).toBeNull();
});

test('the spare drawing cannot take the focus', () => {
  open([diagram], 0, {
    renderDiagram: () => <div><button type="button">Copy Mermaid source</button><div role="img" aria-label="Mermaid diagram"><svg viewBox="0 0 100 50" /></div></div>,
  });
  expect(screen.getByText('Copy Mermaid source').closest('[inert]')).not.toBeNull();
});

describe('a player borrowed from the page', () => {
  /** A player with a state of its own, as a browser has. */
  function player(video: HTMLVideoElement, state: { paused: boolean; muted: boolean; time?: number }) {
    let { paused, muted, time = 0 } = state;
    Object.defineProperties(video, {
      paused: { get: () => paused }, duration: { get: () => 20 },
      muted: { get: () => muted, set: (value: boolean) => { muted = value; } },
      currentTime: { get: () => time, set: (value: number) => { time = value; } },
    });
    /** Whether each start was silent. */
    const starts: boolean[] = [];
    video.play = vi.fn(() => { paused = false; starts.push(muted); return Promise.resolve(); });
    video.pause = vi.fn(() => { paused = true; });
    video.getBoundingClientRect = () => new DOMRect(0, 0, 320, 180);
    return starts;
  }
  const query = <T extends Element>(selector: string): T => {
    const element = document.querySelector<T>(selector);
    if (!element) throw new Error(selector);
    return element;
  };
  const chatClip = () => {
    document.body.innerHTML = '<div data-timeline-row-id="t1:4"><video controls src="/files/walk.webm"></video></div>';
    return query<HTMLVideoElement>('video');
  };
  const close = async (dialog: Element) => { press(dialog, 'Escape'); await act(() => Promise.resolve()); };
  // jsdom has no `moveBefore`, and without it a loan starts the clip again.
  beforeEach(() => {
    Object.defineProperty(Element.prototype, 'moveBefore', { configurable: true, value(this: Element, node: Node, before: Node | null) { this.insertBefore(node, before); } });
  });
  afterEach(() => { vi.unstubAllGlobals(); Reflect.deleteProperty(Element.prototype, 'moveBefore'); });

  test('presses on it reach the lightbox and not the tile React drew it in', () => {
    vi.stubGlobal('PointerEvent', FakePointerEvent);
    const onTile = vi.fn();
    render(<button type="button" data-mq-media-id="b" onClick={onTile} onDoubleClick={onTile} onPointerDown={onTile}><video src="/files/walk.webm" /></button>);
    const video = query<HTMLVideoElement>('video');
    player(video, { paused: false, muted: true });
    const css = document.head.appendChild(document.createElement('style'));
    css.textContent = /^\.mq-video > video \{.*\}$/m.exec(readFileSync('app.css', 'utf8'))?.[0] ?? '';
    const { dialog } = open([clip], 0, {}, query('button'));
    expect(getComputedStyle(video).pointerEvents).toBe('none');
    css.remove();
    // So the browser aims at the stage around it.
    const stage = query('.mq-video');
    expect(stage.contains(video)).toBe(true);
    fireEvent.click(stage);
    expect(Reflect.get(video, 'pause')).toHaveBeenCalledTimes(1);
    fireEvent.loadedMetadata(video);
    fireEvent.doubleClick(stage);
    expect(dialog.dataset.zoomed).toBe('true');
    fireEvent.doubleClick(stage);
    expect(dialog.dataset.zoomed).toBeUndefined();
    query<HTMLElement>('.mq-viewport').hasPointerCapture = () => true;
    fireEvent.pointerDown(stage, { button: 0, pointerId: 1, clientX: 0, clientY: 0 });
    fireEvent.pointerMove(stage, { pointerId: 1, clientX: 80, clientY: 0 });
    expect(dialog.dataset.zoomed).toBe('true');
    expect(onTile).not.toHaveBeenCalled();
  });

  test('closing on another item leaves it paused', async () => {
    const video = chatClip();
    player(video, { paused: false, muted: false });
    const { dialog } = open([clip, image], 0, {}, video);
    press(dialog, ' ');
    press(dialog, 'ArrowRight');
    await close(dialog);
    expect(Reflect.get(video, 'play')).not.toHaveBeenCalled();
    expect(video.paused).toBe(true);
    expect(query('[data-timeline-row-id] > video')).toBe(video);
  });

  test('the repeat that was pressed is the one that opens', async () => {
    document.body.innerHTML = '<button data-mq-media-id="b"><video id="first"></video></button><button id="repeat" data-mq-media-id="b2"><video id="second"></video></button>';
    const [first, second] = [query<HTMLVideoElement>('#first'), query<HTMLVideoElement>('#second')];
    player(first, { paused: true, muted: true, time: 2 });
    player(second, { paused: false, muted: true, time: 7.5 });
    const { dialog } = open([clip], 0, {}, query('#repeat'));
    expect(dialog.querySelector('video')).toBe(second);
    expect(second.currentTime).toBe(7.5);
    expect(Reflect.get(first, 'play')).not.toHaveBeenCalled();
    await close(dialog);
    expect(query('#repeat > video')).toBe(second);
    expect(second.paused).toBe(true);
  });

  test('a paused clip starts silently, and one that plays keeps its sound', async () => {
    const video = chatClip();
    const starts = player(video, { paused: true, muted: false });
    const { dialog } = open([clip], 0, {}, video);
    expect(starts).toEqual([true]);
    press(dialog, ' ');
    await close(dialog);
    expect(video.muted).toBe(false);
    cleanup();
    const playing = chatClip();
    player(playing, { paused: false, muted: false });
    open([clip], 0, {}, playing);
    expect(Reflect.get(playing, 'play')).not.toHaveBeenCalled();
    expect(playing.muted).toBe(false);
  });

  test('a tile that was unmuted here is silent again on the page', async () => {
    document.body.innerHTML = '<button data-mq-media-id="b"><video></video></button>';
    const video = query<HTMLVideoElement>('video');
    const starts = player(video, { paused: true, muted: true });
    const first = open([clip], 0, {}, query('button'));
    press(first.dialog, 'm');
    expect(video.muted).toBe(false);
    await close(first.dialog);
    expect(video.muted).toBe(true);
    open([clip], 0, {}, query('button'));
    expect(starts).toEqual([true, true]);
  });

  test('with reduced motion a paused clip stays paused', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    const video = chatClip();
    player(video, { paused: true, muted: false });
    open([clip], 0, {}, video);
    expect(Reflect.get(video, 'play')).not.toHaveBeenCalled();
    expect(video.muted).toBe(false);
  });
});

describe('motion', () => {
  const animate = vi.fn();
  beforeEach(() => {
    animate.mockReset().mockImplementation(() => ({ cancel: () => {}, onfinish: null }));
    HTMLElement.prototype.animate = animate;
    HTMLElement.prototype.getAnimations = () => [];
  });
  afterEach(() => { Reflect.deleteProperty(HTMLElement.prototype, 'animate'); Reflect.deleteProperty(HTMLElement.prototype, 'getAnimations'); });

  test('keys close at once, and the pointer flies', async () => {
    const byKey = open([image]);
    press(byKey.dialog, 'Escape');
    await act(() => Promise.resolve());
    expect(byKey.onClosed).toHaveBeenCalled();
    expect(animate).not.toHaveBeenCalled();
    const byHand = open([image]);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }), { detail: 1 });
    expect(animate).toHaveBeenCalledTimes(1);
    expect(byHand.onClosed).not.toHaveBeenCalled();
  });
});
