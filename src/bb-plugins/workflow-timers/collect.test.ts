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
        id: 'run-1', threadId: null, error: 'Exit 1', startedAt: start, finishedAt: start + 100, status: 'failed', output: 'line 3: invalid' + 'x'.repeat(8000),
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
      return { runs: [{ id: 'run-1', threadId: null, error: 'Exit 1', startedAt: start, finishedAt: start + 10, status: 'failed', output: 'Compile failed' }] };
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

test('counts each pending request by what it asks for', async () => {
  const plugin = (pluginId: string, rendererId: string, data: unknown) =>
    ({ status: 'pending', origin: { kind: 'plugin', pluginId, rendererId }, payload: { kind: 'plugin', title: 'Demo', data } });
  const executor = { appName: 'Tracker', tool: 'create' };
  const { bb } = createFakePluginHost({ sdk: {
    plugins: { callRpc: () => ({ automations: [] }) },
    threads: {
      list: () => [{ ...makeThreadResponse({ id: 'review', status: 'active' }), hasPendingInteraction: true }],
      interactions: { list: () => [
        { status: 'pending', payload: { kind: 'approval' } },
        plugin('claude-connectors', 'connector-approval', { connector: 'Calendar', tool: 'create' }),
        plugin('executor', 'executor-approval', { ...executor, kind: 'approval', arguments: {} }),
        plugin('executor', 'executor-approval', { ...executor, kind: 'input', fields: [] }),
        plugin('provider-codex', 'async-question', { questions: [] }),
        plugin('secrets', 'secret-request', {}),
        plugin('demo', 'form', {}),
        { ...plugin('demo', 'form', {}), status: 'resolved' },
      ] },
    },
  } });
  expect((await activitySource(bb.sdk).read(null)).items).toMatchObject([{ approvals: 3, questions: 2, requests: 2 }]);
});

test('rows name the project of their thread, and a call without a thread takes the project of its run', async () => {
  const call = { label: 'Build', status: 'running', startedAt: 0, finishedAt: null, error: null };
  const { bb } = createFakePluginHost({ sdk: {
    projects: { list: () => [{ id: 'atlas', name: 'Atlas' }] },
    plugins: { callRpc: ({ method }) => method === 'workflowActiveRuns' ? { runs: [{
      id: 'release', name: 'Release', status: 'running', startedAt: 0, finishedAt: null, error: null, phases: [],
      unphasedCalls: [{ ...call, id: 'a', childThreadId: 'worker' }, { ...call, id: 'b', childThreadId: null }, { ...call, id: 'c', childThreadId: 'archived' }],
    }] } : { automations: [] } },
    threads: {
      list: () => [makeThreadResponse({ id: 'origin', projectId: 'atlas' }), makeThreadResponse({ id: 'worker', projectId: 'atlas' })],
      events: { list: () => [] },
    },
  } });
  const source = activitySource(bb.sdk);
  await source.check('origin');
  const { items, partial } = await source.read(null);
  expect(partial).toBe(false);
  expect(items).toHaveLength(4);
  for (const row of items) expect(row).toMatchObject({ projectId: 'atlas', projectName: 'Atlas', runId: 'release' });
});

test('a missing project name leaves the ID and never marks the activity as incomplete', async () => {
  const { bb } = createFakePluginHost({ sdk: {
    projects: { list: () => { throw new Error('Offline'); } },
    plugins: { callRpc: () => ({ automations: [] }) },
    threads: {
      list: () => [{ ...makeThreadResponse({ id: 'review', projectId: 'atlas' }), hasPendingInteraction: true }],
      interactions: { list: () => [] },
    },
  } });
  expect(await activitySource(bb.sdk).read(null)).toMatchObject({ partial: false, items: [{ projectId: 'atlas', projectName: null }] });
});

interface Run { id: string; threadId: string | null; status: string; startedAt: number; finishedAt: number | null; error: string | null; output: string | null }
function automationHost(automation: object, runs: () => Run[]) {
  return createFakePluginHost({ sdk: {
    threads: { list: () => [] },
    plugins: { callRpc: ({ method }) => method === 'automations_runs' ? { runs: runs() } : { automations: [{
      automation: { id: 'lint', projectId: 'atlas', name: 'Lint', enabled: true, lastRunStatus: 'failed', lastRunThreadId: 'old', ...automation },
      project: { id: 'atlas', name: 'Atlas' },
    }] } },
  } });
}

