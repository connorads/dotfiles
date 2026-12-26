import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CaffeineView, Details } from './domain.ts';
import {
  headerTag, initialRow, needsRowFocus, offCheckingNote, onSupportingLine,
  pointerGuarded, recoveryPromise, recoveryTarget, screenOf, SHIFT_GUARD_MS,
  shouldGuardLayout, shownErrorMessage, showRecovery, splitCodeSpans, tickDelayMs, timedLead,
} from './present.ts';

const now = Date.parse('2026-10-12T12:00:00Z');
const offView: CaffeineView = { kind: 'off' };
const onTimedView: CaffeineView = { kind: 'on', startedAt: now - 60_000, deadline: now + 3_600_000 };
const onIndefiniteView: CaffeineView = { kind: 'on', startedAt: now - 60_000, deadline: null };
const lidView: CaffeineView = { kind: 'lid', startedAt: now - 60_000, deadline: now + 3_600_000 };
const agentsView: CaffeineView = { kind: 'agents', busy: 2, graceUntil: null, leaseDeadline: now + 3_600_000 };
const unsupportedView: CaffeineView = { kind: 'unsupported', reason: 'not-macos' };

test('screenOf distinguishes unknown read failures from loading and unsupported', () => {
  assert.deepEqual(screenOf(null, false, false, null), { kind: 'unsupported' });
  assert.deepEqual(screenOf(null, false, false, 'host offline'), { kind: 'unknown' });
  assert.deepEqual(screenOf(unsupportedView, false, false, 'ignored'), { kind: 'unsupported' });
});

test('initialRow keeps focus on the primary action row even when a stuck flag shows above it', () => {
  assert.equal(initialRow({ kind: 'off', stuck: false }), 'start:0');
  assert.equal(initialRow({ kind: 'off', stuck: true }), 'start:0');
  assert.equal(initialRow({ kind: 'lid-picker' }), 'lid:1800');
  assert.equal(initialRow({ kind: 'on', timed: true, stuck: false }), 'extend:1800');
  assert.equal(initialRow({ kind: 'on', timed: true, stuck: true }), 'extend:1800');
  assert.equal(initialRow({ kind: 'on', timed: false, stuck: false }), 'off');
  assert.equal(initialRow({ kind: 'on', timed: false, stuck: true }), 'off');
  assert.equal(initialRow({ kind: 'lid' }), 'extend:1800');
  assert.equal(initialRow({ kind: 'agents', stuck: false }), 'off');
  assert.equal(initialRow({ kind: 'agents', stuck: true }), 'off');
  assert.equal(initialRow({ kind: 'unknown' }), 'retry');
  assert.equal(initialRow({ kind: 'unsupported' }), null);
});

test('headerTag drops ON and keeps OFF, ON-LID, WHILE AGENTS RUN, UNKNOWN, UNAVAILABLE and loading', () => {
  assert.equal(headerTag(null, screenOf(null, false, false, null), null), '…');
  assert.equal(headerTag(null, screenOf(null, false, false, 'boom'), 'boom'), 'UNKNOWN');
  assert.equal(headerTag(unsupportedView, screenOf(unsupportedView, false, false), null), 'UNAVAILABLE');
  assert.equal(headerTag(offView, screenOf(offView, false, false), null), 'OFF');
  assert.equal(headerTag(offView, screenOf(offView, true, false), null), undefined);
  assert.equal(headerTag(onTimedView, screenOf(onTimedView, false, false), null), undefined);
  assert.equal(headerTag(onIndefiniteView, screenOf(onIndefiniteView, false, false), null), undefined);
  assert.equal(headerTag(lidView, screenOf(lidView, false, false), null), 'ON-LID');
  assert.equal(headerTag(agentsView, screenOf(agentsView, false, false), null), 'WHILE AGENTS RUN');
});

test('offCheckingNote shows only while OFF is reading details, avoiding duplicate error copy', () => {
  const healthy: Details = { sleepDisabled: false, onBattery: false, busyNow: 0 };
  const stuck: Details = { sleepDisabled: true, onBattery: true, busyNow: 0 };
  assert.equal(offCheckingNote(offView, null, null), 'Checking whether this Mac can sleep…');
  assert.equal(offCheckingNote(offView, healthy, null), null);
  assert.equal(offCheckingNote(offView, stuck, null), null);
  assert.equal(offCheckingNote(offView, null, 'pmset failed'), null);
  assert.equal(offCheckingNote(onTimedView, null, null), null);
  assert.equal(offCheckingNote(null, null, null), null);
});

