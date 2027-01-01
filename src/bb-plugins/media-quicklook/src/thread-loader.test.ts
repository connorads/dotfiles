import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { FetchPage } from './loader.ts';
import type { TimelineRow } from './media-index.ts';
import type { ThreadMedia } from './media-store.ts';
import { createThreadLoader } from './thread-loader.ts';

const place = { threadId: 't1', projectId: 'p1', environmentId: 'e1', root: '/work' };
const reply = (seq: number): TimelineRow => ({
  id: `t1:${seq}`, kind: 'conversation', role: 'assistant', turnId: 'x', startedAt: seq, sourceSeqStart: seq, messageSeq: seq, text: `![shot](/work/${seq}.png)`, attachments: null,
});

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function setup(rows = [reply(1)]) {
  const seen: ThreadMedia[] = [];
  const fetchPage = vi.fn<FetchPage>(() => Promise.resolve({ rows, olderCursor: null }));
  const loader = createThreadLoader({ fetchPage, readPlace: () => Promise.resolve(place), publish: media => seen.push(media) });
  return { loader, fetchPage, seen, rows };
}
const names = (media?: ThreadMedia) => media?.turns.flatMap(turn => turn.items.map(item => item.name));

test('publishes the media of a thread', async () => {
  const { loader, seen } = setup();
  loader.need({ threadId: 't1', reach: 'recent', rows: [] });
  await vi.runAllTimersAsync();
  expect(seen.at(-1)).toMatchObject({ status: 'ready', history: 'complete' });
  expect(names(seen.at(-1))).toEqual(['1.png']);
});

test('many changes in a moment read the thread once', async () => {
  const { loader, fetchPage } = setup();
  loader.need({ threadId: 't1', reach: 'recent', rows: [] });
  await vi.runAllTimersAsync();
  for (let i = 0; i < 5; i++) loader.refresh();
  await vi.runAllTimersAsync();
  expect(fetchPage).toHaveBeenCalledTimes(2);
});

test('a row it already read, or already looked for, starts no read', async () => {
  const { loader, fetchPage } = setup();
  loader.need({ threadId: 't1', reach: 'recent', rows: ['t1:1'] });
  await vi.runAllTimersAsync();
  loader.need({ threadId: 't1', reach: 'recent', rows: ['t1:1', 't1:8'] });
  await vi.runAllTimersAsync();
  expect(fetchPage).toHaveBeenCalledTimes(2);
  loader.need({ threadId: 't1', reach: 'recent', rows: ['t1:1', 't1:8'] });
  await vi.runAllTimersAsync();
  expect(fetchPage).toHaveBeenCalledTimes(2);
});

test('a failed read keeps what is known, says so, and can be tried again', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { loader, fetchPage, seen } = setup();
  loader.need({ threadId: 't1', reach: 'recent', rows: [] });
  await vi.runAllTimersAsync();
  fetchPage.mockRejectedValueOnce(new Error('offline'));
  loader.refresh();
  await vi.runAllTimersAsync();
  expect(seen.at(-1)?.status).toBe('failed');
  expect(names(seen.at(-1))).toEqual(['1.png']);
  loader.refresh();
  await vi.runAllTimersAsync();
  expect(seen.at(-1)?.status).toBe('ready');
  warn.mockRestore();
});

test('a disposed loader publishes nothing more', async () => {
  const { loader, seen } = setup();
  loader.need({ threadId: 't1', reach: 'recent', rows: [] });
  loader.dispose();
  await vi.runAllTimersAsync();
  expect(seen).toEqual([]);
});
