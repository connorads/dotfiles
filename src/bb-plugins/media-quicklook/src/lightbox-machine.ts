/**
 * What the lightbox shows and how it is zoomed. Pure: the shell measures, sends events and paints the view.
 * A view is relative to the media fitted in the viewport, with the offset measured from the centre.
 */
import type { MediaKind } from './media-index.ts';

export interface Size { readonly width: number; readonly height: number }
export interface Point { readonly x: number; readonly y: number }
export interface ZoomView extends Point { readonly scale: number }
/** The media at fit, the space around it, and how many screen pixels one media pixel takes at fit. */
export interface ZoomBounds extends Size { readonly viewport: Size; readonly fit: number }

/** Hands get motion. Keys act at once, because they repeat. */
export type Via = 'pointer' | 'key';
/** A button pressed with Enter or Space sends a click without a count. */
export const viaOf = (click: { readonly detail: number }): Via => (click.detail === 0 ? 'key' : 'pointer');

type Grab = { readonly pointer: number; readonly from: Point; readonly view: ZoomView };
interface Shown {
  readonly kinds: readonly [MediaKind, ...MediaKind[]];
  readonly index: number;
  readonly viewport: Size;
  /** Null until the media reports its size. */
  readonly natural: Size | null;
  readonly isFailed: boolean;
  readonly view: ZoomView;
  /** `follow` tracks the hand and paints at once. `glide` eases to the view. */
  readonly motion: 'follow' | 'glide';
  readonly grab: Grab | null;
}
export type LightboxState = { readonly phase: 'closed' } | ({ readonly phase: 'open' | 'closing' } & Shown);
export type ArrowKey = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown';

/** Points are measured from the centre of the viewport. */
export type LightboxEvent =
  | { type: 'open'; kinds: Shown['kinds']; index: number }
  | { type: 'viewport'; size: Size }
  | { type: 'natural'; index: number; size: Size }
  | { type: 'failed'; index: number }
  | { type: 'wheel'; deltaY: number; at: Point }
  | { type: 'pan'; dx: number; dy: number }
  | { type: 'doubleClick'; at: Point }
  | { type: 'zoom'; by: 'in' | 'out' | 'fit'; via: Via }
  | { type: 'grab'; pointer: number; x: number; y: number }
  | { type: 'drag'; pointer: number; x: number; y: number }
  | { type: 'release'; pointer: number }
  /** `far` is Shift+Arrow. */
  | { type: 'arrow'; key: ArrowKey; far: boolean }
  | { type: 'go'; offset: number }
  | { type: 'escape' }
  | { type: 'close'; via: Via }
  /** The closing flight reached the page. */
  | { type: 'landed' };

export const closedLightbox: LightboxState = { phase: 'closed' };
export const fitView: ZoomView = { scale: 1, x: 0, y: 0 };
const centre: Point = { x: 0, y: 0 };
const minScale = 0.2;
const maxScale = 8;
/** However far the media is panned, this much of it stays in view. */
const keepPx = 64;
/** Small diagrams stay sharp and small clips are easier to follow, so both open larger than they are. */
const maxGrownFit = 2;

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

export function boundsOf(kind: MediaKind, natural: Size | null, viewport: Size): ZoomBounds {
  if (!natural || kind === 'html') return { ...viewport, viewport, fit: 1 };
  const fit = Math.min(kind === 'image' ? 1 : maxGrownFit, viewport.width / natural.width, viewport.height / natural.height);
  return { width: natural.width * fit, height: natural.height * fit, viewport, fit };
}

/** 0.2x to 8x of fit, and further when a huge capture needs it to reach its actual pixels. */
export function zoomRange({ fit }: ZoomBounds): { min: number; max: number } {
  return { min: minScale, max: Math.max(maxScale, 1 / fit) };
}

export function keepOnScreen(view: ZoomView, bounds: ZoomBounds): ZoomView {
  const hold = (offset: number, size: number, space: number) => {
    const reach = Math.max(0, (space + size) / 2 - Math.min(keepPx, size));
    return clamp(offset, -reach, reach);
  };
  return {
    scale: view.scale,
    x: hold(view.x, bounds.width * view.scale, bounds.viewport.width),
    y: hold(view.y, bounds.height * view.scale, bounds.viewport.height),
  };
}

export function zoomAt(view: ZoomView, scale: number, at: Point, bounds: ZoomBounds): ZoomView {
  const { min, max } = zoomRange(bounds);
  const next = clamp(scale, min, max);
  const ratio = next / view.scale;
  return keepOnScreen({ scale: next, x: at.x - (at.x - view.x) * ratio, y: at.y - (at.y - view.y) * ratio }, bounds);
}

