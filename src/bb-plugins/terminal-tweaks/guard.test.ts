import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyPaste, reviewedPaste, guardPastes } from './guard.ts';

test('safe pastes retain spacing and never include a final line break', () => {
  for (const suffix of ['', '\n', '\r', '\r\n\r\n']) {
    assert.deepEqual(classifyPaste('  ls  ' + suffix), { kind: 'safe', text: '  ls  ' });
  }
  assert.equal(classifyPaste('\n\r').text, '');
});

test('the preview neutralises bracket terminators and controls before confirmation', () => {
  for (const prefix of ['\x1b[', '\x9b']) {
    const paste = classifyPaste('pwd' + prefix + '201~\recho hi\n');
    assert.equal(paste.kind, 'breakout');
    assert.equal(paste.text.includes('\x1b') || paste.text.includes('\x9b') || paste.text.includes('\r'), false);
    assert.match(paste.text, /201~\necho hi$/);
  }
  assert.deepEqual(classifyPaste('ls\x03'), { kind: 'controls', text: 'ls␃' });
});

test('approval preserves tabs in recipes and command lines', async () => {
  for (const text of ['all:\n\tgo build', 'ls\tmore']) {
    assert.equal(await reviewedPaste(text, async () => false), null);
    const approved = await reviewedPaste(text, async preview => {
      assert.equal(preview.text, text);
      return true;
    });
    assert.equal(approved, text);
  }
});

test('CR, LF and CRLF require review before sending multiple lines', async () => {
  for (const input of ['ls\npwd\n', 'ls\rpwd', 'ls\r\npwd']) {
    assert.deepEqual(classifyPaste(input), { kind: 'multiline', text: 'ls\npwd' });
    assert.equal(await reviewedPaste(input, async () => false), null);
    assert.equal(await reviewedPaste(input, async () => true), 'ls\npwd');
  }
  assert.equal(await reviewedPaste('pwd\n', () => assert.fail('must not ask')), 'pwd');
});

test('BB paste calls are guarded once and restored on disposal', async () => {
  const sent: string[] = [];
  const original = (text: string) => { sent.push(text); };
  const term = { paste: original };
  const restore = guardPastes(term, new EventTarget(), async () => false);
  term.paste('ls\n');
  term.paste('ls\npwd');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent, ['ls']);
  restore();
  assert.equal(term.paste, original);
});

test('closing a terminal while its review is open never sends to a stale session', async () => {
  const sent: string[] = [];
  const term = { paste: (text: string) => { sent.push(text); } };
  const restore = guardPastes(term, new EventTarget(), async () => true);
  term.paste('echo one\necho two');
  restore();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent, []);
});