test('two failures in a row are two rows, even when a manual run leaves the last scheduled time unchanged', async () => {
  vi.useFakeTimers();
  const start = Date.now();
  const automation = { lastRunAt: start, updatedAt: start };
  let runs: Run[] = [{ id: 'run-1', threadId: null, status: 'failed', startedAt: start, finishedAt: start, error: 'Exit 1', output: 'First' }];
  const { bb } = automationHost(automation, () => runs);
  const source = activitySource(bb.sdk);
  const [first] = (await source.read(null)).items;
  expect(first).toMatchObject({ id: 'automation/lint/' + start, runId: 'run-1', threadId: null, error: 'Exit 1\nFirst', projectId: 'atlas', projectName: 'Atlas' });
  vi.advanceTimersByTime(5000);
  const again = Date.now();
  automation.updatedAt = again;
  runs = [{ ...runs[0], id: 'run-2', startedAt: again, finishedAt: again, output: 'Second' }, ...runs];
  const { items } = await source.read(null);
  expect(items).toMatchObject([{ id: 'automation/lint/' + again, runId: 'run-2', error: 'Exit 1\nSecond' }]);
});

test('a manual failure during an outage never borrows the identity, time or thread of the scheduled run', async () => {
  vi.useFakeTimers();
  const start = Date.now();
  const automation = { lastRunAt: start, updatedAt: start, lastRunThreadId: 'scheduled', lastError: 'Exit 1' };
  const scheduled: Run = { id: 'run-1', threadId: 'scheduled', status: 'failed', startedAt: start, finishedAt: start, error: 'Exit 1', output: null };
  let runs: Run[] | null = [scheduled];
  const { bb } = automationHost(automation, () => {
    if (!runs) throw new Error('Offline');
    return runs;
  });
  const source = activitySource(bb.sdk);
  const [first] = (await source.read(null)).items;
  expect(first).toMatchObject({ runId: 'run-1', threadId: 'scheduled' });
  expect(first.summaryId).toBeDefined();

  vi.advanceTimersByTime(5000);
  const again = Date.now();
  // BB keeps the scheduled time, and the thread too when the manual run has none.
  Object.assign(automation, { updatedAt: again, lastError: 'Exit 2' });
  runs = null;
  const outage = await source.read(null);
  expect(outage).toMatchObject({ partial: true, items: [{ runId: null, threadId: null, start: null, error: 'Exit 2' }] });
  expect(outage.items[0].id).not.toBe(first.id);

  vi.advanceTimersByTime(5000);
  runs = [{ ...scheduled, id: 'run-2', threadId: null, startedAt: again, finishedAt: again, error: 'Exit 2', output: 'Manual' }, scheduled];
  const recovered = await source.read(null);
  expect(recovered).toMatchObject({ partial: false, items: [{ runId: 'run-2', threadId: null, start: again, error: 'Exit 2\nManual' }] });
  expect([first.id, outage.items[0].id]).not.toContain(recovered.items[0].id);
  // The run stays tied to its own summary, never to that of the earlier failure.
  expect(recovered.items[0].summaryId).toBe(outage.items[0].id);
  expect(first.summaryId).not.toBe(outage.items[0].id);
});

test('a manual failure shows during an outage even when the last scheduled run is old, then expires', async () => {
  vi.useFakeTimers();
  const { bb } = automationHost({ lastRunAt: Date.now() - 7_200_000, updatedAt: Date.now() }, () => { throw new Error('Offline'); });
  const source = activitySource(bb.sdk);
  expect((await source.read(null)).items).toHaveLength(1);
  vi.advanceTimersByTime(3_700_000);
  expect((await source.read(null)).items).toEqual([]);
});

