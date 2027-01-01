// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GraphNode } from '../../contracts.ts';
import { LocalGraph } from './LocalGraph.tsx';

const node = (id: string, hop: number): GraphNode => ({
  id,
  label: id,
  relPath: `notes/${id}.md`,
  absolutePath: `/synthetic/vault/notes/${id}.md`,
  noteType: null,
  degree: 1,
  hop,
  exists: true,
});

function setup() {
  const onClose = vi.fn();
  const { container } = render(
    <LocalGraph
      nodes={[node('alpha', 0), node('beta', 1)]}
      edges={[{ source: 'alpha', target: 'beta' }]}
      hops={1}
      onChangeHops={() => {}}
      onSelectNode={() => {}}
      onClose={onClose}
    />,
  );
  const svg = container.querySelector('svg')!;
  const drawing = container.querySelector<SVGGElement>('[data-graph-view]')!;
  /** The view as numbers: x, y and scale. */
  const view = () => (drawing.style.transform.match(/-?[\d.]+(?:e-?\d+)?/g) ?? []).map(Number);
  return { svg, view, onClose };
}

const wheel = (target: Element, init: WheelEventInit) => {
  const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...init });
  fireEvent(target, event);
  return event;
};

// jsdom has no PointerEvent.
class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
  }
}

let now = 0;
beforeEach(() => {
  vi.stubGlobal('PointerEvent', TestPointerEvent);
  now = 10_000;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 580, 300));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('LocalGraph zoom', () => {
  it('zooms with the wheel around the cursor and keeps the page still', () => {
    const { svg, view } = setup();
    const event = wheel(svg, { deltaY: -30, clientX: 100, clientY: 50 });
    const [x = 0, y = 0, scale = 0] = view();
    expect(event.defaultPrevented).toBe(true);
    expect(scale).toBeGreaterThan(1);
    expect((100 - x) / scale).toBeCloseTo(100);
    expect((50 - y) / scale).toBeCloseTo(50);
  });

  it('stops at 0.2x and 8x', () => {
    const { svg, view } = setup();
    for (let i = 0; i < 20; i += 1) wheel(svg, { deltaY: -100, clientX: 290, clientY: 150 });
    expect(view()[2]).toBe(8);
    for (let i = 0; i < 40; i += 1) wheel(svg, { deltaY: 100, clientX: 290, clientY: 150 });
    expect(view()[2]).toBe(0.2);
  });

  it('lets a page scroll that runs over the graph carry on, but always takes a pinch', () => {
    const { svg, view } = setup();
    wheel(document.body, { deltaY: 40 });
    now += 50;
    expect(wheel(svg, { deltaY: 40 }).defaultPrevented).toBe(false);
    expect(view()).toEqual([0, 0, 1]);
    expect(wheel(svg, { deltaY: -4, ctrlKey: true }).defaultPrevented).toBe(true);

    now += 400;
    expect(wheel(svg, { deltaY: 40 }).defaultPrevented).toBe(true);
  });

  it('resets on a double-click', () => {
    const { svg, view } = setup();
    wheel(svg, { deltaY: -30, clientX: 100, clientY: 50 });
    fireEvent.doubleClick(svg);
    expect(view()).toEqual([0, 0, 1]);
  });

  it('pans with Shift+Arrow while focused, and leaves bare arrows alone', () => {
    const { svg, view } = setup();
    svg.focus();
    expect(fireEvent.keyDown(svg, { key: 'ArrowRight' })).toBe(true);
    expect(view()).toEqual([0, 0, 1]);
    expect(fireEvent.keyDown(svg, { key: 'ArrowRight', shiftKey: true })).toBe(false);
    expect(view()).toEqual([-87, 0, 1]);
    fireEvent.keyDown(svg, { key: 'ArrowUp', shiftKey: true });
    expect(view()).toEqual([-87, 45, 1]);
  });

  it('pans by dragging the background', () => {
    const { svg, view } = setup();
    fireEvent.pointerDown(svg, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(svg, { pointerId: 1, clientX: 130, clientY: 80 });
    fireEvent.pointerUp(svg, { pointerId: 1 });
    fireEvent.pointerMove(svg, { pointerId: 1, clientX: 300, clientY: 300 });
    expect(view()).toEqual([30, -20, 1]);
  });

  it('unzooms on the first Escape and closes on the second', () => {
    const { svg, view, onClose } = setup();
    svg.focus();
    wheel(svg, { deltaY: -30, clientX: 100, clientY: 50 });
    expect(fireEvent.keyDown(svg, { key: 'Escape' })).toBe(false);
    expect(view()).toEqual([0, 0, 1]);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(svg, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('unzooms under the pointer without focus, but not while someone types', () => {
    const { svg, view, onClose } = setup();
    const composer = document.body.appendChild(document.createElement('textarea'));
    fireEvent.pointerEnter(svg);
    wheel(svg, { deltaY: -30, clientX: 100, clientY: 50 });

    composer.focus();
    expect(fireEvent.keyDown(composer, { key: 'Escape' })).toBe(true);
    expect(view()[2]).toBeGreaterThan(1);

    composer.blur();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(view()).toEqual([0, 0, 1]);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    composer.remove();
  });

  it('offers the same steps as buttons', () => {
    const { view } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(view()[2]).toBe(1.25);
    fireEvent.click(screen.getByRole('button', { name: 'Reset zoom' }));
    expect(view()).toEqual([0, 0, 1]);
  });
});
