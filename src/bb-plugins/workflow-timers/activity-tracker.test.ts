import { afterEach, expect, test, vi } from 'vitest';
import {
  createWorkflowActivityTracker,
  originThreadIdFromEvent,
  type WorkflowActivityPort,
} from './activity-tracker';

afterEach(() => {
  vi.useRealTimers();
});

function createFakePort(initialActive: Record<string, boolean> = {}) {
  const active = new Map(Object.entries(initialActive));
  const published: string[][] = [];
  const checked: string[] = [];
  let candidates: string[] = [];
  let complete = true;
  const reported: boolean[] = [];
  let failIds = new Set<string>();

  const port: WorkflowActivityPort = {
    async hasActiveRuns(threadId) {
      checked.push(threadId);
      if (failIds.has(threadId)) throw new Error('rpc offline');
      return active.get(threadId) ?? false;
    },
    async listInitialCandidateThreadIds() {
      return { threadIds: [...candidates], complete };
    },
    reportDiscovery(result) {
      reported.push(result);
    },
    publishActiveThreads(threadIds) {
      published.push([...threadIds]);
    },
  };

  return {
    port,
    active,
    published,
    checked,
    reported,
    setCandidates(ids: string[], all = true) {
      candidates = ids;
      complete = all;
    },
    setFailIds(ids: string[]) {
      failIds = new Set(ids);
    },
  };
}

test('resolves origin thread id for workflow workers and visible threads only', () => {
  expect(
    originThreadIdFromEvent({
      id: 'thr_worker',
      visibility: 'hidden',
      originPluginId: 'workflows',
      lifecycleOwnerThreadId: 'thr_origin',
    }),
  ).toBe('thr_origin');

  expect(
    originThreadIdFromEvent({
      id: 'thr_origin',
      visibility: 'visible',
      originPluginId: null,
      lifecycleOwnerThreadId: null,
    }),
  ).toBe('thr_origin');

  expect(
    originThreadIdFromEvent({
      id: 'thr_other_hidden',
      visibility: 'hidden',
      originPluginId: 'other-plugin',
      lifecycleOwnerThreadId: 'thr_parent',
    }),
  ).toBeNull();
});

test('publishes active origin threads on transitions and stays silent when unchanged', async () => {
  const fake = createFakePort({ thr_b: true, thr_a: true });
  const tracker = createWorkflowActivityTracker(fake.port, { pollIntervalMs: 60_000 });

  await tracker.checkThread('thr_b');
  await tracker.checkThread('thr_a');
  await tracker.checkThread('thr_a');
  expect(tracker.listActiveThreadIds()).toEqual(['thr_a', 'thr_b']);
  expect(fake.published).toEqual([['thr_b'], ['thr_a', 'thr_b']]);

  fake.active.set('thr_a', false);
  await tracker.checkThread('thr_a');
  expect(tracker.listActiveThreadIds()).toEqual(['thr_b']);
  expect(fake.published).toEqual([['thr_b'], ['thr_a', 'thr_b'], ['thr_b']]);

  tracker.dispose();
});

test('coalesces concurrent checks for the same thread without dropping the later transition', async () => {
  let resolveFirst!: (value: boolean) => void;
  let callCount = 0;
  const published: string[][] = [];
  const port: WorkflowActivityPort = {
    hasActiveRuns: () => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<boolean>(resolve => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve(false);
    },
    listInitialCandidateThreadIds: async () => ({ threadIds: [], complete: true }),
    reportDiscovery: () => {},
    publishActiveThreads: ids => published.push([...ids]),
  };

  const tracker = createWorkflowActivityTracker(port, { pollIntervalMs: 60_000 });
  const first = tracker.checkThread('thr_origin');
  const second = tracker.checkThread('thr_origin');
  resolveFirst(true);
  await Promise.all([first, second]);

  expect(callCount).toBe(2);
  expect(tracker.listActiveThreadIds()).toEqual([]);
  expect(published).toEqual([['thr_origin'], []]);
  tracker.dispose();
});

test('preserves active state across transient RPC failures and clears on recovery poll', async () => {
  vi.useFakeTimers();
  const fake = createFakePort({ thr_origin: true });
  const tracker = createWorkflowActivityTracker(fake.port, { pollIntervalMs: 5_000 });

  await tracker.checkThread('thr_origin');
  expect(tracker.listActiveThreadIds()).toEqual(['thr_origin']);

  fake.setFailIds(['thr_origin']);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(tracker.listActiveThreadIds()).toEqual(['thr_origin']);

  fake.setFailIds([]);
  fake.active.set('thr_origin', false);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(tracker.listActiveThreadIds()).toEqual([]);
  expect(fake.published).toEqual([['thr_origin'], []]);

  const checksAfterClear = fake.checked.length;
  await vi.advanceTimersByTimeAsync(20_000);
  expect(fake.checked.length).toBe(checksAfterClear);

  tracker.dispose();
});

