import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quoteText, deliverQuote } from './quote.ts';

test('formats output without breaking indentation or nested Markdown fences', () => {
  assert.equal(quoteText('  first\r\n```\r\nlast\n', 'formatted'), '````text\n  first\n```\nlast\n````');
  assert.equal(quoteText('  first\nlast', 'bare'), '  first\nlast');
  assert.equal(quoteText(' \n', 'formatted'), '');
});

test('quotes only into the terminal’s own thread draft, as a new block', async () => {
  const writes: unknown[] = [];
  const drafts = ['other', 'source'].map(threadId => ({
    scope: { kind: 'thread' as const, threadId, projectId: 'proj-test', environmentId: null },
    insert: (text: string, options: unknown) => { writes.push([threadId, text, options]); },
  }));
  assert.equal(await deliverQuote('source', 'log', drafts, () => assert.fail()), 'draft');
  assert.deepEqual(writes, [['source', 'log', { at: 'end', block: true }]]);
});

test('missing or closed drafts fall back to the clipboard and report errors', async () => {
  const closed = { scope: { kind: 'thread' as const, threadId: 'source', projectId: 'proj-test', environmentId: null }, insert() { throw Error('closed'); } };
  const copied: string[] = [];
  for (const id of [null, 'missing', 'source']) {
    assert.equal(await deliverQuote(id, 'log', [closed], async text => { copied.push(text); return true; }), 'clipboard');
  }
  assert.deepEqual(copied, ['log', 'log', 'log']);
  assert.equal(await deliverQuote(null, 'log', [], async () => false), 'failed');
  assert.equal(await deliverQuote(null, 'log', [], async () => { throw Error('denied'); }), 'failed');
});
