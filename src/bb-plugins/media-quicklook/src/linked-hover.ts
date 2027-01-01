/** Lights up a tile and its panel row together, so the eye finds one from the other. */
import { useSyncExternalStore, type PointerEvent } from 'react';

let current: string | null = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
function point(id: string | null) {
  if (id === current) return;
  current = id;
  listeners.forEach(listener => listener());
}

export function useLinkedHover(id: string) {
  const linked = useSyncExternalStore(subscribe, () => current === id);
  return {
    'data-linked': linked || undefined,
    // A tap also enters, and would leave the tile lit.
    onPointerEnter: ({ pointerType }: PointerEvent) => { if (pointerType !== 'touch') point(id); },
    onPointerLeave: () => { if (current === id) point(null); },
  };
}
