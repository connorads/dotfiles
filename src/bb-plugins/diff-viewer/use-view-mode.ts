import { useCallback, useEffect, useLayoutEffect, useState, type RefObject } from 'react';
import type { DiffViewMode } from '@get-bb/plugin-sdk/app';
import { effectiveView, measureWidth, settleWidth, unmeasured } from './src/split-width.ts';
import type { Store } from './src/store.ts';

export const viewKey = 'bb-diff-viewer:view';

/** The view the panel has room to draw, from the one the reader chose. Only `flip` changes the saved choice. */
export function useViewMode(bodyRef: RefObject<HTMLElement | null>, store: Store) {
  const [chosen, setChosen] = useState<DiffViewMode>(() => store.get(viewKey) === 'split' ? 'split' : 'unified');
  const [width, setWidth] = useState(unmeasured);
  // Before the first paint, so a narrow panel never draws a split diff it then replaces.
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    const measure = () => setWidth(state => measureWidth(state, body.getBoundingClientRect().width, performance.now()));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    return () => observer.disconnect();
  }, [bodyRef]);
  useEffect(() => {
    if (width.dueAt === null) return;
    // Rounded up: a timer that fires early would find nothing due and never run again.
    const timer = setTimeout(() => setWidth(state => settleWidth(state, performance.now())), Math.ceil(width.dueAt - performance.now()) + 1);
    return () => clearTimeout(timer);
  }, [width]);
  const flip = useCallback(() => {
    const next = chosen === 'split' ? 'unified' : 'split';
    store.set(viewKey, next);
    setChosen(next);
  }, [chosen, store]);
  return { shown: effectiveView(chosen, width.band), compact: width.band === 'compact', flip };
}
