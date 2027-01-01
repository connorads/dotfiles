import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { afterEach, expect, test, vi } from 'vitest';
import { activitySource } from './collect';

afterEach(() => { vi.useRealTimers(); });

test('collects actual worker pending requests once, preserves them during outages, then retires resolved alerts', async () => {
  const run = {
    id: 'release', status: 'running', name: 'Release', startedAt: 0, finishedAt: null, error: null, phases: [],
    unphasedCalls: [{ id: 'publish', label: 'Publish', childThreadId: 'worker', status: 'running', startedAt: 100, finishedAt: null, error: null }],
  };
  vi.useFakeTimers();
  let mode = 'pending';
  const { bb } = createFakePluginHost({ sdk: {
    plugins: { callRpc: ({ method }) => {
      if (method === 'workflowActiveRuns') return { runs: mode === 'finished' ? [] : [run] };
      if (method === 'workflowRunView') return { run: { ...run, status: 'failed', error: 'Compile failed', finishedAt: Date.now(), unphasedCalls: [] } };
      return { automations: [] };
    } },
    threads: {
      list: () => [{ ...makeThreadResponse({ id: 'worker' }), hasPendingInteraction: mode === 'pending' || mode === 'offline' }],
      events: { list: () => [{ createdAt: 201 }] },
      interactions: { list: ({ threadId }) => {
        if (mode === 'offline') throw new Error('Offline');
        return threadId === 'worker' && mode === 'pending'
          ? [{ status: 'pending', payload: { kind: 'approval' } }, { status: 'resolved', payload: { kind: 'approval' } }] : [];
      } },
    },
  } });
  const source = activitySource(bb.sdk);
  expect(await source.check('origin')).toBe(true);
  expect((await source.read(null)).items[1]).toMatchObject({ approvals: 1, last: 201 });
  vi.advanceTimersByTime(5000);
  mode = 'offline';
  const stale = await source.read(null);
  expect(stale.partial).toBe(true);
  expect(stale.items[1].approvals).toBe(1);
  vi.advanceTimersByTime(5000);
  mode = 'resolved';
  expect((await source.read(null)).items[1].approvals).toBe(0);
  mode = 'finished';
  expect(await source.check('origin')).toBe(false);
  expect((await source.read(null)).items).toMatchObject([{ state: 'failed', error: 'Compile failed' }]);
});

test('enriches failed scripts with bounded output from the matching latest run', async () => {
  const start = Date.now() - 100;
  const { bb } = createFakePluginHost({ sdk: {
    threads: { list: () => [] },
    plugins: { callRpc: ({ method }) => {
      if (method === 'automations_overview') return { automations: [{ automation: {
        id: 'lint', projectId: 'project', name: 'Lint', lastRunStatus: 'failed', enabled: true, lastRunAt: start, lastError: 'Exit 1',
      } }] };
      if (method === 'automations_runs') return { runs: [{
        startedAt: start, finishedAt: start + 100, status: 'failed', output: 'line 3: invalid' + 'x'.repeat(8000),
      }] };
      throw new Error('Unexpected request');
    } },
  } });
  const { items } = await activitySource(bb.sdk).read(null);
  expect(items[0].error).toContain('line 3: invalid');
  expect(items[0].error?.length).toBeLessThan(2000);
  expect(items[0].end).toBe(start + 100);
});

test('pages all projects and only reads interactions for flagged threads', async () => {
  const first = Array.from({ length: 100 }, (_, i) => makeThreadResponse({ id: String(i) }));
  const root = { ...makeThreadResponse({ id: 'review', status: 'active' }), hasPendingInteraction: true };
  const worker = makeThreadResponse({ id: 'worker', parentThreadId: root.id, status: 'active' });
  const { bb, harness } = createFakePluginHost({ sdk: {
    plugins: { callRpc: () => ({ automations: [] }) },
    threads: {
      list: ({ offset = 0, limit = 100 } = {}) => [...first, root, worker].slice(offset, offset + limit),
      events: { list: () => [] },
      interactions: { list: () => [{ status: 'pending', payload: { kind: 'approval' } }] },
    },
  } });
  const result = await activitySource(bb.sdk).read(null);
  expect(result.partial).toBe(false);
  expect(result.items.find(row => row.threadId === 'review')?.approvals).toBe(1);
  expect(result.items.find(row => row.threadId === 'worker')?.parentId).toBe('thread/review');
  expect(harness.sdk.callsTo('threads.interactions.list')).toHaveLength(1);
});

