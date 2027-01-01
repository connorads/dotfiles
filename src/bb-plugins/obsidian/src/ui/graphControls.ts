import { useEffect, useRef, type RefObject } from 'react';
import { wheelZoomFactor, type Point } from './graphView.ts';

/** A pause this long ends one wheel gesture and starts the next. */
const WHEEL_GESTURE_GAP_MS = 200;

/** Every graph taking keys, so that the pointer over one never takes them from another that has focus. */
const scopes = new Set<Element>();

export interface GraphControls {
  /** False while there is nothing to move, which leaves the wheel and every key to the page. */
  enabled: boolean;
  onZoom: (factor: number, client: Point) => void;
  /** Returns false for a key that does not pan. */
  onPanKey: (key: string) => boolean;
  /** `focused` is false when only the pointer is over the graph. Returns false to leave Escape to whatever is behind. */
  onEscape: (focused: boolean) => boolean;
}

function isTyping(doc: Document): boolean {
  const active = doc.activeElement;
  return active instanceof HTMLElement && (active.isContentEditable || active.matches('input, textarea, select'));
}

/**
 * Wheel zoom on the surface, and Shift+Arrow and Escape while the scope has focus or the pointer is on the surface.
 *
 * A page scroll that carries the pointer onto the graph keeps scrolling the page. Pointer-only keys never act while
 * someone types, has text selected or has focus in another graph.
 */
export function useGraphControls(
  surfaceRef: RefObject<HTMLElement | SVGElement | null>,
  scopeRef: RefObject<Element | null>,
  controls: GraphControls,
): void {
  const { enabled } = controls;
  const latest = useRef(controls);
  useEffect(() => {
    latest.current = controls;
  });

  useEffect(() => {
    const surface = surfaceRef.current;
    const scope = scopeRef.current;
    if (!enabled || !surface || !scope) return;
    const doc = surface.ownerDocument;
    const view = doc.defaultView;
    if (!view) return;
    const listeners = new AbortController();
    const { signal } = listeners;
    let hovered = surface.matches(':hover');
    let pageScrolledAt = -Infinity;

    const onPageWheel = (event: WheelEvent) => {
      if (event.target instanceof Node && surface.contains(event.target)) return;
      pageScrolledAt = performance.now();
    };

    const onWheel = (event: Event) => {
      if (!(event instanceof WheelEvent)) return;
      const isPinch = event.ctrlKey || event.metaKey;
      if (!isPinch && performance.now() - pageScrolledAt < WHEEL_GESTURE_GAP_MS) {
        pageScrolledAt = performance.now();
        return;
      }
      if (event.deltaY === 0) return;
      event.preventDefault();
      latest.current.onZoom(wheelZoomFactor(event), { x: event.clientX, y: event.clientY });
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const focused = scope.contains(doc.activeElement);
      const selecting = doc.getSelection()?.isCollapsed === false;
      const focusedElsewhere = [...scopes].some(other => other.contains(doc.activeElement));
      if (!focused && (!hovered || focusedElsewhere || selecting || isTyping(doc))) return;

      const handled =
        event.key === 'Escape'
          ? latest.current.onEscape(focused)
          : event.shiftKey && latest.current.onPanKey(event.key);
      if (!handled) return;
      event.preventDefault();
      event.stopPropagation();
    };

    scopes.add(scope);
    // React listens for wheel passively, which cannot stop the page from scrolling.
    surface.addEventListener('wheel', onWheel, { passive: false, signal });
    surface.addEventListener('pointerenter', () => { hovered = true; }, { signal });
    surface.addEventListener('pointerleave', () => { hovered = false; }, { signal });
    view.addEventListener('wheel', onPageWheel, { passive: true, capture: true, signal });
    view.addEventListener('keydown', onKeyDown, { capture: true, signal });
    return () => {
      scopes.delete(scope);
      listeners.abort();
    };
  }, [enabled, surfaceRef, scopeRef]);
}
