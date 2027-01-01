import { useLayoutEffect, useState, useSyncExternalStore, type RefObject } from 'react';
import type { Focus } from './focus';
import { bucketInfo, type SegmentId } from './taxonomy';
import type { FocusId } from './treemap';

type ColourUse = 'fill' | 'mark' | 'icon';
export function colour(id: SegmentId, use: ColourUse): string {
  const [light, dark] = bucketInfo[id].colour[use];
  return `light-dark(${light}, ${dark})`;
}

/** Whether the highlighted id covers `id`, where `small` covers every folded bucket and the other way round. */
export function covers(active: FocusId | null, id: FocusId, folded: readonly SegmentId[]): boolean {
  if (active === null) return false;
  return active === id || (active === 'small' && id !== 'small' && folded.includes(id)) || (id === 'small' && active !== 'small' && folded.includes(active));
}
/** Attributes the stylesheet uses to highlight one bucket and dim the rest. */
export function focusState(focus: Focus | null, id: FocusId, folded: readonly SegmentId[]) {
  if (!focus?.active) return {};
  return covers(focus.active, id, folded) ? { 'data-focus': '' } : { 'data-dim': focus.source ?? undefined };
}

/** The element's content width. `fallback` holds until layout, and wherever ResizeObserver is missing. */
export function useWidth(element: RefObject<HTMLElement | null>, fallback: number): number {
  const [width, setWidth] = useState(fallback);
  useLayoutEffect(() => {
    const node = element.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const measure = () => { if (node.clientWidth > 0) setWidth(node.clientWidth); };
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    measure();
    return () => observer.disconnect();
  }, [element]);
  return width;
}

/** The same query as the stylesheet's touch sizes: a finger, or a window as narrow as a phone. */
const compactQuery = '(pointer: coarse), (max-width: 640px)';
const compactList = () => typeof window.matchMedia === 'function' ? window.matchMedia(compactQuery) : null;
function watchCompact(changed: () => void) {
  const list = compactList();
  list?.addEventListener('change', changed);
  return () => list?.removeEventListener('change', changed);
}
export const useCompact = () => useSyncExternalStore(watchCompact, () => compactList()?.matches ?? false, () => false);
