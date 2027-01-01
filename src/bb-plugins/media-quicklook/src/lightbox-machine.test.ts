import { describe, expect, test } from 'vitest';
import {
  boundsOf, closedLightbox, isMoved, keepOnScreen, percentOf, stepLightbox, viaOf, zoomAt, zoomRange,
  type LightboxEvent, type LightboxState, type ZoomBounds,
} from './lightbox-machine.ts';

const viewport = { width: 1000, height: 700 };
const bounds: ZoomBounds = { width: 1000, height: 625, viewport, fit: 0.5 };

function run(...events: LightboxEvent[]): LightboxState {
  return events.reduce(stepLightbox, closedLightbox);
}
const opened: LightboxEvent[] = [
  { type: 'open', kinds: ['image', 'video', 'diagram', 'html'], index: 0 },
  { type: 'viewport', size: viewport },
  { type: 'natural', index: 0, size: { width: 2000, height: 1250 } },
];
const view = (state: LightboxState) => {
  if (state.phase === 'closed') throw new Error('closed');
  return state.view;
};

describe('zoomAt', () => {
  test('keeps the point under the cursor still', () => {
    const anchor = { x: 120, y: -80 };
    const before = { scale: 1.5, x: 40, y: 10 };
    const after = zoomAt(before, 3, anchor, bounds);
    expect((anchor.x - after.x) / after.scale).toBeCloseTo((anchor.x - before.x) / before.scale, 8);
    expect((anchor.y - after.y) / after.scale).toBeCloseTo((anchor.y - before.y) / before.scale, 8);
  });

  test('stays between 0.2x and 8x', () => {
    const fit = { scale: 1, x: 0, y: 0 };
    expect(zoomAt(fit, 100, { x: 0, y: 0 }, bounds).scale).toBe(8);
    expect(zoomAt(fit, 0.001, { x: 0, y: 0 }, bounds).scale).toBe(0.2);
  });

  test('always lets a huge capture reach its actual pixels', () => {
    expect(zoomRange({ ...bounds, fit: 0.05 }).max).toBeCloseTo(20, 8);
  });
});

test('keepOnScreen leaves at least 64 px of the media in view on each side', () => {
  const far = keepOnScreen({ scale: 2, x: 9999, y: -9999 }, bounds);
  expect(far.x - bounds.width).toBe(viewport.width / 2 - 64);
  expect(far.y + bounds.height).toBe(-viewport.height / 2 + 64);
  const tiny = keepOnScreen({ scale: 0.2, x: 9999, y: 0 }, { ...bounds, width: 100, height: 100 });
  expect(tiny.x - 10).toBe(viewport.width / 2 - 20);
});

describe('boundsOf', () => {
  test('never enlarges a picture and fits a large one', () => {
    expect(boundsOf('image', { width: 200, height: 100 }, viewport)).toMatchObject({ width: 200, height: 100, fit: 1 });
    expect(boundsOf('image', { width: 2000, height: 1250 }, viewport)).toMatchObject({ width: 1000, height: 625, fit: 0.5 });
  });
  test('lays a small diagram out larger, because vectors stay sharp', () => {
    expect(boundsOf('diagram', { width: 200, height: 100 }, viewport).fit).toBe(2);
  });
});

