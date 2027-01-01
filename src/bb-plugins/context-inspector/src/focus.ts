import { useEffect, useMemo, useReducer } from 'react';
// Relative, because this package does not list chip as a dependency and the workspace lockfile has another owner.
import { idleHover, stepHover, type HoverState } from '../../chip/motion.ts';
import type { FocusId } from './treemap';

/** One highlight shared by the share bar, map, temporal strip and ledger. */
export interface FocusState { hover: HoverState; hovered: FocusId | null; pinned: FocusId | null }
export type FocusEvent =
  | { type: 'enter'; id: FocusId }
  | { type: 'leave'; now: number }
  | { type: 'tick'; now: number }
  | { type: 'toggle'; id: FocusId }
  | { type: 'clear' };
export const initialFocus: FocusState = { hover: idleHover, hovered: null, pinned: null };

export function stepFocus(state: FocusState, event: FocusEvent): FocusState {
  switch (event.type) {
    case 'toggle': return { ...state, pinned: state.pinned === event.id ? null : event.id };
    case 'clear': return state.pinned === null ? state : { ...state, pinned: null };
    case 'enter': {
      const hover = stepHover(state.hover, event);
      return hover === state.hover && state.hovered === event.id ? state : { ...state, hover, hovered: event.id };
    }
    case 'leave':
    case 'tick': {
      const hover = stepHover(state.hover, event);
      return hover === state.hover ? state : { ...state, hover, hovered: hover.phase === 'idle' ? null : state.hovered };
    }
  }
}
/** A hover shows over a pin. */
export const focusedId = (state: FocusState) => state.hovered ?? state.pinned;

export interface Focus {
  active: FocusId | null;
  pinned: FocusId | null;
  source: 'hover' | 'pin' | null;
  /** Pointer and click handlers for any element that stands for a bucket. */
  bind(id: FocusId): { onPointerEnter(): void; onPointerLeave(): void; onClick(): void };
  clear(): void;
}
export function useFocus(initialPin: FocusId | null = null): Focus {
  const [state, dispatch] = useReducer(stepFocus, { ...initialFocus, pinned: initialPin });
  const { hover } = state;
  useEffect(() => {
    if (hover.phase !== 'leaving') return;
    const timer = setTimeout(() => dispatch({ type: 'tick', now: Math.max(hover.until, performance.now()) }), hover.until - performance.now());
    return () => clearTimeout(timer);
  }, [hover]);
  return useMemo(() => ({
    active: focusedId(state), pinned: state.pinned, source: state.hovered ? 'hover' : state.pinned ? 'pin' : null,
    bind: id => ({
      onPointerEnter: () => dispatch({ type: 'enter', id }),
      onPointerLeave: () => dispatch({ type: 'leave', now: performance.now() }),
      onClick: () => dispatch({ type: 'toggle', id }),
    }),
    clear: () => dispatch({ type: 'clear' }),
  }), [state]);
}
