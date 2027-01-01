import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import plugin, { rpcContract } from '../server.ts';

const hour = 3_600_000;
const request = (id: string, at: number) => ({ kind: 'usage' as const, id,
  sample: { at, prompt: 100_000, read: 99_000, write: 1_000, ttlMs: hour, model: 'sample-model' } });

/** A Claude thread whose transcript read is scripted one sync at a time. */
function claudeThread(saved?: unknown) {
  const thread = makeThreadResponse({ id: 'thread-sample', providerId: 'claude-code', environmentId: 'env-sample' });
  let hasIdentity = true;
  let read: () => unknown = () => ({ offset: 0, items: [] });
  const { bb, harness } = createFakePluginHost({
    sdk: {
      threads: {
        get: async () => thread,
        events: { list: async ({ types }: { types?: string[] }) => hasIdentity && types?.includes('thread/identity') ? [{
          id: 'identity', type: 'thread/identity', threadId: thread.id, seq: 1, createdAt: 1,
          scope: { kind: 'thread' }, data: { providerThreadId: 'session-sample' },
        }] : [] },
      },
      environments: { get: async () => ({ hostId: 'host-sample' }) },
    } as never,
    experimental_callHostRpc: () => read(),
  });
  return {
    harness,
    async start() {
      if (saved !== undefined) await bb.storage.kv.set(`thread:${thread.id}`, saved);
      plugin(bb);
    },
    async sync(next: () => unknown) {
      read = next;
      await harness.behavior.emitThreadEvent('thread.idle', { thread, lastAssistantText: null });
      await new Promise(resolve => setTimeout(resolve, 5));
    },
    setIdentity: (known: boolean) => { hasIdentity = known; },
    setEnvironment: (environmentId: string | null) => { thread.environmentId = environmentId; },
    async reading() { return rpcContract.thread.output.parse(await harness.behavior.callRpc('thread', { threadId: thread.id })); },
    changes: () => harness.inspection.realtimeSignals.length,
  };
}
const offline = () => { throw new Error('Host offline'); };

test('a failed Claude sync keeps the saved reading, marks it stale with its own time, and recovers on the next sync', async () => {
  const claude = claudeThread();
  try {
    await claude.start();
    const before = Date.now();
    await claude.sync(() => ({ offset: 10, items: [request('a', 1_000)] }));
    const fresh = await claude.reading();
    assert.equal(fresh?.stale, false);
    assert.ok(fresh.updatedAt >= before && fresh.updatedAt <= Date.now());

    const changes = claude.changes();
    await claude.sync(offline);
    const stale = await claude.reading();
    assert.deepEqual(stale, { ...fresh, stale: true });
    assert.equal(claude.changes(), changes + 1, 'open chips hear that the reading went stale');
    await claude.sync(offline);
    assert.equal(claude.changes(), changes + 1, 'a repeat failure changes nothing on screen');

    // Nothing new in the transcript still proves the reading current.
    await claude.sync(() => ({ offset: 10, items: [] }));
    const recovered = await claude.reading();
    assert.equal(recovered?.stale, false);
    assert.equal(recovered.history.length, 1);
    assert.equal(claude.changes(), changes + 2);
  } finally { await claude.harness.lifecycle.dispose(); }
});

for (const [lost, set] of [
  ['identity event', (claude: ReturnType<typeof claudeThread>, known: boolean) => claude.setIdentity(known)],
  ['environment', (claude: ReturnType<typeof claudeThread>, known: boolean) => claude.setEnvironment(known ? 'env-sample' : null)],
] as const) {
  test(`a thread that loses its ${lost} keeps its reading, marked stale until a sync succeeds`, async () => {
    const claude = claudeThread();
    try {
      await claude.start();
      await claude.sync(() => ({ offset: 10, items: [request('a', 1_000)] }));
      const fresh = await claude.reading();
      const changes = claude.changes();
      set(claude, false);
      await claude.sync(() => ({ offset: 10, items: [] }));
      assert.deepEqual(await claude.reading(), { ...fresh, stale: true });
      await claude.sync(() => ({ offset: 10, items: [] }));
      assert.equal(claude.changes(), changes + 1, 'only the change to stale is announced');
      set(claude, true);
      await claude.sync(() => ({ offset: 10, items: [] }));
      assert.equal((await claude.reading())?.stale, false);
    } finally { await claude.harness.lifecycle.dispose(); }
  });
}

test('an account switch on a stale reading leaves it stale, because no sync succeeded', async () => {
  const claude = claudeThread();
  try {
    await claude.start();
    await claude.sync(() => ({ offset: 10, items: [request('a', 1_000)] }));
    await claude.sync(offline);
    const stale = await claude.reading();
    await claude.harness.behavior.callRpc('invalidate', { threadId: 'thread-sample' });
    const switched = await claude.reading();
    assert.equal(switched?.stale, true);
    assert.equal(switched.updatedAt, stale?.updatedAt);
    assert.notEqual(switched.invalidatedAt, null);
  } finally { await claude.harness.lifecycle.dispose(); }
});

test('a first sync that fails has no reading to call stale', async () => {
  const claude = claudeThread();
  try {
    await claude.start();
    await claude.sync(offline);
    assert.equal(await claude.reading(), null);
  } finally { await claude.harness.lifecycle.dispose(); }
});

test('a reading saved without a time is dated by its last request', async () => {
  const { sample } = request('a', 5_000);
  const claude = claudeThread({ sequence: 0, sessionId: 'session-sample', offset: 10, lastId: 'a',
    state: { last: sample, ttlMs: hour, prompt: 100_000, read: 99_000, misses: 0, missedTokens: 0, lastMiss: null } });
  try {
    await claude.start();
    assert.equal((await claude.reading())?.updatedAt, 5_000);
    await claude.sync(offline);
    const stale = await claude.reading();
    assert.equal(stale?.stale, true);
    assert.equal(stale.updatedAt, 5_000);
  } finally { await claude.harness.lifecycle.dispose(); }
});
