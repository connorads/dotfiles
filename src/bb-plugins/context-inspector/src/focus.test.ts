import { expect, it } from 'vitest';
import { focusedId, initialFocus, stepFocus, type FocusEvent, type FocusState } from './focus';

const run = (events: FocusEvent[], from: FocusState = initialFocus) => events.reduce(stepFocus, from);

it('holds the highlight while the pointer crosses the gap between two tiles', () => {
  const crossing = run([{ type: 'enter', id: 'shell' }, { type: 'leave', now: 0 }, { type: 'tick', now: 100 }]);
  expect(focusedId(crossing)).toBe('shell');
  expect(focusedId(stepFocus(crossing, { type: 'enter', id: 'files' }))).toBe('files');
});
it('drops the highlight 115 ms after a real leave', () => {
  const left = run([{ type: 'enter', id: 'shell' }, { type: 'leave', now: 0 }]);
  expect(focusedId(stepFocus(left, { type: 'tick', now: 114 }))).toBe('shell');
  expect(focusedId(stepFocus(left, { type: 'tick', now: 115 }))).toBeNull();
});
it('shows a hover over a pin and returns to the pin after it', () => {
  const hovering = run([{ type: 'toggle', id: 'chat' }, { type: 'enter', id: 'shell' }]);
  expect(focusedId(hovering)).toBe('shell');
  expect(focusedId(run([{ type: 'leave', now: 0 }, { type: 'tick', now: 200 }], hovering))).toBe('chat');
});
it('pins on the first click, moves on another and clears on the second', () => {
  expect(run([{ type: 'toggle', id: 'chat' }]).pinned).toBe('chat');
  expect(run([{ type: 'toggle', id: 'chat' }, { type: 'toggle', id: 'files' }]).pinned).toBe('files');
  expect(run([{ type: 'toggle', id: 'chat' }, { type: 'toggle', id: 'chat' }]).pinned).toBeNull();
});
it('returns the same state for an event that changes nothing', () => {
  const state = run([{ type: 'enter', id: 'shell' }]);
  expect(stepFocus(state, { type: 'enter', id: 'shell' })).toBe(state);
  expect(stepFocus(initialFocus, { type: 'leave', now: 0 })).toBe(initialFocus);
});