test('every caller during a check waits for the one replacement that starts after it', async () => {
  const probes: ((active: boolean) => void)[] = [];
  const fake = createFakePort();
  const tracker = createWorkflowActivityTracker(
    { ...fake.port, hasActiveRuns: () => new Promise(resolve => { probes.push(resolve); }) },
    { pollIntervalMs: 60_000 },
  );
  const settled: string[] = [];
  const check = (name: string) => tracker.checkThread('thr_origin').then(() => { settled.push(name); });
  const all = [check('first'), check('second'), check('third')];
  probes[0]!(true);
  await vi.waitFor(() => expect(probes).toHaveLength(2));
  expect(settled).toEqual(['first']);
  probes[1]!(false);
  await Promise.all(all);
  expect(probes).toHaveLength(2);
  expect(tracker.listActiveThreadIds()).toEqual([]);
  tracker.dispose();
});

test('retries a failed check for an origin with no known active runs, then stops polling', async () => {
  vi.useFakeTimers();
  const fake = createFakePort({ thr_origin: true });
  fake.setFailIds(['thr_origin']);
  const tracker = createWorkflowActivityTracker(fake.port, { pollIntervalMs: 5_000 });
  await tracker.checkThread('thr_origin');
  expect(tracker.listActiveThreadIds()).toEqual([]);

  fake.setFailIds([]);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(tracker.listActiveThreadIds()).toEqual(['thr_origin']);

  fake.active.set('thr_origin', false);
  await vi.advanceTimersByTimeAsync(5_000);
  const checks = fake.checked.length;
  await vi.advanceTimersByTimeAsync(20_000);
  expect(fake.checked).toHaveLength(checks);
  expect(vi.getTimerCount()).toBe(0);
  tracker.dispose();
});

test('seeds active workflow threads on startup with deduplication', async () => {
  const fake = createFakePort({ thr_1: true, thr_2: false, thr_3: true });
  fake.setCandidates(['thr_3', 'thr_1', 'thr_2', 'thr_1']);
  const tracker = createWorkflowActivityTracker(fake.port, { pollIntervalMs: 60_000 });

  await tracker.seed();
  expect(tracker.listActiveThreadIds()).toEqual(['thr_1', 'thr_3']);
  expect(fake.checked).toEqual(['thr_3', 'thr_1', 'thr_2']);
  expect(fake.published).toEqual([['thr_1', 'thr_3']]);
  tracker.dispose();
});

test('stops polling and ignores late in-flight probes after disposal', async () => {
  vi.useFakeTimers();
  let resolveProbe!: (value: boolean) => void;
  const published: string[][] = [];
  const port: WorkflowActivityPort = {
    hasActiveRuns: () =>
      new Promise<boolean>(resolve => {
        resolveProbe = resolve;
      }),
    listInitialCandidateThreadIds: async () => ({ threadIds: [], complete: true }),
    reportDiscovery: () => {},
    publishActiveThreads: ids => published.push([...ids]),
  };

  const tracker = createWorkflowActivityTracker(port, { pollIntervalMs: 5_000 });
  const pending = tracker.checkThread('thr_origin');
  tracker.dispose();
  resolveProbe(true);
  await pending;

  expect(tracker.listActiveThreadIds()).toEqual([]);
  expect(published).toEqual([]);
});

test('an incomplete discovery is reported, and retried without repeating checks until it completes', async () => {
  vi.useFakeTimers();
  const fake = createFakePort({ thr_2: true });
  fake.setCandidates(['thr_1'], false);
  const tracker = createWorkflowActivityTracker(fake.port, { pollIntervalMs: 5_000 });
  await tracker.seed();
  expect(fake.reported).toEqual([false]);

  await vi.advanceTimersByTimeAsync(5_000);
  expect(fake.checked).toEqual(['thr_1']);
  fake.setCandidates(['thr_1', 'thr_2']);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(fake.reported.at(-1)).toBe(true);
  expect(fake.checked).toEqual(['thr_1', 'thr_2']);
  expect(tracker.listActiveThreadIds()).toEqual(['thr_2']);
  tracker.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

test('a discovery that throws counts as incomplete', async () => {
  vi.useFakeTimers();
  const fake = createFakePort();
  let online = false;
  const tracker = createWorkflowActivityTracker({ ...fake.port, listInitialCandidateThreadIds: async () => {
    if (!online) throw new Error('Offline');
    return { threadIds: [], complete: true };
  } }, { pollIntervalMs: 5_000 });
  await tracker.seed();
  expect(fake.reported).toEqual([false]);
  online = true;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(fake.reported).toEqual([false, true]);
  // Nothing is active or unresolved, so polling stops.
  expect(vi.getTimerCount()).toBe(0);
  tracker.dispose();
});
