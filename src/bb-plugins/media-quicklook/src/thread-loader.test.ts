import { afterEach, beforeEach, describe, expect, test, vi, type Mock } from 'vitest';
import type { FetchPage } from './loader.ts';
import type { TimelineRow } from './media-index.ts';
import type { ThreadMedia } from './media-store.ts';
import { createThreadLoader, type ThreadLoaderPorts } from './thread-loader.ts';

const place = { threadId: 't1', projectId: 'p1', environmentId: 'e1', root: '/work' };
const reply = (seq: number): TimelineRow => ({
  id: `t1:${seq}`, kind: 'conversation', role: 'assistant', turnId: 'x', startedAt: seq, sourceSeqStart: seq, messageSeq: seq, text: `![shot](/work/${seq}.png)`, attachments: null,
});

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function setup({ readPlace = () => Promise.resolve(place) }: Partial<Pick<ThreadLoaderPorts, 'readPlace'>> = {}) {
  const seen: ThreadMedia[] = [];
  const fetchPage = vi.fn<FetchPage>(() => Promise.resolve({ rows: [reply(1)], olderCursor: null }));
  const loader = createThreadLoader({ fetchPage, readPlace, publish: media => seen.push(media) });
  return { loader, fetchPage, seen };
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

describe('when reads fail', () => {
  /** Longer than every automatic try of one round. */
  const roundMs = 60_000;
  const offline = () => Promise.reject(new Error('offline'));
  const failTimes = (fetchPage: Mock<FetchPage>, count: number) => { for (let i = 0; i < count; i++) fetchPage.mockImplementationOnce(offline); };
  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => { vi.restoreAllMocks(); });

  test('one failed first read recovers without another change, and is never shown as failed', async () => {
    const { loader, fetchPage, seen } = setup();
    failTimes(fetchPage, 1);
    loader.need({ threadId: 't1', reach: 'recent', rows: [] });
    await vi.advanceTimersByTimeAsync(roundMs);
    expect(seen.map(({ status }) => status)).toEqual(['ready']);
    expect(names(seen.at(-1))).toEqual(['1.png']);
    expect(fetchPage).toHaveBeenCalledTimes(2);
  });

  test('a thread whose workspace could not be read recovers too', async () => {
    const readPlace = vi.fn(() => Promise.resolve(place)).mockImplementationOnce(offline);
    const { loader, seen } = setup({ readPlace });
    loader.need({ threadId: 't1', reach: 'recent', rows: [] });
    await vi.advanceTimersByTimeAsync(roundMs);
    expect(names(seen.at(-1))).toEqual(['1.png']);
  });

  test('a reply further back is looked for again after its read failed', async () => {
    const { loader, fetchPage, seen } = setup();
    fetchPage.mockImplementation(cursor => Promise.resolve(cursor
      ? { rows: [reply(1)], olderCursor: null }
      : { rows: [reply(5)], olderCursor: { anchorId: 't1:5', anchorSeq: 5 } }));
    loader.need({ threadId: 't1', reach: 'recent', rows: [] });
    await vi.runAllTimersAsync();
    expect(names(seen.at(-1))).toEqual(['5.png']);
    failTimes(fetchPage, 1);
    loader.need({ threadId: 't1', reach: 'recent', rows: ['t1:1'] });
    await vi.advanceTimersByTimeAsync(roundMs);
    expect(names(seen.at(-1))).toEqual(['1.png', '5.png']);
  });

  test('tries stop, wait longer each time, and then say so while keeping what is known', async () => {
    const { loader, fetchPage, seen } = setup();
    loader.need({ threadId: 't1', reach: 'recent', rows: [] });
    await vi.runAllTimersAsync();
    const tries: number[] = [];
    fetchPage.mockImplementation(() => { tries.push(Date.now()); return offline(); });
    loader.refresh();
    await vi.advanceTimersByTimeAsync(roundMs);
    expect(tries).toHaveLength(4);
    const waits = tries.slice(1).map((at, i) => at - (tries[i] ?? 0));
    expect(waits).toEqual([...waits].sort((a, b) => a - b));
    expect(new Set(waits).size).toBe(waits.length);
    expect(seen.map(({ status }) => status)).toEqual(['ready', 'failed']);
    expect(names(seen.at(-1))).toEqual(['1.png']);
  });

  test('trying again by hand shows it is reading, then recovers', async () => {
    const { loader, fetchPage, seen } = setup();
    failTimes(fetchPage, 4);
    loader.need({ threadId: 't1', reach: 'recent', rows: ['t1:1'] });
    await vi.advanceTimersByTimeAsync(roundMs);
    expect(seen.at(-1)).toMatchObject({ status: 'failed', turns: [] });
    loader.retry();
    expect(seen.at(-1)?.status).toBe('loading');
    await vi.advanceTimersByTimeAsync(roundMs);
    expect(seen.at(-1)?.status).toBe('ready');
    expect(names(seen.at(-1))).toEqual(['1.png']);
  });

  test('a failed thread gets a full round of tries after the next change', async () => {
    const { loader, fetchPage, seen } = setup();
    failTimes(fetchPage, 5);
    loader.need({ threadId: 't1', reach: 'recent', rows: [] });
    await vi.advanceTimersByTimeAsync(roundMs);
    expect(seen.at(-1)?.status).toBe('failed');
    loader.refresh();
    await vi.advanceTimersByTimeAsync(roundMs);
    expect(seen.at(-1)?.status).toBe('ready');
    expect(fetchPage).toHaveBeenCalledTimes(6);
  });

  test('a change does not wait out a longer pause', async () => {
    const { loader, fetchPage, seen } = setup();
    failTimes(fetchPage, 3);
    loader.need({ threadId: 't1', reach: 'recent', rows: [] });
    for (let i = 0; i < 3; i++) await vi.advanceTimersToNextTimerAsync();
    expect(fetchPage).toHaveBeenCalledTimes(3);
    loader.refresh();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(seen.at(-1)?.status).toBe('ready');
  });

  test('polling a broken thread still ends in a failure the panel can show', async () => {
    const { loader, fetchPage, seen } = setup();
    fetchPage.mockImplementation(offline);
    loader.need({ threadId: 't1', reach: 'whole', rows: [] });
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(5_000);
      loader.refresh();
    }
    expect(seen.at(-1)?.status).toBe('failed');
  });

  test('a long first read that breaks off goes on from where it was, and never shows less', async () => {
    const { loader, fetchPage, seen } = setup();
    let isBroken = true;
    fetchPage.mockImplementation(cursor => {
      const seq = cursor ? cursor.anchorSeq - 1 : 4;
      if (seq === 2 && isBroken) { isBroken = false; return offline(); }
      return Promise.resolve({ rows: [reply(seq)], olderCursor: seq > 1 ? { anchorId: `t1:${seq}`, anchorSeq: seq } : null });
    });
    loader.need({ threadId: 't1', reach: 'whole', rows: [] });
    await vi.advanceTimersByTimeAsync(roundMs);
    const counts = seen.map(media => names(media)?.length ?? 0);
    expect(counts).toEqual([...counts].sort((a, b) => a - b));
    expect(names(seen.at(-1))).toEqual(['1.png', '2.png', '3.png', '4.png']);
    expect(seen.at(-1)).toMatchObject({ status: 'ready', history: 'complete' });
  });

  test('a disposed loader stops trying', async () => {
    const { loader, fetchPage } = setup();
    fetchPage.mockImplementation(offline);
    loader.need({ threadId: 't1', reach: 'recent', rows: [] });
    await vi.advanceTimersByTimeAsync(0);
    loader.dispose();
    await vi.advanceTimersByTimeAsync(roundMs);
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });
});

