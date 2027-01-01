import { expect, test } from 'vitest';
import { dueAt, openGate, stepGate } from './idle-gate.ts';

test('an edit after a quiet spell runs at the next settle', () => {
  const state = stepGate(openGate, { type: 'mutation', now: 1000 });
  expect(dueAt(state)).toBe(1200);
  expect(stepGate(state, { type: 'ran' })).toBe(openGate);
});
test('streaming keeps the gate closed, but not for ever', () => {
  let state = openGate;
  for (let now = 0; now <= 5000; now += 50) state = stepGate(state, { type: 'mutation', now });
  expect(dueAt(state)).toBe(2000);
});
test('an open gate has nothing to run', () => expect(dueAt(openGate)).toBeNull());
