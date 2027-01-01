import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  createDropHysteresis, createSteadyStatus, idleHover, prefersReducedMotion, rollingNumber, springProgress, stepHover,
  type HoverState, type RollingNumberFrame,
} from './motion.ts';

afterEach(() => vi.unstubAllGlobals());

describe('stepHover', () => {
  const active: HoverState = { phase: 'active' };
  const leaving: HoverState = { phase: 'leaving', until: 1115 };

  test('leaving holds for 115 ms, then goes idle', () => {
    expect(stepHover(idleHover, { type: 'enter' })).toEqual(active);
    expect(stepHover(active, { type: 'leave', now: 1000 })).toEqual(leaving);
    expect(stepHover(leaving, { type: 'tick', now: 1114 })).toBe(leaving);
    expect(stepHover(leaving, { type: 'tick', now: 1115 })).toEqual(idleHover);
  });

  test('crossing the gap between a trigger and its card keeps the hover, and the old timer does nothing', () => {
    const crossed = stepHover(leaving, { type: 'enter' });
    expect(crossed).toEqual(active);
    expect(stepHover(crossed, { type: 'tick', now: 1115 })).toBe(crossed);
  });

  test('a second leave does not extend the grace', () => {
    expect(stepHover(leaving, { type: 'leave', now: 1100 })).toBe(leaving);
  });

  test('dismiss ends it at once from any phase', () => {
    for (const state of [idleHover, active, leaving]) expect(stepHover(state, { type: 'dismiss' })).toBe(idleHover);
  });

  test('events that do not apply return the same state', () => {
    expect(stepHover(idleHover, { type: 'leave', now: 5 })).toBe(idleHover);
    expect(stepHover(idleHover, { type: 'tick', now: 5 })).toBe(idleHover);
    expect(stepHover(active, { type: 'enter' })).toBe(active);
  });

  test('takes another grace', () => {
    expect(stepHover(active, { type: 'leave', now: 0 }, 300)).toEqual({ phase: 'leaving', until: 300 });
  });
});

describe('createSteadyStatus', () => {
  test('a change that turns back within the settle time never shows', () => {
    const status = createSteadyStatus('Working', 0);
    expect(status.see('Thinking', 1000)).toBe('Working');
    expect(status.see('Working', 1030)).toBe('Working');
    expect(status.dueAt).toBeNull();
    expect(status.tick(5000)).toBe('Working');
  });

  test('a change shows once it has held for 250 ms', () => {
    const status = createSteadyStatus('Working', 0);
    status.see('Thinking', 1000);
    expect(status.dueAt).toBe(1250);
    expect(status.see('Thinking', 1200)).toBe('Working');
    expect(status.tick(1249)).toBe('Working');
    expect(status.tick(1250)).toBe('Thinking');
    expect(status.dueAt).toBeNull();
  });

  test('what shows stays at least 500 ms', () => {
    const status = createSteadyStatus('Working', 0);
    status.see('Thinking', 100);
    expect(status.dueAt).toBe(500);
    expect(status.tick(499)).toBe('Working');
    expect(status.tick(500)).toBe('Thinking');
  });

  test('a different change restarts the settle time', () => {
    const status = createSteadyStatus('Working', 0);
    status.see('Thinking', 1000);
    status.see('Reading', 1200);
    expect(status.dueAt).toBe(1450);
    expect(status.see('Reading', 1450)).toBe('Reading');
  });

  test('an urgent status shows at once and leaves at once', () => {
    const status = createSteadyStatus('Working', 0, { urgent: value => value === 'Needs you' });
    expect(status.see('Needs you', 10)).toBe('Needs you');
    expect(status.see('Working', 20)).toBe('Working');
  });

  test('statuses that read the same update in place', () => {
    const status = createSteadyStatus({ label: 'Working', run: 1 }, 0, { same: (a, b) => a.label === b.label });
    expect(status.see({ label: 'Working', run: 2 }, 10)).toEqual({ label: 'Working', run: 2 });
    expect(status.dueAt).toBeNull();
  });
});

describe('createDropHysteresis', () => {
  test('a rise shows at once', () => {
    const count = createDropHysteresis(1);
    expect(count.see(3, 0)).toBe(3);
    expect(count.dueAt).toBeNull();
  });

  test('a drop to a count still busy waits 1000 ms', () => {
    const count = createDropHysteresis(3);
    expect(count.see(2, 100)).toBe(3);
    expect(count.dueAt).toBe(1100);
    expect(count.tick(1099)).toBe(3);
    expect(count.tick(1100)).toBe(2);
  });

  test('a drop to idle waits 350 ms', () => {
    const count = createDropHysteresis(3);
    expect(count.see(0, 100)).toBe(3);
    expect(count.tick(449)).toBe(3);
    expect(count.tick(450)).toBe(0);
  });

  test('one task ending as the next starts never shows a dip', () => {
    const count = createDropHysteresis(2);
    count.see(1, 100);
    expect(count.see(2, 160)).toBe(2);
    expect(count.dueAt).toBeNull();
  });

  test('a count moving below what shows cannot hold it for ever', () => {
    const count = createDropHysteresis(5);
    count.see(4, 0);
    count.see(3, 600);
    expect(count.dueAt).toBe(1000);
    expect(count.see(4, 1000)).toBe(4);
  });

  test('the caller can say whether the work is still busy', () => {
    const count = createDropHysteresis(3);
    expect(count.see(0, 0, true)).toBe(3);
    expect(count.dueAt).toBe(1000);
    // The run ended: the shorter hold counts from the first drop.
    expect(count.see(0, 400, false)).toBe(0);
  });
});

