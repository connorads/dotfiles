/** Finds where the page draws a piece of media, so the lightbox can fly from it and back. */
import { readDiagram } from './diagram-quicklook.ts';
import type { Frame, Origin } from './flight.ts';
import type { MediaItem } from './media-index.ts';
import { sameSource } from './media-sources.ts';

export type Picture = HTMLImageElement | HTMLVideoElement | SVGSVGElement | HTMLElement;

export function rowElement(rowId: string): Element | null {
  return document.querySelector(`[data-timeline-row-id="${quoted(rowId)}"]`);
}

/** Escapes an ID for a quoted attribute selector. */
const quoted = (value: string) => value.replace(/["\\]/g, '\\$&');

/** What is left of the element's box once every scroll pane and the window have clipped it. */
function visibleBox(element: Element): Frame | null {
  const box = element.getBoundingClientRect();
  let { left, top, right, bottom } = box;
  const clip = (other: { left: number; top: number; right: number; bottom: number }) => {
    left = Math.max(left, other.left);
    top = Math.max(top, other.top);
    right = Math.min(right, other.right);
    bottom = Math.min(bottom, other.bottom);
  };
  clip({ left: 0, top: 0, right: innerWidth, bottom: innerHeight });
  for (let parent = element.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
    if (/auto|scroll|hidden|clip/.test(getComputedStyle(parent).overflow)) clip(parent.getBoundingClientRect());
  }
  return right - left > 1 && bottom - top > 1 ? { x: left, y: top, width: right - left, height: bottom - top } : null;
}

const pictures = 'img, video, svg, [data-mq-picture]';

function isPicture(element: Element | null): element is Picture {
  return element instanceof HTMLImageElement || element instanceof HTMLVideoElement
    || element instanceof SVGSVGElement || (element instanceof HTMLElement && element.matches(pictures));
}

/** The picture in what the user pressed. It can be a repeat of the item, which the page shows elsewhere too. */
export function pictureIn(pressed: Element | null): Picture | null {
  return isPicture(pressed) ? pressed : pressed?.querySelector<Picture>(pictures) ?? null;
}

function* candidates(item: MediaItem, surface: Element | null): Generator<Picture> {
  const tiles = (root: ParentNode) => [...root.querySelectorAll(`[data-mq-media-id="${quoted(item.id)}"]`)]
    .flatMap(tile => tile.querySelector<Picture>(pictures) ?? []);
  if (surface) {
    yield* tiles(surface);
    yield* tiles(document);
  }
  yield* drawnInChat(item);
  if (!surface) yield* tiles(document);
}

/** BB's own drawing of the media in its message. */
function* drawnInChat(item: MediaItem): Generator<Picture> {
  const row = rowElement(item.rowId);
  if (!row) return;
  if (item.kind === 'diagram') {
    const frame = readDiagram(row, item.ordinal, item.total);
    if (frame.kind === 'rendered') yield frame.svg;
  } else if (item.kind === 'image' || item.kind === 'video') {
    for (const media of row.querySelectorAll<HTMLImageElement | HTMLVideoElement>(item.kind === 'image' ? 'img' : 'video')) {
      if (sameSource(media.currentSrc || media.src, item.src, location.href)) yield media;
    }
  }
}

/** The picture of `item` in view: the one pressed, or one on the surface the user came from. No surface means the chat itself. */
export function findPicture(item: MediaItem, surface: Element | null, pressed: Picture | null = null): Picture | null {
  if (pressed && visibleBox(pressed)) return pressed;
  for (const picture of candidates(item, surface)) if (visibleBox(picture)) return picture;
  return null;
}

/** A player of this video in view. The lightbox shows that one, so playback carries on. */
export function findVideo(item: MediaItem, pressed: Picture | null = null): HTMLVideoElement | null {
  if (pressed instanceof HTMLVideoElement && visibleBox(pressed)) return pressed;
  for (const tile of document.querySelectorAll(`[data-mq-media-id="${quoted(item.id)}"] video`)) {
    if (tile instanceof HTMLVideoElement && visibleBox(tile)) return tile;
  }
  const picture = findPicture(item, null);
  return picture instanceof HTMLVideoElement ? picture : null;
}

export function measureOrigin(picture: Element): Origin {
  const { x, y, width, height } = picture.getBoundingClientRect();
  const fit = picture instanceof SVGElement ? 'contain' : getComputedStyle(picture).objectFit;
  const shape = picture.closest('[data-mq-media-id]') ?? picture;
  return { box: { x, y, width, height }, fit: fit === 'contain' ? 'contain' : 'cover', radius: Number.parseFloat(getComputedStyle(shape).borderRadius) || 0 };
}