test('a disposed loader publishes nothing more', async () => {
  const { loader, seen } = setup();
  loader.need({ threadId: 't1', reach: 'recent', rows: [] });
  loader.dispose();
  await vi.runAllTimersAsync();
  expect(seen).toEqual([]);
});

test('a loader disposed while its last page shows publishes nothing more', async () => {
  const seen: ThreadMedia[] = [];
  const loader = createThreadLoader({
    readPlace: () => Promise.resolve(place),
    fetchPage: () => Promise.resolve({ rows: [reply(1)], olderCursor: null }),
    publish: media => { seen.push(media); loader.dispose(); },
  });
  loader.need({ threadId: 't1', reach: 'whole', rows: [] });
  await vi.runAllTimersAsync();
  expect(seen).toHaveLength(1);
  expect(seen[0]?.status).toBe('loading');
});

test('a loader disposed while it reads the workspace never asks for a page', async () => {
  let arrive: (value: typeof place) => void = () => {};
  const { loader, fetchPage, seen } = setup({ readPlace: () => new Promise(resolve => { arrive = resolve; }) });
  loader.need({ threadId: 't1', reach: 'recent', rows: [] });
  await vi.runAllTimersAsync();
  loader.dispose();
  arrive(place);
  await vi.runAllTimersAsync();
  expect(fetchPage).not.toHaveBeenCalled();
  expect(seen).toEqual([]);
});

test('trying again after disposal does nothing', async () => {
  const { loader, fetchPage, seen } = setup();
  loader.dispose();
  loader.retry();
  await vi.runAllTimersAsync();
  expect(fetchPage).not.toHaveBeenCalled();
  expect(seen).toEqual([]);
});
