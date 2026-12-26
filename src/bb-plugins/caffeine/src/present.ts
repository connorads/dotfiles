import type { CaffeineView, Details } from './domain.ts';
import { EXTEND_OPTIONS, longDuration, START_OPTIONS, untilLabel } from './format.ts';
import { rowId, type Screen } from './keys.ts';

/** How long pointer clicks are absorbed after async content or an external state change shifts rows. */
export const SHIFT_GUARD_MS = 400;
const TICK_BUFFER_MS = 50;

export function screenOf(
  view: CaffeineView | null,
  picker: boolean,
  stuck: boolean,
  readError: string | null = null,
): Screen {
  if (!view) return readError ? { kind: 'unknown' } : { kind: 'unsupported' };
  if (view.kind === 'unsupported') return { kind: 'unsupported' };
  if (view.kind === 'off') return picker ? { kind: 'lid-picker' } : { kind: 'off', stuck };
  if (view.kind === 'on') return { kind: 'on', timed: view.deadline !== null, stuck };
  if (view.kind === 'agents') return { kind: 'agents', stuck };
  return { kind: 'lid' };
}

/** Where focus lands when a screen opens: the likeliest next key, even when a stuck-flag alert sits above it. */
export function initialRow(screen: Screen): string | null {
  switch (screen.kind) {
    case 'off': return rowId({ kind: 'start', secs: 0 });
    case 'lid-picker': return rowId({ kind: 'startLid', secs: START_OPTIONS[0] });
    case 'on': return screen.timed ? rowId({ kind: 'extend', add: EXTEND_OPTIONS[0] }) : 'off';
    case 'lid': return rowId({ kind: 'extend', add: EXTEND_OPTIONS[0] });
    case 'agents': return 'off';
    case 'unknown': return 'retry';
    case 'unsupported': return null;
  }
}

/** Status tag in the header; omitted for ON (time left or Indefinitely proves it) and the lid picker. */
export function headerTag(view: CaffeineView | null, screen: Screen, readError: string | null): string | undefined {
  if (!view) return readError ? 'UNKNOWN' : '…';
  if (view.kind === 'unsupported') return 'UNAVAILABLE';
  if (screen.kind === 'lid-picker') return undefined;
  if (view.kind === 'off') return 'OFF';
  if (view.kind === 'lid') return 'ON-LID';
  if (view.kind === 'agents') return 'WHILE AGENTS RUN';
  return undefined;
}

/**
 * Quiet status line shown below the rows while OFF reads the sleep flag.
 * Sits below the rows so loading healthy details never shifts targets under the pointer,
 * and omits failed reads because the error status line already reports them.
 */
export function offCheckingNote(view: CaffeineView | null, details: Details | null, detailsError: string | null): string | null {
  if (view?.kind !== 'off' || details !== null || detailsError !== null) return null;
  return 'Checking whether this Mac can sleep…';
}

/** Supporting line for normal keep-awake: claims lid sleep only when the sleep flag is known clear. */
export function onSupportingLine(flagUnknown: boolean, stuck: boolean): string {
  return flagUnknown || stuck
    ? 'Displays still sleep.'
    : 'Displays still sleep, and closing the lid sleeps the Mac.';
}

/** Whether the single merged stuck-flag recovery block renders directly under the header. */
export function showRecovery(view: CaffeineView | null, screen: Screen, stuck: boolean): boolean {
  if (!stuck || !view) return false;
  if (screen.kind === 'lid-picker') return false;
  return view.kind === 'off' || view.kind === 'on' || view.kind === 'agents';
}

/** Auto-clear reassurance inside the stuck-flag block; hidden once a clear attempt fails. */
export function recoveryPromise(clearFailed: boolean): string | null {
  return clearFailed ? null : 'Clears within 5 min.';
}

/** Lead figure, optional end time and accessible meter text for a timed or indefinite session. */
export function timedLead(deadline: number | null, now: number): { value: string; until: string | null; meterText: string } {
  if (deadline === null) return { value: 'Indefinitely', until: null, meterText: 'Indefinitely' };
  if (deadline - now < 1_000) return { value: 'Ending now', until: null, meterText: 'Ending now' };
  const left = `${longDuration((deadline - now) / 1000)} left`;
  return { value: left, until: untilLabel(deadline, now), meterText: left };
}

