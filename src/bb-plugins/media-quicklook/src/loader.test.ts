import { describe, expect, test } from 'vitest';
import { emptyHistory, refreshHistory, type Cursor, type FetchPage, type LoadedRows } from './loader.ts';
import type { LeafRow, TimelineRow } from './media-index.ts';

const row = (seq: number): LeafRow => ({ id: `t1:${seq}`, kind: 'system', turnId: null, startedAt: seq, sourceSeqStart: seq });

/** A thread of rows, served newest first in pages of `size`. */
function thread(rows: TimelineRow[], size = 2) {
  const calls: (number | null)[] = [];
  const fetchPage: FetchPage = cursor => {
    calls.push(cursor?.anchorSeq ?? null);
    const before = cursor ? rows.filter(item => item.sourceSeqStart < cursor.anchorSeq) : rows;
    const page = before.slice(-size);
    const first = page[0];
    const older: Cursor | null = first && before.length > size ? { anchorId: first.id, anchorSeq: first.sourceSeqStart } : null;
    return Promise.resolve({ rows: page, olderCursor: older });
  };
  return { fetchPage, calls };
}
const signal = new AbortController().signal;
const seqs = (loaded: LoadedRows) => loaded.rows.map(item => item.sourceSeqStart);
const need = (ids: string[] = [], whole = false) => ({ rows: new Set(ids), whole });

test('reads only the newest page when nothing more is needed', async () => {
  const { fetchPage, calls } = thread([1, 2, 3, 4, 5].map(row));
  const loaded = await refreshHistory(fetchPage, emptyHistory, need(), { signal });
  expect(seqs(loaded)).toEqual([4, 5]);
  expect(loaded.history).toBe('partial');
  expect(calls).toEqual([null]);
});

test('reads back to a row on screen, and to the start for the panel', async () => {
  const { fetchPage, calls } = thread([1, 2, 3, 4, 5].map(row));
  const partial = await refreshHistory(fetchPage, emptyHistory, need(['t1:3']), { signal });
  expect(seqs(partial)).toEqual([2, 3, 4, 5]);
  const whole = await refreshHistory(fetchPage, partial, need([], true), { signal });
  expect(seqs(whole)).toEqual([1, 2, 3, 4, 5]);
  expect(whole.history).toBe('complete');
  expect(calls).toEqual([null, 4, null, 2]);
});

test('a refresh stops at rows it knows and keeps the older ones', async () => {
  const rows = [1, 2, 3, 4].map(row);
  const { fetchPage } = thread(rows);
  const before = await refreshHistory(fetchPage, emptyHistory, need([], true), { signal });
  const { fetchPage: later, calls } = thread([...rows, row(5)]);
  const after = await refreshHistory(later, before, need(), { signal });
  expect(seqs(after)).toEqual([1, 2, 3, 4, 5]);
  expect(after.history).toBe('complete');
  expect(calls).toEqual([null]);
});

test('rows BB took back, as after an edited prompt, are dropped', async () => {
  const before = await refreshHistory(thread([1, 2, 3, 4, 5].map(row)).fetchPage, emptyHistory, need([], true), { signal });
  const after = await refreshHistory(thread([1, 2, 3, 9].map(row)).fetchPage, before, need(), { signal });
  expect(seqs(after)).toEqual([1, 2, 3, 9]);
});

test('a row BB never returns does not read forever', async () => {
  const { fetchPage, calls } = thread(Array.from({ length: 100 }, (_, i) => row(i)));
  await refreshHistory(fetchPage, emptyHistory, need(['t1:gone']), { signal });
  expect(calls.length).toBeLessThanOrEqual(10);
});

test('reports each page of a long read, and stops when aborted', async () => {
  const controller = new AbortController();
  const seen: number[] = [];
  const read = refreshHistory(thread([1, 2, 3, 4, 5].map(row)).fetchPage, emptyHistory, need([], true), { signal: controller.signal, onPage: loaded => {
    seen.push(loaded.rows.length);
    if (seen.length === 2) controller.abort();
  } });
  await expect(read).rejects.toThrow();
  expect(seen).toEqual([2, 4]);
});

describe('a turn split over two pages', () => {
  /** BB repeats the turn row on each page, with the part of its children that fits. */
  const split = (...children: number[]): TimelineRow => ({ id: 't1:turn', kind: 'turn', turnId: 'x', startedAt: 1, sourceSeqStart: 1, children: children.map(row) });
  const pages = (...served: TimelineRow[][]): FetchPage => cursor => {
    const at = cursor?.anchorSeq ?? 0;
    return Promise.resolve({ rows: served[at] ?? [], olderCursor: at + 1 < served.length ? { anchorId: `page-${at + 1}`, anchorSeq: at + 1 } : null });
  };
  const readAll = () => refreshHistory(pages([split(4, 5)], [row(1), split(2, 3)]), emptyHistory, need([], true), { signal });

  test('keeps the older part through an unchanged refresh', async () => {
    const after = await refreshHistory(pages([split(4, 5)], [row(1), split(2, 3)]), await readAll(), need(), { signal });
    expect(seqs(after)).toEqual([1, 2, 3, 4, 5]);
    expect(after.history).toBe('complete');
  });
  test('reads on when only the turn row is known', async () => {
    const after = await refreshHistory(pages([split(6, 7)], [split(4, 5)], [row(1), split(2, 3)]), await readAll(), need(), { signal });
    expect(seqs(after)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });
  test('drops what an edited prompt took back on both sides of the split', async () => {
    const after = await refreshHistory(pages([split(8, 9)], [row(1), split(2)]), await readAll(), need(), { signal });
    expect(seqs(after)).toEqual([1, 2, 8, 9]);
  });
});