test('a disabled one-off failure appears, and expires an hour after it finished', async () => {
  vi.useFakeTimers();
  const start = Date.now() - 3_000_000;
  const finished = Date.now();
  const run = { id: 'run-1', threadId: 'nightly', status: 'failed', startedAt: start, finishedAt: finished, error: null, output: null };
  const { bb } = automationHost({ enabled: false, trigger: { triggerType: 'once' }, lastRunAt: start, updatedAt: finished }, () => [run]);
  const source = activitySource(bb.sdk);
  expect((await source.read(null)).items).toMatchObject([{ threadId: 'nightly', end: finished }]);
  vi.advanceTimersByTime(3_000_000);
  expect((await source.read(null)).items).toHaveLength(1);
  vi.advanceTimersByTime(700_000);
  expect((await source.read(null)).items).toEqual([]);
});

test('editing an automation does not bring back an old failure', async () => {
  const start = Date.now() - 7_200_000;
  const run = { id: 'run-1', threadId: null, status: 'failed', startedAt: start, finishedAt: start + 1000, error: null, output: null };
  const { bb } = automationHost({ lastRunAt: start, updatedAt: Date.now() }, () => [run]);
  expect((await activitySource(bb.sdk).read(null)).items).toEqual([]);
});

test('a forced read skips the cache, and a burst shares the one scan that has not started', async () => {
  let scans = 0;
  let release = () => {};
  let gate: Promise<void> | null = null;
  const { bb } = createFakePluginHost({ sdk: {
    plugins: { callRpc: () => ({ automations: [] }) },
    threads: { list: async () => { scans++; await gate; return []; } },
  } });
  const source = activitySource(bb.sdk);
  await source.read(null);
  await source.read(null);
  expect(scans).toBe(1);
  await source.read(null, { force: true });
  expect(scans).toBe(2);
  gate = new Promise(resolve => { release = resolve; });
  const first = source.read(null, { force: true });
  await vi.waitFor(() => expect(scans).toBe(3));
  // That scan may have missed what changed since, so the next four share one more.
  const reads = Array.from({ length: 4 }, () => source.read(null, { force: true }));
  release();
  await Promise.all([first, ...reads]);
  expect(scans).toBe(4);
});

test('runs that cannot be read mark activity as partial until a check succeeds', async () => {
  let online = true;
  const running = { id: 'release', name: 'Release', status: 'running', startedAt: 0, finishedAt: null, error: null, phases: [], unphasedCalls: [] };
  const { bb } = createFakePluginHost({ sdk: {
    threads: { list: () => [] },
    plugins: { callRpc: ({ method, input }) => {
      if (method !== 'workflowActiveRuns') return { automations: [] };
      if (!online) throw new Error('Offline');
      return { runs: (input as { threadId: string }).threadId === 'owner' ? [running] : [] };
    } },
  } });
  const changed = vi.fn();
  const source = activitySource(bb.sdk, changed);
  await source.check('owner');
  expect(await source.read(null)).toMatchObject({ partial: false, items: [{ id: 'release' }] });
  changed.mockClear();

  online = false;
  await expect(source.check('owner')).rejects.toThrow('Offline');
  await expect(source.check('owner')).rejects.toThrow('Offline');
  await expect(source.check('other')).rejects.toThrow('Offline');
  expect(changed).toHaveBeenCalledTimes(2);
  // The cached runs still show, and the shared snapshot does not hide the failure.
  expect(await source.read(null)).toMatchObject({ partial: true, items: [{ id: 'release' }] });
  expect(await source.read(null, { force: true })).toMatchObject({ partial: true });

  online = true;
  await source.check('owner');
  expect(await source.read(null)).toMatchObject({ partial: true });
  await source.check('other');
  expect(changed).toHaveBeenCalledTimes(4);
  expect(await source.read(null)).toMatchObject({ partial: false });
});

const publish = { id: 'publish', label: 'Publish', childThreadId: 'worker', status: 'running', startedAt: 0, finishedAt: null, error: null };
const release = {
  id: 'release', name: 'Release', status: 'running', startedAt: 0, finishedAt: null, error: null, currentPhase: 'Ship',
  phases: [{ title: 'Ship', detail: null, calls: [publish] }], unphasedCalls: [],
};