/** Error line shown in the status region; stale state reads still surface even when an older view is on screen. */
export function shownErrorMessage(
  failure: string | null,
  detailsError: string | null,
  readError: string | null,
  hasView: boolean,
): string | null {
  if (failure) return failure;
  if (detailsError) return `Could not read the sleep flag, power and running agents: ${detailsError}`;
  if (!readError) return null;
  return hasView ? `State may be out of date: ${readError}` : readError;
}

/** Split inline backtick segments so commands and paths render inside <code> without literal backticks. */
export function splitCodeSpans(text: string): Array<{ text: string; code: boolean }> {
  const parts: Array<{ text: string; code: boolean }> = [];
  let cursor = 0;
  for (const match of text.matchAll(/`([^`]+)`/g)) {
    const start = match.index ?? 0;
    if (start > cursor) parts.push({ text: text.slice(cursor, start), code: false });
    parts.push({ text: match[1], code: true });
    cursor = start + match[0].length;
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), code: false });
  return parts;
}

/** Delay in ms until the popover's displayed time or countdown next changes; null when nothing ticks. */
export function tickDelayMs(view: CaffeineView | null, now: number): number | null {
  if (!view || view.kind === 'unsupported') return null;
  if (view.kind === 'off') {
    const intoMinute = ((now % 60_000) + 60_000) % 60_000;
    return (60_000 - intoMinute) + TICK_BUFFER_MS;
  }
  const target = view.kind === 'agents' ? view.graceUntil : view.deadline;
  if (target === null) return null;
  const remaining = target - now;
  if (remaining <= 0) return null;
  if (remaining <= 61_000) return 1_000;
  return (((remaining - 1) % 60_000) + 1) + TICK_BUFFER_MS;
}

export interface FocusScope {
  contains(node: unknown): boolean;
  querySelector(selector: string): unknown;
}

function rowSelector(id: string): string {
  const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(id)
    : id.replace(/["\\]/g, '\\$&');
  return `[data-row="${escaped}"]`;
}

/**
 * True only when focus dropped off a row that unmounted (for example after clearing a stuck flag).
 * Clicking blank panel space or tabbing out while the last focused row is still mounted returns false,
 * so focus never snaps back to another row behind the user's back.
 */
export function needsRowFocus(
  dialog: FocusScope | null,
  active: unknown,
  lastRow: string | null,
): boolean {
  if (!dialog || !lastRow) return false;
  const insideControl = Boolean(active) && active !== dialog && dialog.contains(active);
  if (insideControl) return false;
  return !dialog.querySelector(rowSelector(lastRow));
}

/** Row to focus after a mounted row disappears: prefer the last main row used on this screen. */
export function recoveryTarget(
  dialog: FocusScope | null,
  lastMainRow: string | null,
  fallback: string | null,
): string | null {
  if (dialog && lastMainRow && dialog.querySelector(rowSelector(lastMainRow))) return lastMainRow;
  return fallback;
}

export interface LayoutSnapshot {
  screenKey: string;
  aboveKey: string;
  top: number | null;
}

/**
 * True when async content or an external screen change moved rows under the pointer.
 * Initial mount and deliberate in-popover navigation (opening or leaving the lid picker) stay unguarded.
 */
export function shouldGuardLayout(
  prev: LayoutSnapshot,
  next: LayoutSnapshot,
  userNavigated: boolean,
): boolean {
  if (!prev.screenKey) return false;
  if (prev.screenKey !== next.screenKey) return !userNavigated;
  const moved = prev.top !== null && next.top !== null && Math.abs(next.top - prev.top) >= 2;
  return moved || prev.aboveKey !== next.aboveKey;
}

/** Ignore pointer clicks that land right after async content shifts the rows; keyboard stays instant. */
export function pointerGuarded(detail: number, now: number, shiftedAt: number): boolean {
  return detail > 0 && now - shiftedAt < SHIFT_GUARD_MS;
}