export const isMoved = (view: ZoomView) => Math.abs(view.scale - 1) > 0.015 || Math.hypot(view.x, view.y) > 2;

export function percentOf(state: LightboxState): number {
  return state.phase === 'closed' ? 100 : Math.round(state.view.scale * currentBounds(state).fit * 100);
}

export const kindOf = (state: Shown): MediaKind => state.kinds[state.index] ?? state.kinds[0];
export const currentBounds = (state: Shown): ZoomBounds => boundsOf(kindOf(state), state.natural, state.viewport);

/** Media that shows well below its size goes to actual pixels. Otherwise twice as large tells more. */
const detailScale = ({ fit }: ZoomBounds) => (1 / fit >= 1.5 ? 1 / fit : 2);

const arrows: Record<ArrowKey, Point> = {
  ArrowLeft: { x: 1, y: 0 }, ArrowRight: { x: -1, y: 0 }, ArrowUp: { x: 0, y: 1 }, ArrowDown: { x: 0, y: -1 },
};

export function stepLightbox(state: LightboxState, event: LightboxEvent): LightboxState {
  if (event.type === 'open') {
    const viewport = state.phase === 'closed' ? { width: 1, height: 1 } : state.viewport;
    return { phase: 'open', kinds: event.kinds, index: event.index, viewport, natural: null, isFailed: false, view: fitView, motion: 'follow', grab: null };
  }
  if (event.type === 'landed') return state.phase === 'closing' ? closedLightbox : state;
  if (state.phase === 'closed') return state;
  if (event.type === 'viewport') {
    const next = { ...state, viewport: event.size };
    return { ...next, view: keepOnScreen(state.view, currentBounds(next)), motion: 'follow' };
  }
  if (event.type === 'natural') return event.index === state.index ? { ...state, natural: event.size, isFailed: false } : state;
  if (event.type === 'failed') return event.index === state.index ? { ...state, isFailed: true } : state;
  if (state.phase === 'closing') return state;

  const bounds = currentBounds(state);
  const show = (view: ZoomView, motion: Shown['motion']): LightboxState => (kindOf(state) === 'html' ? state : { ...state, view, motion });
  const go = (offset: number): LightboxState => {
    const count = state.kinds.length;
    const index = (((state.index + offset) % count) + count) % count;
    return index === state.index ? state : { ...state, index, natural: null, isFailed: false, view: fitView, motion: 'follow', grab: null };
  };

  switch (event.type) {
    case 'wheel':
      return show(zoomAt(state.view, state.view.scale * Math.exp(-clamp(event.deltaY, -30, 30) / 100), event.at, bounds), 'follow');
    case 'pan':
      return show(keepOnScreen({ ...state.view, x: state.view.x + event.dx, y: state.view.y + event.dy }, bounds), 'follow');
    case 'doubleClick':
      return show(isMoved(state.view) ? fitView : zoomAt(state.view, detailScale(bounds), event.at, bounds), 'glide');
    case 'zoom': {
      const motion = event.via === 'key' ? 'follow' : 'glide';
      if (event.by === 'fit') return show(fitView, motion);
      return show(zoomAt(state.view, state.view.scale * (event.by === 'in' ? Math.SQRT2 : Math.SQRT1_2), centre, bounds), motion);
    }
    case 'grab':
      return kindOf(state) === 'html' ? state : { ...state, grab: { pointer: event.pointer, from: { x: event.x, y: event.y }, view: state.view } };
    case 'drag': {
      const { grab } = state;
      if (grab?.pointer !== event.pointer) return state;
      return show(keepOnScreen({ ...grab.view, x: grab.view.x + event.x - grab.from.x, y: grab.view.y + event.y - grab.from.y }, bounds), 'follow');
    }
    case 'release':
      return state.grab?.pointer === event.pointer ? { ...state, grab: null } : state;
    case 'arrow': {
      const step = arrows[event.key];
      if (event.far || kindOf(state) === 'diagram' || isMoved(state.view)) {
        const share = event.far ? 0.5 : 0.15;
        const x = state.view.x + step.x * share * state.viewport.width;
        const y = state.view.y + step.y * share * state.viewport.height;
        return show(keepOnScreen({ scale: state.view.scale, x, y }, bounds), 'follow');
      }
      return step.x === 0 ? state : go(-step.x);
    }
    case 'go': return go(event.offset);
    case 'escape': return isMoved(state.view) ? show(fitView, 'follow') : closedLightbox;
    case 'close': return event.via === 'key' ? closedLightbox : { ...state, phase: 'closing', view: fitView, motion: 'glide', grab: null };
  }
}
