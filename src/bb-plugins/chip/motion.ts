/**
 * Motion and anti-flicker helpers. All are pure or hold only their own state: the caller passes the time in
 * milliseconds from one monotonic clock, such as `performance.now()`, and owns the timers.
 */

/** Whether the user asked for less motion. Read it when motion starts, not once at load. */
export function prefersReducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/* Hover */

/** Hover over a trigger and the card it opens. The card stays open in every phase but `idle`. */
export type HoverState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'active' }
  /** The pointer left both. A `tick` at or after `until` ends the hover. */
  | { readonly phase: 'leaving'; readonly until: number };

export type HoverEvent =
  | { type: 'enter' }
  | { type: 'leave'; now: number }
  | { type: 'tick'; now: number }
  /** Escape, a press or an unmount: ends the hover without the grace. */
  | { type: 'dismiss' };

export const idleHover: HoverState = { phase: 'idle' };

/** Long enough to cross the gap between a trigger and its card, too short to notice on a real leave. */
export const hoverLeaveGraceMs = 115;

/** Send both elements' enter and leave here. An event that does not apply returns the same state. */
export function stepHover(state: HoverState, event: HoverEvent, graceMs = hoverLeaveGraceMs): HoverState {
  switch (event.type) {
    case 'enter': return state.phase === 'active' ? state : { phase: 'active' };
    case 'leave': return state.phase === 'active' ? { phase: 'leaving', until: event.now + graceMs } : state;
    case 'tick': return state.phase === 'leaving' && event.now >= state.until ? idleHover : state;
    case 'dismiss': return idleHover;
  }
}

/* Held values */

/** A value that shows changes late. Call `tick` at `dueAt` to show the one that waits. */
export interface HeldValue<T> {
  readonly shown: T;
  /** When the waiting value may show, or null when none waits. */
  readonly dueAt: number | null;
  /** Shows the waiting value if it is due. Returns what shows. */
  tick(now: number): T;
}

export interface SteadyStatus<T> extends HeldValue<T> {
  /** Reports the current status. Returns what shows. */
  see(status: T, now: number): T;
}

export type SteadyStatusOptions<T> = {
  /** How long a new status must hold before it shows. */
  settleMs?: number;
  /** The least time a status stays once shown. */
  dwellMs?: number;
  /** Statuses that read the same to the user. They replace each other at once. */
  same?: (a: T, b: T) => boolean;
  /** A status the user must act on. It shows and leaves at once. */
  urgent?: (status: T) => boolean;
};

/** A status line that does not flap: a change that turns back before it settles never shows. */
export function createSteadyStatus<T>(initial: T, now: number,
  { settleMs = 250, dwellMs = 500, same = Object.is, urgent = () => false }: SteadyStatusOptions<T> = {}): SteadyStatus<T> {
  let state: { shown: T; since: number; waiting: { next: T; first: number } | null } = { shown: initial, since: now, waiting: null };
  const dueAt = () => state.waiting && Math.max(state.waiting.first + settleMs, state.since + dwellMs);
  const tick = (at: number) => {
    const due = dueAt();
    if (state.waiting && due !== null && at >= due) state = { shown: state.waiting.next, since: at, waiting: null };
    return state.shown;
  };
  return {
    get shown() { return state.shown; },
    get dueAt() { return dueAt(); },
    tick,
    see(status, at) {
      if (same(state.shown, status)) state = { ...state, shown: status, waiting: null };
      else if (urgent(status) || urgent(state.shown)) state = { shown: status, since: at, waiting: null };
      else {
        const first = state.waiting && same(state.waiting.next, status) ? state.waiting.first : at;
        state = { ...state, waiting: { next: status, first } };
      }
      return tick(at);
    },
  };
}

export interface DropHysteresis extends HeldValue<number> {
  /** Reports the current count. `busy` says whether more work may start; by default, whether any is left. */
  see(count: number, now: number, busy?: boolean): number;
}

/**
 * A count of running work that rises at once and falls late, so one task ending as the next starts shows no dip.
 * The hold counts from the first drop, so a count that keeps moving below the one shown cannot extend it.
 */