test('an unreadable worker is marked and keeps its last known event until a read succeeds', async () => {
  vi.useFakeTimers();
  let online = true;
  const { bb } = createFakePluginHost({ sdk: {
    plugins: { callRpc: ({ method }) => method === 'workflowActiveRuns' ? { runs: [release] } : { automations: [] } },
    threads: { list: () => [], events: { list: () => {
      if (!online) throw new Error('Offline');
      return [{ createdAt: 50 }];
    } } },
  } });
  const source = activitySource(bb.sdk);
  await source.check('origin');
  const worker = async () => {
    const { items, partial } = await source.read(null, { force: true });
    return { ...items.find(row => row.kind === 'worker'), partial };
  };
  const healthy = await worker();
  expect(healthy).toMatchObject({ last: 50, partial: false });
  expect(healthy.eventUnreadable).toBeUndefined();
  online = false;
  expect(await worker()).toMatchObject({ last: 50, eventUnreadable: true, partial: true });
  online = true;
  expect((await worker()).eventUnreadable).toBeUndefined();
});

test('rows below a phase take the project of their run', async () => {
  const { bb } = createFakePluginHost({ sdk: {
    projects: { list: () => [{ id: 'atlas', name: 'Atlas' }] },
    plugins: { callRpc: ({ method }) => method === 'workflowActiveRuns'
      ? { runs: [{ ...release, phases: [{ title: 'Ship', detail: null, calls: [{ ...publish, childThreadId: null }] }] }] } : { automations: [] } },
    threads: { list: () => [makeThreadResponse({ id: 'origin', projectId: 'atlas' })], events: { list: () => [] } },
  } });
  const source = activitySource(bb.sdk);
  await source.check('origin');
  const { items } = await source.read(null);
  expect(items.map(row => [row.kind, row.projectName])).toEqual([['workflow', 'Atlas'], ['phase', 'Atlas'], ['worker', 'Atlas']]);
});

function finishedHost(read: () => object | null) {
  const views: unknown[] = [];
  const { bb } = createFakePluginHost({ sdk: {
    plugins: { callRpc: ({ method, input }) => {
      if (method === 'automations_overview') return { automations: [] };
      if ((input as { runId: string | null }).runId === null) return { run: null };
      views.push(input);
      return { run: read() };
    } },
    threads: {
      list: () => [],
      getPluginMetadata: ({ threadId, pluginId }) => pluginId === 'workflows' && threadId === 'worker'
        ? { workflowWorker: 1, runId: 'release', callId: 'publish', originThreadId: 'origin' } : {},
    },
  } });
  return { source: activitySource(bb.sdk), views };
}

test('a worker keeps the siblings of its finished run, which never rejoins the activity', async () => {
  const done = { ...publish, status: 'succeeded', finishedAt: 10 };
  const { source, views } = finishedHost(() => ({ ...release, status: 'succeeded', finishedAt: 10, phases: [{ title: 'Ship', detail: null,
    calls: [done, { ...done, id: 'tag', childThreadId: 'tagger' }] }] }));
  expect((await source.lineage('worker'))?.map(row => row.threadId)).toEqual(['origin', null, 'worker', 'tagger']);
  expect(await source.read('worker')).toEqual({ items: [], partial: false });
  await source.lineage('worker');
  // A finished run cannot change, so one read is enough.
  expect(views).toEqual([{ threadId: 'origin', runId: 'release' }]);
  expect(await source.lineage('other')).toEqual([]);
});

test('a missing run leaves no breadcrumb and never marks the activity as incomplete', async () => {
  const { source } = finishedHost(() => { throw new Error('This workflow run is not available in this thread'); });
  expect(await source.lineage('worker')).toBeNull();
  expect(await source.read('worker')).toEqual({ items: [], partial: false });
});

test('one deadline covers the whole breadcrumb lookup, and the activity never waits for it', async () => {
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  const signals: unknown[] = [];
  const { bb } = createFakePluginHost({ sdk: {
    plugins: { callRpc: ({ method }) => method === 'automations_overview' ? { automations: [] } : { run: null } },
    threads: {
      list: () => [],
      getPluginMetadata: ({ signal }) => {
        signals.push(signal);
        return new Promise((_, reject) => { signal?.addEventListener('abort', () => reject(new Error('Timed out'))); });
      },
    },
  } });
  try {
    const source = activitySource(bb.sdk);
    const lookup = source.lineage('worker');
    expect(await source.read('worker')).toEqual({ items: [], partial: false });
    expect(signals).toEqual([deadline.signal]);
    deadline.abort();
    expect(await lookup).toBeNull();
  } finally { timeout.mockRestore(); }
});