test('onSupportingLine states lid sleep only when the sleep flag is known clear', () => {
  assert.equal(onSupportingLine(false, false), 'Displays still sleep, and closing the lid sleeps the Mac.');
  assert.equal(onSupportingLine(true, false), 'Displays still sleep.');
  assert.equal(onSupportingLine(false, true), 'Displays still sleep.');
  assert.equal(onSupportingLine(true, true), 'Displays still sleep.');
});

test('showRecovery renders the single stuck-flag block on off, on and agents only', () => {
  assert.equal(showRecovery(offView, screenOf(offView, false, true), true), true);
  assert.equal(showRecovery(onTimedView, screenOf(onTimedView, false, true), true), true);
  assert.equal(showRecovery(agentsView, screenOf(agentsView, false, true), true), true);
  assert.equal(showRecovery(offView, screenOf(offView, true, true), true), false);
  assert.equal(showRecovery(lidView, screenOf(lidView, false, true), true), false);
  assert.equal(showRecovery(unsupportedView, screenOf(unsupportedView, false, true), true), false);
  assert.equal(showRecovery(null, screenOf(null, false, true, 'err'), true), false);
  assert.equal(showRecovery(offView, screenOf(offView, false, false), false), false);
});

test('recoveryPromise hides the auto-clear promise after a failed clear', () => {
  assert.equal(recoveryPromise(false), 'Clears within 5 min.');
  assert.equal(recoveryPromise(true), null);
});

test('timedLead avoids 0s left and past end times once the deadline passes', () => {
  const live = timedLead(now + 5_100_000, now);
  assert.equal(live.value, '1h 25m left');
  assert.equal(live.meterText, '1h 25m left');
  assert.match(live.until ?? '', /^until \d\d:\d\d$/);

  assert.deepEqual(timedLead(null, now), { value: 'Indefinitely', until: null, meterText: 'Indefinitely' });
  assert.deepEqual(timedLead(now + 999, now), { value: 'Ending now', until: null, meterText: 'Ending now' });
  assert.deepEqual(timedLead(now - 5_000, now), { value: 'Ending now', until: null, meterText: 'Ending now' });
});

test('shownErrorMessage surfaces stale state reads even when an older view is shown', () => {
  assert.equal(shownErrorMessage(null, null, null, true), null);
  assert.equal(shownErrorMessage(null, null, 'host offline', false), 'host offline');
  assert.equal(shownErrorMessage(null, null, 'host offline', true), 'State may be out of date: host offline');
  assert.equal(shownErrorMessage(null, 'pmset failed', 'host offline', true), 'Could not read the sleep flag, power and running agents: pmset failed');
  assert.equal(shownErrorMessage('Start failed: boom', 'pmset failed', 'host offline', true), 'Start failed: boom');
});

test('splitCodeSpans turns inline backtick segments into code runs without literal backticks', () => {
  assert.deepEqual(
    splitCodeSpans('Check `sudo -n /usr/bin/pmset -a disablesleep 1` or `~/.cache/tmux-caffeine.log`.'),
    [
      { text: 'Check ', code: false },
      { text: 'sudo -n /usr/bin/pmset -a disablesleep 1', code: true },
      { text: ' or ', code: false },
      { text: '~/.cache/tmux-caffeine.log', code: true },
      { text: '.', code: false },
    ],
  );
  assert.deepEqual(splitCodeSpans('Plain error.'), [{ text: 'Plain error.', code: false }]);
});

