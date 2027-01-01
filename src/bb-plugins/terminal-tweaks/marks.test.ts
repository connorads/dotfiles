import { test } from 'node:test';
import assert from 'node:assert/strict';
import { advance, markLabel, type Phase } from './marks.ts';

function track(...events: [string, number][]) {
  let phase: Phase = { kind: 'idle' };
  return events.map(([body, now]) => {
    phase = advance(phase, body, now);
    return phase;
  });
}

test('OSC 133 counts execution time only and accepts prompt metadata', () => {
  assert.deepEqual(track(['A;cl=m', 0], ['B', 100], ['C', 2000], ['D;0;extra', 3210]), [
    { kind: 'prompt' }, { kind: 'command' }, { kind: 'running', start: 2000 },
    { kind: 'finished', exit: 0, ms: 1210 },
  ]);
  assert.equal(markLabel(0, 1210), 'Exit 0 · 1.21 s');
  assert.equal(markLabel(17, 74), 'Exit 17 · 74 ms');
  assert.equal(markLabel(1, null), 'Exit 1');
});

test('missing B is allowed, replay timing stays unknown and a second D cannot repeat a mark', () => {
  assert.deepEqual(track(['A', 1], ['C', 3], ['D;2', 54], ['D;0', 60]).slice(2), [
    { kind: 'finished', exit: 2, ms: 51 }, { kind: 'idle' },
  ]);
  assert.deepEqual(advance({ kind: 'running', start: null }, 'D;1', 42), { kind: 'finished', exit: 1, ms: null });
});

test('ignores malformed events, empty commands and interrupted prompts', () => {
  for (const end of ['D;', 'D;x', 'D;0bad', 'D', 'D;1.5']) {
    assert.equal(track(['A', 0], ['C', 1], [end, 42]).at(-1)?.kind, 'idle');
  }
  assert.equal(track(['A', 0], ['B', 1], ['D;0', 4]).at(-1)?.kind, 'idle');
  assert.equal(track(['C', 0], ['D;0', 1]).at(-1)?.kind, 'idle');
  assert.equal(track(['A', 0], ['C', 1], ['A', 4], ['D;0', 5]).at(-1)?.kind, 'idle');
  assert.equal(track(['A', 0], ['Command', 1]).at(-1)?.kind, 'prompt');
});

test('a command finishing during replay has no elapsed time', () => {
  assert.deepEqual(advance({ kind: 'running', start: 17 }, 'D;0', null), { kind: 'finished', exit: 0, ms: null });
});

test('secondary prompts keep the marker on the first command line', () => {
  for (const prompt of ['A;k=s', 'A;cl=m;k=s;aid=1']) {
    const phases = track(['A', 0], ['B', 1], [prompt, 2], ['C', 3], ['D;0', 5]);
    assert.equal(phases[2], phases[1]);
    assert.deepEqual(phases[4], { kind: 'finished', exit: 0, ms: 2 });
  }
});