test('windows share work, keep selected lookups separate and cache missing script output until the next run', async () => {
  vi.useFakeTimers();
  let start = Date.now();
  const views: unknown[] = [];
  let lookups = 0;
  const { bb, harness } = createFakePluginHost({ sdk: {
    threads: { list: () => [] },
    plugins: { callRpc: ({ method, input }) => {
      if (method === 'workflowRunView') { views.push(input); return { run: null }; }
      if (method === 'automations_runs') { lookups++; return { runs: [] }; }
      return { automations: [{ automation: {
        id: 'lint', projectId: 'project', name: 'Lint', enabled: true, lastRunStatus: 'failed', lastRunAt: start,
      } }] };
    } },
  } });
  const source = activitySource(bb.sdk);
  await Promise.all([source.read('first'), source.read('second')]);
  await source.read(null);
  expect(harness.sdk.callsTo('threads.list')).toHaveLength(1);
  expect(views).toEqual([{ threadId: 'first', runId: null }, { threadId: 'second', runId: null }]);
  vi.advanceTimersByTime(5000);
  await source.read(null);
  expect(harness.sdk.callsTo('threads.list')).toHaveLength(2);
  expect(lookups).toBe(1);
  vi.advanceTimersByTime(5000);
  start = Date.now();
  await source.read(null);
  expect(lookups).toBe(2);
});

test('pending interaction invalidates a read in flight without overlapping scans or attributing it to a missing worker', async () => {
  let release = () => {};
  const firstScan = new Promise<void>(resolve => { release = resolve; });
  let scans = 0;
  const { bb } = createFakePluginHost({ sdk: {
    plugins: { callRpc: ({ method }) => method === 'workflowActiveRuns' ? { runs: [{
      id: 'release', name: 'Release', status: 'running', startedAt: 0, finishedAt: null, error: null, phases: [],
      unphasedCalls: [{ id: 'no-host', label: 'Build', childThreadId: null, status: 'running', startedAt: 0, finishedAt: null, error: null }],
    }] } : { automations: [] } },
    threads: {
      list: async () => {
        if (++scans === 1) { await firstScan; return []; }
        return [{ ...makeThreadResponse({ id: 'origin', status: 'active' }), hasPendingInteraction: true }];
      },
      interactions: { list: () => [{ status: 'pending', payload: { kind: 'approval' } }] },
    },
  } });
  const source = activitySource(bb.sdk);
  await source.check('origin');
  const first = source.read(null);
  source.invalidate();
  const next = source.read(null);
  expect(scans).toBe(1);
  release();
  expect((await first).items).toHaveLength(2);
  const updated = await next;
  expect(updated.items.map(item => item.approvals)).toEqual([0, 0, 1]);
  expect(updated.partial).toBe(false);
  await source.read(null);
  expect(scans).toBe(2);
});

test('concurrent windows receive the same enriched output and retry failed lookups', async () => {
  vi.useFakeTimers();
  const start = Date.now();
  let attempts = 0;
  let finish = () => {};
  const output = new Promise<void>(resolve => { finish = resolve; });
  const { bb } = createFakePluginHost({ sdk: {
    threads: { list: () => [] },
    plugins: { callRpc: async ({ method }) => {
      if (method === 'automations_overview') return { automations: [{ automation: {
        id: 'check', projectId: 'project', name: 'Check', enabled: true, lastRunStatus: 'failed',
        lastRunAt: start, lastError: 'Exit 1',
      } }] };
      if (method !== 'automations_runs') throw new Error('Unexpected request');
      if (++attempts === 1) throw new Error('Unavailable');
      await output;
      return { runs: [{ startedAt: start, finishedAt: start + 10, status: 'failed', output: 'Compile failed' }] };
    } },
  } });
  const source = activitySource(bb.sdk);
  expect(await source.read(null)).toMatchObject({ partial: true, items: [{ error: 'Exit 1' }] });
  vi.advanceTimersByTime(5000);
  const a = source.read(null);
  const b = source.read(null);
  finish();
  for (const result of await Promise.all([a, b])) {
    expect(result).toMatchObject({ partial: false, items: [{ error: 'Exit 1\nCompile failed' }] });
  }
  expect(attempts).toBe(2);
  vi.advanceTimersByTime(3600000);
  expect((await source.read(null)).items).toEqual([]);
});