export function createDropHysteresis(initial: number, { busyMs = 1000, idleMs = 350 } = {}): DropHysteresis {
  let state: { shown: number; drop: { next: number; first: number; busy: boolean } | null } = { shown: initial, drop: null };
  const dueAt = () => state.drop && state.drop.first + (state.drop.busy ? busyMs : idleMs);
  const tick = (at: number) => {
    const due = dueAt();
    if (state.drop && due !== null && at >= due) state = { shown: state.drop.next, drop: null };
    return state.shown;
  };
  return {
    get shown() { return state.shown; },
    get dueAt() { return dueAt(); },
    tick,
    see(count, at, busy = count > 0) {
      state = count >= state.shown ? { shown: count, drop: null }
        : { ...state, drop: { next: count, first: state.drop?.first ?? at, busy } };
      return tick(at);
    },
  };
}

/* Rolling numbers */

/** Turns the duration into the spring's own time: less than a thousandth of the way is left at the end. */
const springRest = 9.25;

/** A critically damped spring from 0 to 1, in closed form: no overshoot, and exactly 1 from `durationMs` on. */
export function springProgress(elapsedMs: number, durationMs: number): number {
  if (durationMs <= 0 || elapsedMs >= durationMs) return 1;
  if (!(elapsedMs > 0)) return 0;
  const t = (springRest * elapsedMs) / durationMs;
  return 1 - (1 + t) * Math.exp(-t);
}

export type RollingDigit = {
  /** 0 is ones, 1 is tens. Use it as the key, so a digit keeps its box through a carry. */
  place: number;
  /** The digit it comes to rest on. */
  digit: number;
  /** Position in a strip of the digits 0 to 9 three times over. At rest it is 10 + `digit`. */
  offset: number;
};

export type RollingNumberFrame = {
  /** The new number. Put it in one visually hidden node, and hide the digits from screen readers. */
  text: string;
  /** Most significant first. */
  digits: RollingDigit[];
  /** The width to clip the digits to, right-aligned, in `ch` of tabular figures. */
  widthCh: number;
  /** Nothing moves any more: draw plain digits and stop the frame loop. */
  settled: boolean;
};

/** A whole number at rest. */
function atRest(value: number): RollingNumberFrame {
  const text = String(Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(Number.isNaN(value) ? 0 : value))));
  const digits = Array.from(text, (character, index) => {
    const digit = Number(character);
    return { place: text.length - 1 - index, digit, offset: 10 + digit };
  });
  return { text, digits, widthCh: text.length, settled: true };
}

/**
 * One frame of an odometer rolling from one whole number to another. A rising number rolls up through 9 to 0, and
 * a falling one back. Reduced motion gives the last frame at once.
 *
 * When `to` changes mid-roll, pass the last frame as `from` and count `elapsedMs` from the change. The roll goes on
 * from where the digits and the width are, and each digit takes its shorter way.
 */
export function rollingNumber({ from, to, elapsedMs, durationMs = 280, reduced = prefersReducedMotion() }: {
  from: number | RollingNumberFrame; to: number; elapsedMs: number; durationMs?: number; reduced?: boolean;
}): RollingNumberFrame {
  const start = typeof from === 'number' ? atRest(from) : from;
  const end = atRest(to);
  const progress = reduced || (start.settled && start.text === end.text) ? 1 : springProgress(elapsedMs, durationMs);
  if (progress === 1) return end;
  const rising = Number(end.text) > Number(start.text);
  const places = Math.max(start.digits.length, end.digits.length);
  const digits = Array.from({ length: places }, (_, index) => {
    const place = places - 1 - index;
    const digit = end.digits.at(-1 - place)?.digit ?? 0;
    const position = (start.digits.at(-1 - place)?.offset ?? 10) % 10;
    const up = (digit - position + 10) % 10;
    const goesUp = up === 0 || (start.settled ? rising : up <= 5);
    return { place, digit, offset: 10 + position + (goesUp ? up : up - 10) * progress };
  });
  return { text: end.text, digits, widthCh: start.widthCh + (end.widthCh - start.widthCh) * progress, settled: false };
}
