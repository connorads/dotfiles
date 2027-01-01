import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  createFakePluginHost,
  makeHostResponse,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from '@get-bb/plugin-sdk/testing';
import plugin from '../server.ts';
import { rpcContract } from '../contracts.ts';
import { developmentServices } from './services.ts';
import { rawGauge } from './parse.ts';

const threadId = 'thr_demo1';

function server(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let thread = makeThreadResponse({ id: threadId, environmentId: 'env_demo', archivedAt: 123 });
  let reply = (_method: string): unknown => ({ stopped: [{ pid: 41201, command: 'node vite' }], stillRunning: [], skipped: [], error: null });
  const called: string[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: 'machine-health',
    sdk: {
      threads: { get: async () => thread },
      environments: { get: async () => ({ hostId: 'hst_demo' }) },
    },
    experimental_callHostRpc: async ({ method, hostId }) => {
      called.push(`${method} ${hostId}`);
      return reply(method);
    },
  });
  plugin(bb);
  t.after(() => harness.lifecycle.dispose());
  const tick = async (ms: number) => { t.mock.timers.tick(ms); await new Promise<void>(resolve => setImmediate(resolve)); };
  return { bb, harness, called, tick,
    setReply: (fn: typeof reply) => { reply = fn; },
    setThread: (over: Partial<typeof thread>) => { thread = { ...thread, ...over }; },
    event: (name: 'thread.archived' | 'thread.deleted' | 'thread.unarchived') => harness.behavior.emitThreadEvent(name, { thread }),
  };
}

for (const event of ['thread.archived', 'thread.deleted'] as const) {
  test(`${event} schedules cleanup on its environment host after 60 seconds`, async t => {
    const s = server(t);
    if (event === 'thread.deleted') s.setThread({ archivedAt: null, deletedAt: 456 });
    await s.event(event);
    await s.tick(59_999);
    assert.deepEqual(s.called, []);
    await s.tick(1);
    assert.deepEqual(s.called, ['cleanupThread hst_demo']);
    assert.equal(s.harness.inspection.sdk.callsTo('threads.get').length, 1);
  });
}

test('unarchive and disposal cancel scheduled cleanup through the SDK lifecycle', async t => {
  const s = server(t);
  await s.event('thread.archived');
  s.setThread({ archivedAt: null });
  await s.event('thread.unarchived');
  await s.tick(60_000);
  assert.deepEqual(s.called, []);
  s.setThread({ archivedAt: 789 });
  await s.event('thread.archived');
  await s.harness.lifecycle.dispose();
  await s.tick(60_000);
  assert.deepEqual(s.called, []);
});

test('a delayed archive host lookup cannot replace a later re-archive timer', async t => {
  const s = server(t);
  let resolveHost!: (value: { hostId: string }) => void;
  s.harness.sdk.stub('environments.get', () => new Promise(resolve => { resolveHost = resolve; }));
  const first = s.event('thread.archived');
  await s.tick(0);
  s.setThread({ archivedAt: null });
  await s.event('thread.unarchived');
  s.harness.sdk.stub('environments.get', async () => ({ hostId: 'hst_current' }));
  s.setThread({ archivedAt: 789 });
  await s.event('thread.archived');
  await s.tick(30_000);
  resolveHost({ hostId: 'hst_stale' });
  await first;
  await s.tick(30_000);
  assert.deepEqual(s.called, ['cleanupThread hst_current']);
});

test('threads without an environment and failed host lookups do not schedule cleanup', async t => {
  const s = server(t);
  s.setThread({ environmentId: null });
  await s.event('thread.archived');
  s.setThread({ environmentId: 'env_demo' });
  s.harness.sdk.stub('environments.get', async () => { throw new Error('offline'); });
  await s.event('thread.deleted');
  await s.tick(60_000);
  assert.deepEqual(s.called, []);
});

test('a missed unarchive event still aborts through a fresh SDK state lookup', async t => {
  const s = server(t);
  await s.event('thread.archived');
  s.setThread({ archivedAt: null });
  await s.tick(60_000);
  assert.deepEqual(s.called, []);
});

test('cleanup invalidates the machine sample cache even when the host fails', async t => {
  const s = server(t);
  s.harness.sdk.stub('system.config', async () => ({ primaryHostId: 'hst_demo' }));
  s.harness.sdk.stub('hosts.get', async () => makeHostResponse({ id: 'hst_demo' }));
  s.setReply(method => {
    if (method === 'cleanupThread') throw new Error('host offline');
    return { memory: null, vitals: {
      hostname: 'demo', platform: 'darwin', arch: 'arm64', uptimeSec: 60, cores: 8, load1: 0,
      cpuPct: 1, memory: null, swap: null, disk: null, battery: null, ssh: null, reboot: null, sampledAt: 123,
    } };
  });
  await s.harness.behavior.callRpc('thread', { threadId });
  await s.harness.behavior.callRpc('thread', { threadId });
  assert.equal(s.called.filter(call => call.startsWith('sample')).length, 1);
  await s.event('thread.archived');
  await s.tick(60_000);
  await s.harness.behavior.callRpc('thread', { threadId });
  assert.equal(s.called.filter(call => call.startsWith('sample')).length, 2);
  assert.ok(s.harness.logEntries.some(entry => entry.message.includes('host offline')));
});

test('triage enriches service ownership through the SDK and the public RPC schema', async t => {
  const s = server(t);
  const services = developmentServices([{ pid: 41201, ppid: 1, command: 'astro dev' }], [], {
    footprints: new Map(), times: new Map(), directories: new Map(), listeners: new Map(), threadIds: new Map([[41201, threadId]]),
  });
  s.setThread({ title: 'Demo server' });
  s.setReply(() => ({ apps: [], threads: [], services, serviceError: null,
    raw: rawGauge('vm.compressor.pages_compressed_limit: 1000\nvm.compressor.segment.limit: 1000', '') }));
  const response = rpcContract.triage.output.parse(await s.harness.behavior.callRpc('triage', { threadId }));
  assert.equal(response.services[0]!.threadId, threadId);
  assert.equal(response.services[0]!.threadStatus, 'archived');
  assert.equal(response.services[0]!.threadTitle, 'Demo server');
});

test('Linux triage succeeds with null gauge and uses non-compressor action wording', async t => {
  const s = server(t);
  s.harness.sdk.stub('threads.interactions.list', async () => []);
  s.setThread({ title: 'Idle Linux thread', archivedAt: null, deletedAt: null });
  s.setReply(() => ({
    raw: null,
    apps: [{ app: 'claude', mb: 700, count: 1, processes: [{ pid: 21, mb: 700, command: 'claude', started: '2000', owner: 'thread' }] }],
    threads: [{ threadId, rootPid: 21, mb: 700, processes: 1, work: null }],
    services: [],
    serviceError: null,
  }));
  const response = rpcContract.triage.output.parse(await s.harness.behavior.callRpc('triage', { threadId }));
  assert.equal(response.gauge, null);
  assert.equal(response.threads[0]!.title, 'Idle Linux thread');
  assert.equal(response.threads[0]!.refusal, null);
  assert.equal(response.action, 'Hibernate “Idle Linux thread” (700M) to free memory.');
});

test('agent configuration injects the current BB host name and id', async t => {
  const s = server(t);
  const config = await s.harness.behavior.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({ host: { id: 'hst_demo', name: 'Demo Laptop' } }),
  );
  assert.deepEqual(config.tools, []);
  assert.deepEqual(config.skills, []);
  assert.equal(config.instructions, 'Current BB host: Demo Laptop (hst_demo).');
});
