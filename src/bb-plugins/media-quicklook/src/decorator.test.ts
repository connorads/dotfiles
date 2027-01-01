// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { decorate, type DecoratorPorts } from './decorator.ts';
import type { MediaItem, MediaTurn } from './media-index.ts';

const base = { rowId: 't1:4', origin: 'inline' } as const;
const image: MediaItem = { ...base, kind: 'image', id: 't1:4#0', name: 'a.png', src: '/files/a.png' };
const diagram: MediaItem = { ...base, kind: 'diagram', id: 't1:4#1', name: 'flowchart', source: 'flowchart', ordinal: 0, total: 1 };
const clip: MediaItem = { ...base, kind: 'video', id: 't1:4#2', name: 'c.mp4', src: '/files/c.mp4' };
const turn: MediaTurn = { key: 't1:1', number: 1, startedAt: 0, messageSeq: 1, replyId: 't1:4', items: [image, diagram, clip] };

let stop: () => void = () => {};
let ports: { [Key in keyof DecoratorPorts]: ReturnType<typeof vi.fn<DecoratorPorts[Key]>> };
beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = `<main><div data-timeline-row-id="t1:4">
    <p id="text">Text</p>
    <img id="stock" data-markdown-image src="/files/a.png">
    <a href="https://example.com"><img id="linked" data-markdown-image src="/files/a.png"></a>
    <video id="clip" controls src="/files/c.mp4"></video>
    <div role="img" aria-label="Mermaid diagram"><svg><g><text id="node">A</text><a href="#x"><text id="node-link">B</text></a></g></svg></div>
  </div></main>`;
  ports = {
    turnOf: vi.fn<DecoratorPorts['turnOf']>(rowId => (rowId === 't1:4' ? turn : null)),
    miss: vi.fn<DecoratorPorts['miss']>(),
    open: vi.fn<DecoratorPorts['open']>(),
    hasMouse: vi.fn<DecoratorPorts['hasMouse']>(() => true),
  };
  stop = decorate(document, ports);
});
afterEach(() => { stop(); vi.useRealTimers(); document.body.replaceChildren(); });

const get = (selector: string) => {
  const element = document.querySelector(selector);
  if (!element) throw new Error(selector);
  return element;
};
function click(selector: string, init: MouseEventInit = {}) {
  const event = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, ...init });
  get(selector).dispatchEvent(event);
  return event;
}
function point(type: 'pointerover' | 'pointerout', selector: string, pointerType = 'mouse') {
  const event = new MouseEvent(type, { bubbles: true });
  Object.defineProperty(event, 'pointerType', { value: pointerType });
  get(selector).dispatchEvent(event);
}
function space(target: Element = document.body) {
  const event = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}
const openedIndex = () => ports.open.mock.calls[0]?.[0].index;

test('a click on an image opens it among its turn\'s media, and BB\'s own viewer stays shut', () => {
  const stock = vi.fn();
  get('main').addEventListener('click', stock);
  expect(click('#stock').defaultPrevented).toBe(true);
  expect(stock).not.toHaveBeenCalled();
  expect(ports.open).toHaveBeenCalledWith({ items: turn.items, index: 0, from: get('#stock'), via: 'pointer' });
});

test('links, new-tab clicks and other content keep their own behaviour', () => {
  expect(click('#linked').defaultPrevented).toBe(false);
  expect(click('#stock', { metaKey: true }).defaultPrevented).toBe(false);
  expect(click('#text').defaultPrevented).toBe(false);
  expect(click('#node-link').defaultPrevented).toBe(false);
  expect(ports.open).not.toHaveBeenCalled();
});

test('a click on a video opens it, and one on its control bar does not', () => {
  get('#clip').getBoundingClientRect = () => new DOMRect(0, 0, 640, 360);
  expect(click('#clip', { clientY: 330 }).defaultPrevented).toBe(false);
  expect(click('#clip', { clientY: 100 }).defaultPrevented).toBe(true);
  expect(openedIndex()).toBe(2);
});

test('Enter on an attachment button opens its image', () => {
  get('#text').outerHTML = '<button id="attachment" class="cursor-zoom-in" aria-label="a.png"><img src="/files/a.png"></button>';
  expect(click('#attachment', { detail: 0 }).defaultPrevented).toBe(true);
  expect(openedIndex()).toBe(0);
});

test('Space over a diagram opens it, from anywhere on the page', () => {
  point('pointerover', '#node');
  expect(space().defaultPrevented).toBe(true);
  expect(openedIndex()).toBe(1);
  expect(ports.open.mock.calls[0]?.[0].via).toBe('key');
});

test('Space does nothing off the diagram, by touch, or on a touch device', () => {
  expect(space().defaultPrevented).toBe(false);
  point('pointerover', '#node', 'touch');
  expect(space().defaultPrevented).toBe(false);
  point('pointerover', '#node');
  point('pointerover', '#text');
  expect(space().defaultPrevented).toBe(false);
  ports.hasMouse.mockReturnValue(false);
  point('pointerover', '#node');
  expect(space().defaultPrevented).toBe(false);
  expect(ports.open).not.toHaveBeenCalled();
});

test('media the index does not know yet still opens, on its own', () => {
  ports.turnOf.mockReturnValue(null);
  click('#node');
  const request = ports.open.mock.calls[0]?.[0];
  expect(request?.items).toMatchObject([{ kind: 'diagram', rowId: 't1:4', ordinal: 0 }]);
});

test('resting on a video plays it silently', () => {
  const video = get('#clip');
  if (!(video instanceof HTMLVideoElement)) throw new Error('no video');
  const play = vi.fn(() => Promise.resolve());
  video.play = play;
  video.pause = vi.fn();
  point('pointerover', '#clip');
  vi.advanceTimersByTime(300);
  expect(play).toHaveBeenCalled();
  expect(video.muted).toBe(true);
});

test('asks for media in new rows once the stream pauses, not on every token', async () => {
  const row = document.createElement('div');
  row.dataset.timelineRowId = 't1:8';
  get('main').append(row);
  for (let i = 0; i < 5; i++) {
    row.innerHTML = `<p>${'word '.repeat(i)}</p><img data-markdown-image src="/files/new.png">`;
    await Promise.resolve();
    vi.advanceTimersByTime(100);
  }
  expect(ports.miss).not.toHaveBeenCalled();
  vi.advanceTimersByTime(250);
  expect(ports.miss.mock.calls).toEqual([['t1:8']]);
});

test('forgets a missing row that left the page, and asks again when it is back', async () => {
  const row = document.createElement('div');
  row.dataset.timelineRowId = 't1:8';
  row.innerHTML = '<img data-markdown-image src="/files/new.png">';
  const settle = async () => { await Promise.resolve(); vi.advanceTimersByTime(250); };
  get('main').append(row);
  await settle();
  get('main').append(document.createElement('p'));
  await settle();
  expect(ports.miss).toHaveBeenCalledTimes(1);
  row.remove();
  await settle();
  get('main').append(row);
  await settle();
  expect(ports.miss).toHaveBeenCalledTimes(2);
});

test('leaves nothing behind', async () => {
  const before = document.body.innerHTML;
  point('pointerover', '#node');
  stop();
  expect(click('#stock').defaultPrevented).toBe(false);
  expect(space().defaultPrevented).toBe(false);
  get('main').append(document.createElement('div'));
  await Promise.resolve();
  expect(vi.getTimerCount()).toBe(0);
  get('main').lastElementChild?.remove();
  expect(document.body.innerHTML).toBe(before);
});
