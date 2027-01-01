// @vitest-environment jsdom
import { afterEach, expect, test } from 'vitest';
import type { MediaItem } from './media-index.ts';
import { findPicture, findVideo, measureOrigin, pictureIn } from './origins.ts';

afterEach(() => document.body.replaceChildren());

const base = { rowId: 't1:4', name: 'a', origin: 'inline' } as const;
const image: MediaItem = { ...base, kind: 'image', id: 't1:4#0', src: '/files/a%20b.png' };
const diagram: MediaItem = { ...base, kind: 'diagram', id: 't1:4#1', source: 'flowchart', ordinal: 0, total: 1 };

function place(element: Element | null, [x, y, width, height]: [number, number, number, number]) {
  if (!element) throw new Error('no element');
  element.getBoundingClientRect = () => new DOMRect(x, y, width, height);
  return element;
}

test('prefers the surface the user is on, then any tile in view', () => {
  document.body.innerHTML = `
    <div id="chat"><button data-mq-media-id="t1:4#0"><img></button></div>
    <div id="panel"><button data-mq-media-id="t1:4#0"><img></button></div>`;
  const [tile, thumb] = [...document.querySelectorAll('img')];
  if (!tile || !thumb) throw new Error('no tiles');
  place(tile, [0, 0, 300, 200]);
  place(thumb, [700, 0, 44, 32]);
  expect(findPicture(image, null)).toBe(tile);
  expect(findPicture(image, document.querySelector('#panel'))).toBe(thumb);
  place(tile, [0, -900, 300, 200]);
  expect(findPicture(image, null)).toBe(thumb);
});

test('prefers the player that was pressed over the first of its repeats', () => {
  document.body.innerHTML = '<button data-mq-media-id="t1:4#0"><video></video></button><button id="repeat" data-mq-media-id="t1:5#0"><video></video></button>';
  const clip: MediaItem = { ...base, kind: 'video', id: 't1:4#0', src: '/files/c.mp4' };
  const [first, repeat] = [...document.querySelectorAll('video')];
  if (!first || !repeat) throw new Error('no players');
  place(first, [0, 0, 300, 200]);
  place(repeat, [0, 200, 300, 200]);
  const pressed = pictureIn(document.querySelector('#repeat'));
  expect(findVideo(clip, pressed)).toBe(repeat);
  expect(findPicture(clip, null, pressed)).toBe(repeat);
  expect(findVideo(clip)).toBe(first);
  place(repeat, [0, 9000, 300, 200]);
  expect(findVideo(clip, pressed)).toBe(first);
});

test('finds the picture BB drew in the message', () => {
  document.body.innerHTML = `<div data-timeline-row-id="t1:4"><img src="/files/other.png"><img src="/files/a b.png">
    <div role="img" aria-label="Mermaid diagram"><svg></svg></div></div>`;
  const second = place(document.querySelectorAll('img')[1] ?? null, [0, 0, 300, 200]);
  const svg = place(document.querySelector('svg'), [0, 300, 300, 200]);
  expect(findPicture(image, null)).toBe(second);
  expect(findPicture(diagram, null)).toBe(svg);
});

test('media opened from chat flies from the message, not from its panel row', () => {
  document.body.innerHTML = `<div data-timeline-row-id="t1:4"><div role="img" aria-label="Mermaid diagram"><svg></svg></div></div>
    <div id="panel"><button data-mq-media-id="t1:4#1"><span data-mq-picture></span></button></div>`;
  const svg = place(document.querySelector('svg'), [0, 0, 300, 200]);
  const thumb = place(document.querySelector('span'), [700, 0, 44, 32]);
  expect(findPicture(diagram, null)).toBe(svg);
  expect(findPicture(diagram, document.querySelector('#panel'))).toBe(thumb);
});

test('a picture scrolled out of its pane is not in view', () => {
  document.body.innerHTML = '<div id="scroll" style="overflow: auto"><div data-timeline-row-id="t1:4"><img src="/files/a b.png"></div></div>';
  place(document.querySelector('#scroll'), [0, 100, 400, 300]);
  const picture = place(document.querySelector('img'), [0, 20, 300, 60]);
  expect(findPicture(image, null)).toBeNull();
  place(picture, [0, 60, 300, 60]);
  expect(findPicture(image, null)).toBe(picture);
});

test('measures how the tile crops and rounds the picture', () => {
  document.body.innerHTML = '<button data-mq-media-id="x" style="border-radius: 8px; overflow: hidden"><img style="object-fit: contain"></button>';
  const picture = place(document.querySelector('img'), [10, 20, 300, 200]);
  expect(measureOrigin(picture)).toEqual({ box: { x: 10, y: 20, width: 300, height: 200 }, fit: 'contain', radius: 8 });
});
