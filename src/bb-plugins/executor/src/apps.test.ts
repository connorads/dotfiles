import { test } from 'node:test';
import assert from 'node:assert/strict';
import { frameRequest, documentFor, appUri } from './apps.ts';

test('validates envelopes and returns errors only for requests with ids', () => {
  const data = { jsonrpc: '2.0', id: 0, method: 'tools/call', params: { name: 'list', arguments: {} } };
  assert.deepEqual(frameRequest(data), { id: 0, method: data.method, params: data.params });
  assert.equal(frameRequest({ ...data, jsonrpc: 1 }), null);
  assert.equal(frameRequest({ jsonrpc: '2.0', method: 'unknown' }), null);
  for (const method of ['resume', 'ping', 'ui/open-link', 'ui/message', 'ui/request-display-mode']) {
    assert.deepEqual(frameRequest({ ...data, method }), { id: 0, error: { code: -32601, message: 'Method not found' } });
  }
  for (const params of [{ name: 'resume' }, { name: 1 }, { name: 'a', arguments: 'x'.repeat(32768) }]) {
    assert.deepEqual(frameRequest({ ...data, params }), { id: 0, error: { code: -32602, message: 'Invalid params' } });
  }
  assert.equal(appUri({ _meta: { ui: { resourceUri: 'https://example.test' } } }), null);
});

test('keeps script end tags in app data out of the trusted shell', () => {
  const shell = documentFor('</script><script>window.test = true</script>', 'example', 'Example', {
    scheme: 'dark',
    color: 'white',
  });
  assert.match(shell, /frame-src 'none'/);
  assert.equal(shell.match(/<script>/g)?.length, 1);
  assert.equal(shell.match(/<\/script>/g)?.length, 1);
});

test('starts both frame documents in the host colour scheme', () => {
  const shell = documentFor('<b>App</b>', 'example', 'Example', { scheme: 'dark', color: 'rgb(238, 238, 238)' });
  assert.match(shell, /paint\(\{"scheme":"dark","color":"rgb\(238, 238, 238\)"\}\)/);
  assert.match(shell, /color-scheme:var\(--bb-scheme\);color:var\(--bb-color\)/);
});

test('display evidence omits secret fields and unchanged script contents', async () => {
  const { displayRepair } = await import('./apps.ts');
  const view = displayRepair({
    before: { code: 'sample script', token: 'example', limit: '2' },
    after: { code: 'sample script', token: 'example', limit: 2 },
    rulesApplied: ['use integer'],
  });
  assert.doesNotMatch(JSON.stringify(view), /example|sample script/);
});

test('stringified inputs do not bypass the disclosure redaction', async () => {
  const { displayRepair } = await import('./apps.ts');
  const view = displayRepair({
    before: { args: JSON.stringify({ token: 'example' }) },
    after: { args: { token: 'example' } },
    rulesApplied: ['use native JSON'],
  });
  assert.doesNotMatch(JSON.stringify(view), /example/);
});

test('the standalone Code Mode bundle embeds the same frame checks and repair rules', async () => {
  const { readFile } = await import('node:fs/promises');
  for (const name of ['src/repair.ts', 'src/apps.ts', 'deck.tsx', 'deck.css', 'approval-clock.tsx']) {
    assert.equal(
      await readFile(new URL('../' + name, import.meta.url), 'utf8'),
      await readFile(new URL('../../bb-codemode/src/embedded/' + name, import.meta.url), 'utf8'),
      name,
    );
  }
});