test('tickDelayMs sleeps until the next visible time change and ticks each second only below 60 s', () => {
  assert.equal(tickDelayMs(null, now), null);
  assert.equal(tickDelayMs(unsupportedView, now), null);
  assert.equal(tickDelayMs(onIndefiniteView, now), null);
  assert.equal(tickDelayMs(agentsView, now), null);

  // OFF aligns to the next minute boundary (12:00:00 -> 60_050ms; 12:00:45 -> 15_050ms).
  assert.equal(tickDelayMs(offView, now), 60_050);
  assert.equal(tickDelayMs(offView, now + 45_000), 15_050);

  // Timed sessions tick at minute steps above 60 s, every second in the last minute, and stop past deadline.
  assert.equal(tickDelayMs({ kind: 'on', startedAt: now - 60_000, deadline: now + 5_100_000 }, now), 60_050);
  assert.equal(tickDelayMs({ kind: 'on', startedAt: now - 60_000, deadline: now + 90_000 }, now), 30_050);
  assert.equal(tickDelayMs({ kind: 'on', startedAt: now - 60_000, deadline: now + 59_000 }, now), 1_000);
  assert.equal(tickDelayMs({ kind: 'on', startedAt: now - 60_000, deadline: now - 100 }, now), null);
  assert.equal(tickDelayMs({ kind: 'agents', busy: 0, graceUntil: now + 45_000, leaseDeadline: now + 3_600_000 }, now), 1_000);
});

test('needsRowFocus recovers only when the focused row unmounted, never on blank clicks or Tab-out', () => {
  const row = {};
  const outside = {};
  const mounted = new Set(['[data-row="start:3600"]']);
  const dialog = {
    contains: (node: unknown) => node === dialog || node === row,
    querySelector: (selector: string) => mounted.has(selector) ? row : null,
  };
  assert.equal(needsRowFocus(null, outside, 'clear'), false);
  assert.equal(needsRowFocus(dialog, outside, null), false);
  // Focus is still on a mounted control inside the dialog.
  assert.equal(needsRowFocus(dialog, row, 'clear'), false);
  // Clicking blank panel space (active === dialog) or tabbing to <body> while start:3600 is still mounted: do not steal focus.
  assert.equal(needsRowFocus(dialog, dialog, 'start:3600'), false);
  assert.equal(needsRowFocus(dialog, outside, 'start:3600'), false);
  // Unmounted row (clear removed after stuck flag cleared): recover focus.
  assert.equal(needsRowFocus(dialog, dialog, 'clear'), true);
  assert.equal(needsRowFocus(dialog, outside, 'clear'), true);
  assert.equal(needsRowFocus(dialog, null, 'clear'), true);
});

test('recoveryTarget prefers the last main row when still mounted, otherwise falls back to initial', () => {
  const row = {};
  const dialog = {
    contains: () => true,
    querySelector: (selector: string) => selector === '[data-row="start:3600"]' ? row : null,
  };
  assert.equal(recoveryTarget(dialog, 'start:3600', 'start:0'), 'start:3600');
  assert.equal(recoveryTarget(dialog, 'clear', 'start:0'), 'start:0');
  assert.equal(recoveryTarget(null, 'start:3600', 'start:0'), 'start:0');
});

test('shouldGuardLayout guards async shifts and external screen changes, but not mount or user navigation', () => {
  const empty = { screenKey: '', aboveKey: '', top: null };
  const off = { screenKey: 'off', aboveKey: 'false:false:false', top: 56 };
  const offWithRecovery = { screenKey: 'off', aboveKey: 'true:false:false', top: 120 };
  const onTimed = { screenKey: 'on:true', aboveKey: 'false:false:false', top: 140 };
  const lidPicker = { screenKey: 'lid-picker', aboveKey: 'false:false:false', top: 80 };

  assert.equal(shouldGuardLayout(empty, off, false), false);
  assert.equal(shouldGuardLayout(off, off, false), false);
  assert.equal(shouldGuardLayout(off, offWithRecovery, false), true);
  assert.equal(shouldGuardLayout(off, { ...off, top: 72 }, false), true);
  // External state change (OFF -> ON) guards clicks so 4 hours cannot become Turn off under the pointer.
  assert.equal(shouldGuardLayout(off, onTimed, false), true);
  // Deliberate user navigation (OFF <-> lid-picker) stays unguarded.
  assert.equal(shouldGuardLayout(off, lidPicker, true), false);
});

test('pointerGuarded absorbs pointer clicks just after a shift while keeping keyboard instant', () => {
  assert.equal(pointerGuarded(1, 1000 + SHIFT_GUARD_MS - 1, 1000), true);
  assert.equal(pointerGuarded(1, 1000 + SHIFT_GUARD_MS, 1000), false);
  assert.equal(pointerGuarded(0, 1000 + 10, 1000), false);
  assert.equal(pointerGuarded(1, 500, -Infinity), false);
});
