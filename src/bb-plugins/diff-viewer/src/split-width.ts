// Pure: whether the panel is wide enough for split view. It decides what is drawn, never what is saved.
import type { DiffViewMode } from '@get-bb/plugin-sdk/app';

/** Below this, each half of a split diff is too narrow to read. */
export const splitMinWidth = 680;
/** Extra width needed to leave compact, so sub-pixel layout changes cannot flip the view back and forth. */
export const splitHysteresis = 2;
/** How long the width holds still before the view follows it, so a drag redraws the diffs once. */
export const resizeSettleMs = 150;

export type WidthBand = 'wide' | 'compact';
export interface SplitWidth {
  readonly band: WidthBand;
  /** The band the latest width asks for; null before the first measurement. */
  readonly next: WidthBand | null;
  /** When `next` replaces `band`; null when they agree. */
  readonly dueAt: number | null;
}
export const unmeasured: SplitWidth = { band: 'wide', next: null, dueAt: null };

/** A width that is not positive comes from a hidden panel and changes nothing. */
export function measureWidth(state: SplitWidth, width: number, now: number): SplitWidth {
  if (!(width > 0)) return state;
  const wideFrom = splitMinWidth + (state.next !== null && state.band === 'compact' ? splitHysteresis : 0);
  const next = width >= wideFrom ? 'wide' : 'compact';
  if (state.next === null) return { band: next, next, dueAt: null };
  return { band: state.band, next, dueAt: next === state.band ? null : now + resizeSettleMs };
}

export function settleWidth(state: SplitWidth, now: number): SplitWidth {
  if (state.dueAt === null || state.next === null || now < state.dueAt) return state;
  return { band: state.next, next: state.next, dueAt: null };
}

export const effectiveView = (preferred: DiffViewMode, band: WidthBand): DiffViewMode => band === 'compact' ? 'unified' : preferred;