describe('prefersReducedMotion', () => {
  test('follows the media query, and is false where there is none', () => {
    expect(prefersReducedMotion()).toBe(false);
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(prefers-reduced-motion: reduce)' }));
    expect(prefersReducedMotion()).toBe(true);
  });
});

describe('springProgress', () => {
  test('runs from 0 to exactly 1 without overshoot', () => {
    expect(springProgress(0, 300)).toBe(0);
    expect(springProgress(-5, 300)).toBe(0);
    let last = 0;
    for (let ms = 10; ms < 300; ms += 10) {
      const now = springProgress(ms, 300);
      expect(now).toBeGreaterThan(last);
      expect(now).toBeLessThan(1);
      last = now;
    }
    // At rest exactly on time, from a place too close for the last step to show.
    expect(springProgress(299, 300)).toBeGreaterThan(0.998);
    expect(springProgress(300, 300)).toBe(1);
    expect(springProgress(0, 0)).toBe(1);
  });
});

describe('rollingNumber', () => {
  const at = (from: number, to: number, elapsedMs: number, reduced = false) => rollingNumber({ from, to, elapsedMs, reduced });
  const offsets = (frame: ReturnType<typeof at>) => frame.digits.map(digit => Number(digit.offset.toFixed(2)));

  test('starts on the old digits and ends on the new ones', () => {
    expect(offsets(at(12, 15, 0))).toEqual([11, 12]);
    const end = at(12, 15, 5000);
    expect(end.settled).toBe(true);
    expect(end.digits).toEqual([{ place: 1, digit: 1, offset: 11 }, { place: 0, digit: 5, offset: 15 }]);
  });

  test('a carry rolls forwards through 0, and a borrow backwards', () => {
    const up = at(9, 10, 120);
    expect(up.digits[1]!.offset).toBeGreaterThan(19);
    expect(up.digits[1]!.offset).toBeLessThan(20);
    const down = at(10, 9, 120);
    expect(down.digits[1]!.offset).toBeLessThan(10);
    expect(down.digits[1]!.offset).toBeGreaterThan(9);
  });

  test('the width in ch glides with the digit count, and a leaving digit stays until the end', () => {
    expect(at(9, 10, 0).widthCh).toBe(1);
    expect(at(9, 10, 5000).widthCh).toBe(2);
    const shrinking = at(10, 9, 120);
    expect(shrinking.digits.map(digit => digit.place)).toEqual([1, 0]);
    expect(shrinking.widthCh).toBeGreaterThan(1);
    expect(shrinking.widthCh).toBeLessThan(2);
    expect(at(10, 9, 5000).digits.map(digit => digit.place)).toEqual([0]);
  });

  test('settles at its duration, which is under 300 ms unless the caller asks for another', () => {
    expect(at(9, 10, 279).settled).toBe(false);
    expect(at(9, 10, 280).settled).toBe(true);
    const slow = (elapsedMs: number) => rollingNumber({ from: 9, to: 10, elapsedMs, durationMs: 500, reduced: false }).settled;
    expect([slow(499), slow(500)]).toEqual([false, true]);
  });

  test('a new target mid-roll goes on from the digits and width that show', () => {
    /** What shows at each place: a digit strip repeats every 10. */
    const shown = (frame: RollingNumberFrame) => frame.digits.map(digit => Number((digit.offset % 10).toFixed(6)));
    for (const [from, first, next] of [[9, 10, 11], [15, 20, 18], [10, 9, 12], [99, 100, 7], [5, 1234, 5]] as const) {
      for (const interrupted of [20, 50, 120, 270]) {
        const before = at(from, first, interrupted);
        const after = rollingNumber({ from: before, to: next, elapsedMs: 0, reduced: false });
        expect(shown(after)).toEqual(shown(before));
        expect(after.widthCh).toBe(before.widthCh);
        for (const [index, digit] of rollingNumber({ from: before, to: next, elapsedMs: 279, reduced: false }).digits.entries()) {
          expect(Math.abs(digit.offset - after.digits[index]!.offset)).toBeLessThanOrEqual(5);
        }
        expect(rollingNumber({ from: before, to: next, elapsedMs: 280, reduced: false })).toEqual(at(0, next, 280));
      }
    }
  });

  test('a settled frame rolls on like its number, and reduced motion ends a roll in progress', () => {
    const rest = at(0, 9, 280);
    expect(rollingNumber({ from: rest, to: 10, elapsedMs: 50, reduced: false })).toEqual(at(9, 10, 50));
    expect(rollingNumber({ from: at(9, 10, 50), to: 11, elapsedMs: 0, reduced: true })).toEqual(at(0, 11, 280));
  });

  test('text is the new number throughout, for the one node screen readers and copy see', () => {
    expect(at(9, 10, 0).text).toBe('10');
  });

  test('reduced motion shows the new number at once', () => {
    const frame = at(9, 10, 0, true);
    expect(frame).toEqual(at(9, 10, 5000));
    expect(frame.settled).toBe(true);
  });

  test('an unchanged number is already settled', () => {
    expect(at(7, 7, 0).settled).toBe(true);
  });

  test('draws whole non-negative numbers only', () => {
    expect(at(0, 4.9, 5000).text).toBe('4');
    expect(at(0, -3, 5000).text).toBe('0');
    expect(at(0, Number.NaN, 5000).text).toBe('0');
    expect(at(0, 1e30, 5000).text).toBe(String(Number.MAX_SAFE_INTEGER));
  });
});
