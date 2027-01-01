import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { computeContentSig, createRefresher, keepIdentity } from './refresh';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });
const settle = () => vi.advanceTimersByTimeAsync(0);

it('runs once for a burst of requests', async () => {
  let runs = 0;
  const refresher = createRefresher(async () => { runs++; });
  for (let i = 0; i < 20; i++) refresher.request();
  await vi.advanceTimersByTimeAsync(499);
  expect(runs).toBe(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(runs).toBe(1);
});
it('keeps refreshing at a steady rate under constant events instead of waiting for quiet', async () => {
  let runs = 0;
  const refresher = createRefresher(async () => { runs++; });
  for (let i = 0; i < 20; i++) { refresher.request(); await vi.advanceTimersByTimeAsync(100); }
  expect(runs).toBe(4);
});
it('never overlaps runs and reads once more when a request arrives mid-run', async () => {
  const finish: (() => void)[] = [];
  const refresher = createRefresher(() => new Promise<void>(resolve => { finish.push(resolve); }));
  refresher.flush();
  refresher.request(); refresher.flush();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(finish).toHaveLength(1);
  finish[0]();
  await settle();
  expect(finish).toHaveLength(2);
});
it('flushes at once and drops the pending timer', async () => {
  let runs = 0;
  const refresher = createRefresher(async () => { runs++; });
  refresher.request(); refresher.flush();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(runs).toBe(1);
});
it('survives a failed run and stops after dispose', async () => {
  let runs = 0;
  const refresher = createRefresher(async () => { runs++; throw new Error('Synthetic failure'); });
  refresher.flush(); await settle();
  refresher.flush(); await settle();
  expect(runs).toBe(2);
  refresher.request(); refresher.dispose(); refresher.flush();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(runs).toBe(2);
});
it('keeps the previous object when only key order differs', () => {
  const previous = { a: 1, b: [{ c: 2, d: 3 }] };
  expect(keepIdentity(previous, { b: [{ d: 3, c: 2 }], a: 1 })).toBe(previous);
  const changed = { a: 1, b: [{ c: 2, d: 4 }] };
  expect(keepIdentity(previous, changed)).toBe(changed);
  expect(computeContentSig([1, 2])).not.toBe(computeContentSig([2, 1]));
});
