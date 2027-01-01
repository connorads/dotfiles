import { expect, test, vi } from 'vitest';
import { createMediaStore, threadOf } from './media-store.ts';
import type { MediaItem, MediaTurn } from './media-index.ts';

const item: MediaItem = { kind: 'image', id: 't1:4#0', rowId: 't1:4', name: 'a.png', origin: 'viewed', src: '/a.png' };
const turn: MediaTurn = { key: 't1:1', number: 1, startedAt: 0, messageSeq: 1, replyId: 't1:5', items: [item] };

test('a thread is wanted while any view shows it, and whole while the panel does', () => {
  const store = createMediaStore();
  const inline = store.watch('t1', 'recent');
  const panel = store.watch('t1', 'whole');
  expect(store.wants()).toEqual([{ threadId: 't1', reach: 'whole', rows: [] }]);
  panel();
  expect(store.wants()).toEqual([{ threadId: 't1', reach: 'recent', rows: [] }]);
  inline();
  inline();
  expect(store.wants()).toEqual([]);
});

test('asks for each unknown row once, and only for a thread on screen', () => {
  const store = createMediaStore();
  store.watch('t1', 'recent');
  const changed = vi.fn();
  store.subscribe(changed);
  store.miss('t1:9');
  store.miss('t1:9');
  store.miss('t2:1');
  expect(changed).toHaveBeenCalledTimes(1);
  expect(store.wants()[0]?.rows).toEqual(['t1:9']);
});

test('finds the turn of a row with media, and of a reply', () => {
  const store = createMediaStore();
  store.publish('t1', { status: 'ready', turns: [turn], history: 'complete' });
  expect(store.turnOf('t1:4')).toBe(turn);
  expect(store.turnOf('t1:5')).toBe(turn);
  expect(store.turnOf('t1:7')).toBeNull();
  expect(threadOf('t1:7')).toBe('t1');
});

test('snapshots hold still between changes', () => {
  const store = createMediaStore();
  expect(store.wants()).toBe(store.wants());
  expect(store.get('t1')).toBe(store.get('t1'));
});

test('the whole index is a new value after each change, and holds still between them', () => {
  const store = createMediaStore();
  const before = store.all();
  expect(store.all()).toBe(before);
  store.publish('t1', { status: 'ready', turns: [turn], history: 'complete' });
  const after = store.all();
  expect(before.size).toBe(0);
  expect(after.get('t1')?.turns).toEqual([turn]);
  store.forget('t1');
  expect(store.all().size).toBe(0);
  expect(after.size).toBe(1);
});

test('forgets a thread whose reader has gone', () => {
  const store = createMediaStore();
  store.publish('t1', { status: 'ready', turns: [turn], history: 'complete' });
  store.publish('t2', { status: 'ready', turns: [], history: 'complete' });
  store.forget('t1');
  expect(store.get('t1')).toMatchObject({ status: 'loading', turns: [] });
  expect(store.turnOf('t1:4')).toBeNull();
  expect(store.get('t2').status).toBe('ready');
});
