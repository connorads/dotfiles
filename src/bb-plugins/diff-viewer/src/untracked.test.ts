import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseUntracked, omittedNote, untrackedBytes, untrackedFiles } from './untracked.ts';

const small = (from: number, count: number) => Array.from({ length: count }, (_, i) => ({ path: `f${from + i}`, size: 1 }));
const none = { included: [], large: [], surplus: [] };

test('size and count each leave files out, and the note tells them apart', () => {
  const chosen = chooseUntracked([{ path: 'dump.sql', size: untrackedBytes + 1 }, { path: 'edge', size: untrackedBytes }, ...small(0, untrackedFiles)], null);
  assert.equal(chosen.included.length, untrackedFiles);
  assert.ok(chosen.included.includes('edge'));
  assert.deepEqual([chosen.large, chosen.surplus], [['dump.sql'], [`f${untrackedFiles - 1}`]]);
  assert.equal(omittedNote(chosen), 'Not compared: 1 untracked file over 512 KB and 1 untracked file past the first 2,000.');
  assert.equal(omittedNote(none), null);
});

test('files from the start obey both limits, and take their places before new ones', () => {
  const start = chooseUntracked(small(0, untrackedFiles), null);
  const now = chooseUntracked([{ path: 'a-new-one', size: 1 }, { path: 'f0', size: 999_999_999 }, ...small(1, untrackedFiles - 1), { path: 'z-new-one', size: 1 }], start);
  assert.equal(now.included.length, untrackedFiles);
  assert.deepEqual([now.large, now.surplus], [['f0'], ['z-new-one']]);
  assert.ok(now.included.includes('f1999'), 'an existing file keeps its place');
});

test('a file left out at the start stays out, whatever its size is now', () => {
  const start = chooseUntracked([{ path: 'big.log', size: untrackedBytes + 1 }], null);
  assert.deepEqual(chooseUntracked([{ path: 'big.log', size: 3 }], start), { included: [], large: ['big.log'], surplus: [] });
});
