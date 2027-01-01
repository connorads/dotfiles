import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tapCtrl, consume, keySequence, ctrlText } from './touch.ts';

test('Ctrl arms once, locks through 350 ms, and unlocks on another tap', () => {
  const armed = tapCtrl({ kind: 'off' }, 100);
  assert.equal(armed.kind, 'once');
  assert.deepEqual(consume(armed), { kind: 'off' });
  assert.equal(tapCtrl(armed, 451).kind, 'off');
  const locked = tapCtrl(armed, 450);
  assert.equal(locked.kind, 'locked');
  assert.deepEqual(consume(locked), locked);
  assert.equal(tapCtrl(locked, 500).kind, 'off');
});

test('maps mobile keys, cursor modes, and latched keyboard input', () => {
  assert.equal(keySequence('↑', false, false), '\x1b[A');
  assert.equal(keySequence('→', false, true), '\x1bOC');
  assert.equal(keySequence('←', true, true), '\x1b[1;5D');
  assert.equal(keySequence('^C', false, false), '\x03');
  assert.equal(keySequence('Esc', true, false), '\x1b');
  assert.equal(keySequence('Tab', false, false), '\t');
  assert.equal(keySequence('/', false, false), '/');
  assert.equal(keySequence('-', true, false), '\x1f');
  assert.equal(ctrlText('d'), '\x04');
  assert.equal(ctrlText('C'), '\x03');
  assert.equal(ctrlText('word'), null);
});
