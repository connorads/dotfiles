import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import type { Dirt } from '../contracts.ts';
import plugin from '../server.ts';

const clean: Dirt = { files: 0, conflicted: 0, staged: 0, unstaged: 0, untracked: 0, operation: null };
const dirty: Dirt = { ...clean, files: 2, untracked: 2 };

function setup(t: TestContext) {
  const state = { answer: async (): Promise<Dirt> => clean };
  const { bb, harness } = createFakePluginHost({
    sdk: { environments: { get: async ({ environmentId }) => ({
      id: environmentId, hostId: 'host', path: environmentId === 'missing' ? null : `/${environmentId}`,
      environmentProviderId: environmentId === 'project' ? 'project-checkout' : 'git-worktree',
      managed: environmentId !== 'adopted' && environmentId !== 'project',
      status: environmentId === 'pending' ? 'creating' : 'ready',
    }) } },
    experimental_callHostRpc: async () => state.answer(),
  });
  plugin(bb);
  t.after(() => harness.lifecycle.dispose());
  const { behavior, inspection } = harness;
  const thread = makeThreadResponse({ environmentId: 'a' });
  return {
    state, calls: harness.experimental_hostRpcCalls, invalidations: inspection.experimental_rpcInvalidations,
    read: (...keys: string[]) => behavior.callRpc('worktrees', { keys }),
    watch: () => behavior.experimental_watchRpc('worktrees', { key: 'a' }),
    idle: async () => {
      await behavior.emitThreadEvent('thread.idle', { thread, lastAssistantText: null });
      await setImmediate();
    },
    fail: async () => {
      await behavior.emitThreadEvent('thread.failed', { thread, error: null });
      await setImmediate();
    },
    snapshot: async (host: string, root: string) => {
      await behavior.experimental_emitHostSignal(host, 'snapshot', { root, snapshot: { kind: 'none' } });
      await setImmediate();
    },
  };
}

test('an adopted worktree returns unknown without reading Git status', async t => {
  const { state, read, calls } = setup(t);
  state.answer = async () => dirty;
  assert.deepEqual(await read('adopted'), { adopted: { state: 'unknown' } });
  assert.equal(calls.length, 0);
});

test('one request probes only ready worktree environments with paths', async t => {
  const { state, read, calls } = setup(t);
  const rebase = { ...clean, operation: 'rebase' } satisfies Dirt;
  state.answer = async () => rebase;
  assert.deepEqual(await read('a', 'project', 'pending', 'missing', 'b'), {
    a: { state: 'dirty', dirt: rebase }, b: { state: 'dirty', dirt: rebase },
    project: { state: 'unknown' }, pending: { state: 'unknown' }, missing: { state: 'unknown' },
  });
  assert.deepEqual(calls.map(({ method, input }) => [method, input]), [['dirt', { root: '/a' }], ['dirt', { root: '/b' }]]);
});

test('finishing a turn invalidates only the changed environment and a re-read does not loop', async t => {
  const { state, read, idle, calls, invalidations } = setup(t);
  assert.deepEqual(await read('a'), { a: { state: 'clean' } });
  const before = invalidations.length;
  await idle();
  assert.equal(calls.length, 2);
  assert.equal(invalidations.length, before);
  state.answer = async () => dirty;
  await idle();
  assert.deepEqual(invalidations.slice(before), [['worktree:a']]);
  assert.deepEqual(await read('a'), { a: { state: 'dirty', dirt: dirty } });
  assert.equal(calls.length, 3);
});

test('failed probes keep dirty warnings and turn clean into unknown', async t => {
  const { state, read, fail } = setup(t);
  const offline = async () => { throw new Error('offline'); };
  await read('a');
  state.answer = offline;
  await fail();
  assert.deepEqual(await read('a'), { a: { state: 'unknown' } });
  state.answer = async () => dirty;
  await fail();
  state.answer = offline;
  await fail();
  assert.deepEqual(await read('a'), { a: { state: 'dirty', dirt: dirty } });
});

test('snapshot refresh requires both the environment host and checkout path', async t => {
  const { state, read, calls, snapshot } = setup(t);
  await read('a');
  state.answer = async () => dirty;
  await snapshot('other', '/a');
  await snapshot('host', '/elsewhere');
  assert.equal(calls.length, 1);
  await snapshot('host', '/a');
  assert.deepEqual(await read('a'), { a: { state: 'dirty', dirt: dirty } });
});

test('watch polls every 30 seconds and drops its entry when stopped', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { calls, watch, idle } = setup(t);
  const stop = watch();
  t.mock.timers.tick(29_999);
  await setImmediate();
  assert.equal(calls.length, 0);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(calls.length, 1);
  t.mock.timers.tick(30_000);
  await setImmediate();
  assert.equal(calls.length, 2);
  stop();
  t.mock.timers.tick(90_000);
  await idle();
  assert.equal(calls.length, 2);
});

test('a slow first probe returns unknown at three seconds and invalidates when ready', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { state, read, invalidations } = setup(t);
  let finish: (value: Dirt) => void = () => assert.fail('probe did not start');
  state.answer = () => new Promise(resolve => { finish = resolve; });
  const response = read('a');
  await setImmediate();
  t.mock.timers.tick(3_000);
  assert.deepEqual(await response, { a: { state: 'unknown' } });
  finish(dirty);
  await setImmediate();
  assert.deepEqual(invalidations, [['worktree:a']]);
  assert.deepEqual(await read('a'), { a: { state: 'dirty', dirt: dirty } });
});

test('a stale read returns immediately and a burst during the refresh queues one more probe', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const { state, read, calls, idle } = setup(t);
  await read('a');
  t.mock.timers.tick(5_001);
  let finish: (value: Dirt) => void = () => assert.fail('probe did not start');
  state.answer = () => new Promise(resolve => { finish = resolve; });
  assert.deepEqual(await read('a'), { a: { state: 'clean' } });
  await idle();
  await idle();
  assert.equal(calls.length, 2);
  state.answer = async () => dirty;
  finish(clean);
  await setImmediate();
  assert.equal(calls.length, 3);
  assert.deepEqual(await read('a'), { a: { state: 'dirty', dirt: dirty } });
});

test('two windows reading the same cold row share a probe', async t => {
  const { read, calls } = setup(t);
  const responses = await Promise.all([read('a'), read('a')]);
  assert.deepEqual(responses, [{ a: { state: 'clean' } }, { a: { state: 'clean' } }]);
  assert.equal(calls.length, 1);
});
