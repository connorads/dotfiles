import { describe, expect, it } from 'vitest';
import { FIT_VIEW, arrowPan, isMoved, panBy, svgPoint, wheelZoomFactor, zoomAt, type GraphView } from './graphView.ts';

const SIZE = { width: 580, height: 300 };
/** The point of the drawing under a point of the viewport. */
const under = (view: GraphView, at: { x: number; y: number }) => ({
  x: (at.x - view.x) / view.scale,
  y: (at.y - view.y) / view.scale,
});

describe('zoomAt', () => {
  it('keeps the drawing still under the cursor', () => {
    const cursor = { x: 420, y: 90 };
    const once = zoomAt(FIT_VIEW, 2, cursor, SIZE);
    const twice = zoomAt(once, 3.5, cursor, SIZE);
    expect(under(twice, cursor).x).toBeCloseTo(420);
    expect(under(twice, cursor).y).toBeCloseTo(90);
  });

  it('stops at 0.2x and 8x', () => {
    const centre = { x: 290, y: 150 };
    expect(zoomAt(FIT_VIEW, 0.01, centre, SIZE).scale).toBe(0.2);
    expect(zoomAt(FIT_VIEW, 100, centre, SIZE).scale).toBe(8);
  });
});

describe('panBy', () => {
  it('moves the drawing but never fully out of view', () => {
    expect(panBy(FIT_VIEW, { x: 30, y: -20 }, SIZE)).toEqual({ scale: 1, x: 30, y: -20 });
    expect(panBy(FIT_VIEW, { x: 9999, y: -9999 }, SIZE)).toEqual({ scale: 1, x: 516, y: -236 });
  });
});

describe('arrowPan', () => {
  it('moves the drawing against the arrow', () => {
    expect(arrowPan('ArrowRight', { width: 100, height: 200 })).toEqual({ x: -15, y: 0 });
    expect(arrowPan('ArrowUp', { width: 100, height: 200 })).toEqual({ x: 0, y: 30 });
    expect(arrowPan('Enter', SIZE)).toBeNull();
  });
});

describe('wheelZoomFactor', () => {
  it('zooms in going up, out going down, and bounds one mouse notch', () => {
    expect(wheelZoomFactor({ deltaY: -4, deltaMode: 0 })).toBeGreaterThan(1);
    expect(wheelZoomFactor({ deltaY: 4, deltaMode: 0 })).toBeLessThan(1);
    expect(wheelZoomFactor({ deltaY: 3, deltaMode: 1 })).toBe(wheelZoomFactor({ deltaY: 400, deltaMode: 0 }));
  });
});

describe('svgPoint', () => {
  it('allows for the empty bands beside a drawing that keeps its proportions', () => {
    const rect = { left: 10, top: 20, width: 780, height: 300 };
    expect(svgPoint({ x: 110, y: 20 }, rect, SIZE)).toEqual({ x: 0, y: 0 });
    expect(svgPoint({ x: 400, y: 170 }, rect, SIZE)).toEqual({ x: 290, y: 150 });
    expect(svgPoint({ x: 0, y: 0 }, { ...rect, width: 0 }, SIZE)).toBeNull();
  });
});

describe('isMoved', () => {
  it('counts zoom and pan', () => {
    expect(isMoved(FIT_VIEW)).toBe(false);
    expect(isMoved({ scale: 1, x: 4, y: 0 })).toBe(true);
    expect(isMoved({ scale: 0.8, x: 0, y: 0 })).toBe(true);
  });
});
