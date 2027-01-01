/** Zoom and pan for a graph drawn in a fixed-size viewport. */

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Size {
  readonly width: number;
  readonly height: number;
}

/** `x` and `y` are where the drawing's top left corner sits in the viewport. A `scale` of 1 is the drawn size. */
export interface GraphView extends Point {
  readonly scale: number;
}

export const MIN_ZOOM = 0.2;
export const MAX_ZOOM = 8;
export const FIT_VIEW: GraphView = { scale: 1, x: 0, y: 0 };

const ARROW_PAN_SHARE = 0.15;
/** How much of the drawing a pan leaves in view. */
const KEEP_IN_VIEW = 64;
const LINE_PIXELS = 16;
const PAGE_PIXELS = 800;
const MAX_WHEEL_PIXELS = 30;

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

export const clampZoom = (scale: number) => clamp(scale, MIN_ZOOM, MAX_ZOOM);

function keepInView(view: GraphView, size: Size): GraphView {
  return {
    scale: view.scale,
    x: clamp(view.x, KEEP_IN_VIEW - size.width * view.scale, size.width - KEEP_IN_VIEW),
    y: clamp(view.y, KEEP_IN_VIEW - size.height * view.scale, size.height - KEEP_IN_VIEW),
  };
}

/** Scales the drawing while the point of it under `anchor` stays put. */
export function zoomAt(view: GraphView, scale: number, anchor: Point, size: Size): GraphView {
  const next = clampZoom(scale);
  const ratio = next / view.scale;
  return keepInView(
    { scale: next, x: anchor.x - (anchor.x - view.x) * ratio, y: anchor.y - (anchor.y - view.y) * ratio },
    size,
  );
}

export function panBy(view: GraphView, delta: Point, size: Size): GraphView {
  return keepInView({ scale: view.scale, x: view.x + delta.x, y: view.y + delta.y }, size);
}

/** How far an arrow key moves the drawing. The view goes with the arrow, so the drawing goes against it. */
export function arrowPan(key: string, size: Size): Point | null {
  const x = size.width * ARROW_PAN_SHARE;
  const y = size.height * ARROW_PAN_SHARE;
  switch (key) {
    case 'ArrowLeft': return { x, y: 0 };
    case 'ArrowRight': return { x: -x, y: 0 };
    case 'ArrowUp': return { x: 0, y };
    case 'ArrowDown': return { x: 0, y: -y };
    default: return null;
  }
}

/** Bounded so one notch of a mouse wheel is a step, while a trackpad stays smooth. */
export function wheelZoomFactor({ deltaY, deltaMode }: { deltaY: number; deltaMode: number }): number {
  const pixels = deltaY * (deltaMode === 1 ? LINE_PIXELS : deltaMode === 2 ? PAGE_PIXELS : 1);
  return Math.exp(-clamp(pixels, -MAX_WHEEL_PIXELS, MAX_WHEEL_PIXELS) / 100);
}

/** How many screen pixels one unit of an SVG's `viewBox` takes under the default `preserveAspectRatio`. */
export function svgFit(rect: Size, viewBox: Size): number {
  return Math.min(rect.width / viewBox.width, rect.height / viewBox.height);
}

/** A window position in `viewBox` units, or null while the SVG has no size. */
export function svgPoint(client: Point, rect: Size & { left: number; top: number }, viewBox: Size): Point | null {
  const fit = svgFit(rect, viewBox);
  if (!(fit > 0)) return null;
  return {
    x: (client.x - rect.left - (rect.width - viewBox.width * fit) / 2) / fit,
    y: (client.y - rect.top - (rect.height - viewBox.height * fit) / 2) / fit,
  };
}

export function isMoved(view: GraphView): boolean {
  return view.scale !== 1 || view.x !== 0 || view.y !== 0;
}