describe('the lightbox', () => {
  test('opens at fit', () => {
    const state = run(...opened);
    expect(state).toMatchObject({ phase: 'open', index: 0, view: { scale: 1, x: 0, y: 0 } });
    expect(percentOf(state)).toBe(50);
  });

  test('double-click goes to actual pixels under the cursor, then back to fit', () => {
    const at = { x: 100, y: 50 };
    const zoomed = run(...opened, { type: 'doubleClick', at });
    expect(percentOf(zoomed)).toBe(100);
    expect(view(zoomed)).toMatchObject({ x: -100, y: -50 });
    expect(view(stepLightbox(zoomed, { type: 'doubleClick', at }))).toEqual({ scale: 1, x: 0, y: 0 });
  });

  test('double-click doubles media that already shows near its actual size', () => {
    const state = run(...opened.slice(0, 2), { type: 'natural', index: 0, size: { width: 800, height: 500 } }, { type: 'doubleClick', at: { x: 0, y: 0 } });
    expect(view(state).scale).toBe(2);
  });

  test('Escape resets the zoom before it closes', () => {
    const zoomed = run(...opened, { type: 'wheel', deltaY: -30, at: { x: 10, y: 10 } });
    expect(isMoved(view(zoomed))).toBe(true);
    const reset = stepLightbox(zoomed, { type: 'escape' });
    expect(reset).toMatchObject({ phase: 'open', view: { scale: 1, x: 0, y: 0 }, motion: 'follow' });
    expect(stepLightbox(reset, { type: 'escape' })).toBe(closedLightbox);
  });

  test('Escape also returns a panned view', () => {
    const panned = run(...opened, { type: 'pan', dx: 40, dy: 0 });
    expect(stepLightbox(panned, { type: 'escape' }).phase).toBe('open');
  });

  test('a drag follows the pointer from where it started', () => {
    const state = run(...opened, { type: 'grab', pointer: 7, x: 100, y: 100 }, { type: 'drag', pointer: 7, x: 130, y: 90 }, { type: 'drag', pointer: 7, x: 150, y: 80 });
    expect(view(state)).toEqual({ scale: 1, x: 50, y: -20 });
    expect(stepLightbox(state, { type: 'drag', pointer: 8, x: 0, y: 0 })).toBe(state);
    expect(stepLightbox(state, { type: 'release', pointer: 7 })).toMatchObject({ grab: null });
  });

  test('steps through the media, wraps, and starts each one at fit', () => {
    const next = run(...opened, { type: 'zoom', by: 'in', via: 'pointer' }, { type: 'go', offset: -1 });
    expect(next).toMatchObject({ index: 3, view: { scale: 1, x: 0, y: 0 }, natural: null });
    expect(stepLightbox(next, { type: 'go', offset: 1 })).toMatchObject({ index: 0 });
  });

  test('ignores a size that arrives for media no longer shown', () => {
    const state = run(...opened, { type: 'go', offset: 1 });
    expect(stepLightbox(state, { type: 'natural', index: 0, size: { width: 1, height: 1 } })).toBe(state);
  });

  test('keeps the view on screen when the window shrinks', () => {
    const state = run(...opened, { type: 'pan', dx: 900, dy: 0 }, { type: 'viewport', size: { width: 400, height: 300 } });
    expect(Math.abs(view(state).x)).toBeLessThanOrEqual(400);
  });

  test('a page keeps its own scrolling, so it does not zoom', () => {
    const page = run({ type: 'open', kinds: ['html'], index: 0 }, { type: 'viewport', size: viewport }, { type: 'zoom', by: 'in', via: 'pointer' }, { type: 'wheel', deltaY: -30, at: { x: 0, y: 0 } });
    expect(view(page).scale).toBe(1);
  });

  describe('arrow keys', () => {
    test('Shift+Arrow pans half the viewport', () => {
      const state = run({ type: 'open', kinds: ['diagram'], index: 0 }, { type: 'viewport', size: viewport }, { type: 'natural', index: 0, size: { width: 800, height: 600 } }, { type: 'arrow', key: 'ArrowRight', far: true });
      expect(view(state)).toMatchObject({ x: -500, y: 0 });
    });
    test('a plain arrow nudges a diagram or zoomed media', () => {
      const state = run(...opened, { type: 'zoom', by: 'in', via: 'pointer' }, { type: 'arrow', key: 'ArrowDown', far: false });
      expect(view(state).y).toBeCloseTo(-105, 5);
    });
    test('a plain arrow moves between pictures at fit', () => {
      expect(run(...opened, { type: 'arrow', key: 'ArrowRight', far: false })).toMatchObject({ index: 1 });
      expect(run(...opened, { type: 'arrow', key: 'ArrowUp', far: false })).toMatchObject({ index: 0 });
    });
  });

  test('keys act at once, and the pointer gets motion', () => {
    expect(run(...opened, { type: 'zoom', by: 'in', via: 'key' })).toMatchObject({ motion: 'follow' });
    expect(run(...opened, { type: 'zoom', by: 'in', via: 'pointer' })).toMatchObject({ motion: 'glide' });
    expect(run(...opened, { type: 'arrow', key: 'ArrowRight', far: true })).toMatchObject({ motion: 'follow' });
    expect(run(...opened, { type: 'close', via: 'key' })).toBe(closedLightbox);
    expect(viaOf({ detail: 0 })).toBe('key');
  });

  test('a failure lasts until the media changes or loads, and a late one is ignored', () => {
    const failed = run(...opened, { type: 'failed', index: 0 });
    expect(failed).toMatchObject({ isFailed: true });
    expect(run(...opened, { type: 'failed', index: 0 }, { type: 'go', offset: 1 }, { type: 'go', offset: -1 })).toMatchObject({ index: 0, isFailed: false });
    expect(stepLightbox(failed, { type: 'natural', index: 0, size: viewport })).toMatchObject({ isFailed: false });
    expect(run(...opened, { type: 'go', offset: 1 }, { type: 'failed', index: 0 })).toMatchObject({ isFailed: false });
  });

  test('closes once: input while it leaves does nothing, and landing ends it', () => {
    const closing = run(...opened, { type: 'close', via: 'pointer' });
    expect(closing.phase).toBe('closing');
    expect(stepLightbox(closing, { type: 'zoom', by: 'in', via: 'pointer' })).toBe(closing);
    expect(stepLightbox(closing, { type: 'close', via: 'pointer' })).toBe(closing);
    expect(stepLightbox(closing, { type: 'landed' })).toBe(closedLightbox);
  });
});
