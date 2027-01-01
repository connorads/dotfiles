import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyPaste as appClassify } from '../terminal-tweaks/guard.ts';
import { classifyPaste as serverClassify } from './guard.ts';

function assertSame(raw: string) {
  assert.deepEqual(serverClassify(raw), appClassify(raw), `differs for ${JSON.stringify(raw)}`);
}

test('server and app classify every UTF-16 code unit identically', () => {
  for (let code = 0; code <= 0xffff; code++) assertSame(`a${String.fromCharCode(code)}b`);
});

test('server and app classify every short mix of breaks, tabs, controls and terminators identically', () => {
  const tokens = ['', 'ls', ' ', '\t', '\n', '\r', '\r\n', '\u2028', '\u2029', '\x1b', '\x1b[201~', '\x9b201~', '\x7f', '\u202e', '😀'];
  const kinds = new Set<string>();
  for (const a of tokens) for (const b of tokens) for (const c of tokens) for (const d of tokens) {
    const raw = a + b + c + d;
    assertSame(raw);
    kinds.add(serverClassify(raw).kind);
  }
  assert.deepEqual([...kinds].sort(), ['breakout', 'controls', 'multiline', 'safe', 'tabs']);
});
