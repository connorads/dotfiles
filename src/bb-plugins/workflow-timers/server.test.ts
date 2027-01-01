import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { afterEach, expect, test, vi } from 'vitest';
import plugin from './server';

afterEach(() => { vi.useRealTimers(); });

const call = { id: 'build', label: 'Build', childThreadId: 'worker', startedAt: 0, finishedAt: null, error: null };
const run = { id: 'release', name: 'Release', status: 'running', startedAt: 0, finishedAt: null, error: null, phases: [] };
const worker = makeThreadResponse({ id: 'worker', visibility: 'hidden', originPluginId: 'workflows', lifecycleOwnerThreadId: 'origin' });

function load() {
  let status = 'running';
  /** Holds each run view after it was read, as a slow RPC would. */
  let held: (() => void)[] | null = null;
  const host = createFakePluginHost({ sdk: {
    projects: { list: () => [] },
    plugins: { callRpc: async ({ method }) => {
      if (method !== 'workflowActiveRuns') return method === 'workflowRunView' ? { run: null } : { automations: [] };
      const view = { runs: [{ ...run, unphasedCalls: [{ ...call, status }] }] };
      await (held && new Promise<void>(resolve => { held?.push(resolve); }));
      return view;
    } },
    threads: { list: () => [], events: { list: () => [] } },
  } });
  plugin(host.bb);
  const { harness } = host;
  return {
    harness, finish: () => { status = 'succeeded'; },
    hold: () => {
      const gates: (() => void)[] = [];
      held = gates;
      return gates;
    },
    states: async () => {
      const result = await harness.callRpc('activity', { threadId: null });
      return (result as { items: { state: string }[] }).items.map(row => row.state);
    },
    changes: () => harness.realtimeSignals.filter(entry => entry.channel === 'activity-changed').length,
  };
}

test.each(['thread.idle', 'thread.failed', 'thread.archived', 'thread.deleted'] as const)(
  'a worker that ends with %s drops at once, while its run continues', async event => {
    const { harness, states, finish, changes } = load();
    await harness.emitThreadEvent('thread.created', { thread: worker });
    await expect.poll(states).toEqual(['running', 'running']);
    const before = changes();
    finish();
    await harness.emitThreadEvent(event, { thread: worker, lastAssistantText: null, error: null });
    await expect.poll(changes).toBeGreaterThan(before);
    // Well inside the four-second cache.
    expect(await states()).toEqual(['running', 'succeeded']);
  });

test('a thread outside any workflow still refreshes activity when it ends', async () => {
  const { harness, changes } = load();
  const thread = makeThreadResponse({ id: 'helper', visibility: 'hidden', originPluginId: 'bb-codemode' });
  await harness.emitThreadEvent('thread.idle', { thread, lastAssistantText: null });
  expect(changes()).toBe(1);
});

test('overlapping ends announce only once the run view has caught up', async () => {
  const { harness, states, finish, changes, hold } = load();
  const end = { thread: worker, lastAssistantText: null, error: null };
  await harness.emitThreadEvent('thread.created', { thread: worker });
  await expect.poll(states).toEqual(['running', 'running']);
  const before = changes();
  const held = hold();
  await harness.emitThreadEvent('thread.active', { thread: worker });
  await expect.poll(() => held.length).toBe(1);
  finish();
  await harness.emitThreadEvent('thread.idle', end);
  await harness.emitThreadEvent('thread.archived', end);
  held[0]();
  await expect.poll(() => held.length).toBe(2);
  expect(changes()).toBe(before);
  held[1]();
  await expect.poll(changes).toBeGreaterThan(before);
  expect(await states()).toEqual(['running', 'succeeded']);
});

test('a run view that settles after its worker ended signals the change, though the origin stays active', async () => {
  const { harness, states, finish, changes } = load();
  await harness.emitThreadEvent('thread.created', { thread: worker });
  await expect.poll(states).toEqual(['running', 'running']);
  await harness.emitThreadEvent('thread.idle', { thread: worker, lastAssistantText: null });
  await expect.poll(states).toEqual(['running', 'running']);
  const before = changes();
  finish();
  await harness.emitThreadEvent('thread.active', { thread: makeThreadResponse({ id: 'origin' }) });
  await expect.poll(changes).toBe(before + 1);
  expect(await states()).toEqual(['running', 'succeeded']);
});

test('a failed discovery marks activity as incomplete until a retry reads every list', async () => {
  vi.useFakeTimers();
  let online = false;
  const host = createFakePluginHost({ sdk: {
    projects: { list: () => [] },
    plugins: { callRpc: ({ method }) => method === 'workflowActiveRuns' ? { runs: [] } : { automations: [] } },
    threads: { list: input => {
      if (!online && input?.originPluginId === 'workflows') throw new Error('Offline');
      return [];
    } },
  } });
  plugin(host.bb);
  const { harness } = host;
  const service = harness.runService('workflow-activity');
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(await harness.callRpc('activity', { threadId: null })).toMatchObject({ partial: true });
    online = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await harness.callRpc('activity', { threadId: null })).toMatchObject({ partial: false });
    // Completion reaches open windows without waiting for their next poll.
    expect(harness.realtimeSignals.filter(entry => entry.channel === 'activity-changed')).toHaveLength(1);
  } finally {
    await harness.dispose();
    await service.done;
  }
});

test('activity is incomplete until the runs of every starting thread have been checked', async () => {
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const host = createFakePluginHost({ sdk: {
    projects: { list: () => [] },
    plugins: { callRpc: async ({ method }) => {
      if (method !== 'workflowActiveRuns') return { automations: [] };
      await held;
      return { runs: [] };
    } },
    threads: { list: () => [makeThreadResponse({ id: 'origin' })] },
  } });
  plugin(host.bb);
  const { harness } = host;
  const read = () => harness.callRpc('activity', { threadId: null });
  expect(await read()).toMatchObject({ items: [], partial: true });
  const service = harness.runService('workflow-activity');
  try {
    await expect.poll(() => harness.sdk.callsTo('plugins.callRpc').length).toBeGreaterThan(1);
    expect(await read()).toMatchObject({ items: [], partial: true });
    release();
    await expect.poll(async () => (await read() as { partial: boolean }).partial).toBe(false);
  } finally {
    await harness.dispose();
    await service.done;
  }
});
