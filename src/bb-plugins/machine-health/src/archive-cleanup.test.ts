import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { archivedThreadTargets, cleanupArchivedThread, createArchiveCleanupScheduler, type CleanupResult, type CleanupSnapshot } from './archive-cleanup.ts';
import { providerTrees } from './triage.ts';

const threadId = 'thr_6d9wg6i4hu';
const empty: CleanupResult = { stopped: [], stillRunning: [], skipped: [], error: null };

function scheduler(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cleaned: string[][] = [];
  const logs: string[] = [];
  let archived = true;
  let failure: 'lookup' | 'host' | null = null;
  const instance = createArchiveCleanupScheduler({
    isStillArchived: async () => { if (failure === 'lookup') throw new Error('lookup failed'); return archived; },
    cleanupHost: async (hostId, id) => { if (failure === 'host') throw new Error('offline'); cleaned.push([hostId, id]); return empty; },
    onLog: line => { logs.push(line); },
    setTimer: (run, ms) => setTimeout(run, ms),
    clearTimer: timer => clearTimeout(timer),
  });
  t.after(() => instance.dispose());
  const tick = async (ms: number) => { t.mock.timers.tick(ms); await new Promise<void>(resolve => setImmediate(resolve)); };
  return { ...instance, cleaned, logs, tick,
    unarchive: () => { archived = false; }, fail: (value: typeof failure) => { failure = value; } };
}

test('the grace period lasts 60 seconds, then cleanup runs and logs its summary', async t => {
  const s = scheduler(t);
  s.schedule(threadId, 'hst_demo');
  await s.tick(59_999);
  assert.deepEqual(s.cleaned, []);
  await s.tick(1);
  assert.deepEqual(s.cleaned, [['hst_demo', threadId]]);
  assert.match(s.logs.at(-1)!, /0 stopped.*0 still running.*0 skipped/);
});

test('unarchive cancels the pending timer immediately', async t => {
  const s = scheduler(t);
  s.schedule(threadId, 'hst_demo');
  await s.tick(30_000);
  s.cancel(threadId);
  await s.tick(60_000);
  assert.deepEqual(s.cleaned, []);
});

test('re-archive replaces the timer and host with a full grace period', async t => {
  const s = scheduler(t);
  s.schedule(threadId, 'hst_old');
  await s.tick(30_000);
  s.schedule(threadId, 'hst_demo');
  await s.tick(30_000);
  assert.deepEqual(s.cleaned, []);
  await s.tick(30_000);
  assert.deepEqual(s.cleaned, [['hst_demo', threadId]]);
});

test('the state recheck aborts if an unarchive event was missed', async t => {
  const s = scheduler(t);
  s.schedule(threadId, 'hst_demo');
  s.unarchive();
  await s.tick(60_000);
  assert.deepEqual(s.cleaned, []);
});

for (const failure of ['lookup', 'host'] as const) {
  test(`${failure} failure aborts safely and logs without rejecting`, async t => {
    const s = scheduler(t);
    s.schedule(threadId, 'hst_demo');
    s.fail(failure);
    await s.tick(60_000);
    assert.deepEqual(s.cleaned, []);
    assert.match(s.logs.at(-1)!, failure === 'lookup' ? /lookup failed/ : /offline/);
  });
}

test('dispose clears every timer and refuses further scheduling', async t => {
  const s = scheduler(t);
  s.schedule(threadId, 'hst_demo');
  s.schedule('thr_7f0xh7j5iv', 'hst_demo');
  s.dispose();
  s.schedule(threadId, 'hst_demo');
  await s.tick(60_000);
  assert.deepEqual(s.cleaned, []);
});

for (const action of ['cancel', 'dispose'] as const) {
  test(`${action} during a state lookup prevents cleanup even if that lookup returns archived`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let resolve!: (archived: boolean) => void;
    let calls = 0;
    const s = createArchiveCleanupScheduler({
      delayMs: 10,
      isStillArchived: () => new Promise(done => { resolve = done; }),
      cleanupHost: async () => { calls++; return empty; }, onLog: () => {},
    });
    t.after(() => s.dispose());
    s.schedule(threadId, 'hst_demo');
    t.mock.timers.tick(10);
    if (action === 'cancel') s.cancel(threadId); else s.dispose();
    resolve(true);
    await new Promise<void>(done => setImmediate(done));
    assert.equal(calls, 0);
  });
}

test('a failed logger cannot reject cleanup or leave a timer running', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const s = createArchiveCleanupScheduler({
    isStillArchived: async () => true,
    cleanupHost: async () => { calls++; return empty; },
    onLog: () => { throw new Error('logger unavailable'); },
  });
  t.after(() => s.dispose());
  s.schedule(threadId, 'hst_demo');
  t.mock.timers.tick(120_000);
  await new Promise<void>(done => setImmediate(done));
  assert.equal(calls, 1);
});

function snapshot(): CleanupSnapshot {
  const procs = [
    { pid: 103, ppid: 102, command: 'node child.js' },
    { pid: 102, ppid: 101, command: 'node worker.js' },
    { pid: 101, ppid: 1, command: 'node server.js' },
    { pid: 1, ppid: 0, command: 'launchd' },
    { pid: 0, ppid: 0, command: 'kernel' },
    { pid: 104, ppid: 1, command: 'host worker' },
    { pid: 105, ppid: 1, command: '/Applications/bb.app/Contents/MacOS/bb' },
    { pid: 106, ppid: 1, command: 'bb-provider-bridge-worker.mjs' },
    { pid: 107, ppid: 106, command: 'claude' },
    { pid: 108, ppid: 107, command: 'node vite' },
    { pid: 109, ppid: 1, command: 'codex app-server' },
    { pid: 110, ppid: 109, command: 'node worker.js' },
    { pid: 111, ppid: 1, command: 'node other-thread.js' },
    { pid: 112, ppid: 1, command: 'node unknown-start.js' },
    { pid: 113, ppid: 1, command: 'node no-thread.js' },
  ];
  const threadIds = new Map(procs.filter(p => p.pid !== 113).map(p => [p.pid, p.pid === 111 ? 'thr_7f0xh7j5iv' : threadId]));
  return { procs, threadIds, trees: providerTrees(procs, threadIds),
    times: new Map(procs.filter(p => p.pid !== 112).map(p => [p.pid, { started: 'Sun Nov 8 12:00:00 2026', ageSec: 60 }])) };
}

test('targets refuse infrastructure, providers, system and own PIDs, other threads and unknown start times', () => {
  const result = archivedThreadTargets(threadId, { ...snapshot(), ownPids: [104] });
  assert.deepEqual(result.roots.map(p => p.pid), [101]);
  assert.deepEqual(result.children.map(p => p.pid), [102, 103]);
  assert.deepEqual(result.skipped.map(p => p.pid).sort((a, b) => a - b), [0, 1, 104, 105, 106, 107, 108, 109, 110, 112]);
  assert.ok(result.skipped.every(p => p.reason.length > 0));
});

test('a safe child with a refused parent is a root target', () => {
  const table = snapshot();
  table.times.delete(101);
  const result = archivedThreadTargets(threadId, { ...table, ownPids: [104] });
  assert.deepEqual(result.roots.map(p => p.pid), [102]);
  assert.deepEqual(result.children.map(p => p.pid), [103]);
});

function machine() {
  const table = snapshot();
  table.procs = table.procs.filter(p => p.pid >= 101 && p.pid <= 103);
  table.trees = [];
  const signalled: number[] = [];
  const sleeps: number[] = [];
  return { table, signalled, sleeps, ports: {
    ownPids: [], read: async () => table,
    signalTerm: (pid: number) => { signalled.push(pid); },
    sleep: async (ms: number) => { sleeps.push(ms); },
  } };
}

test('cleanup signals parents before surviving children, waits at most 3s each and never escalates', async () => {
  const m = machine();
  const result = await cleanupArchivedThread(threadId, m.ports);
  assert.deepEqual(m.signalled, [101, 102, 103]);
  assert.deepEqual(result.stillRunning, [101, 102, 103]);
  assert.equal(m.sleeps.reduce((sum, ms) => sum + ms, 0), 9000);
});

test('children which exit with their parent receive no signal', async () => {
  const m = machine();
  const result = await cleanupArchivedThread(threadId, { ...m.ports, signalTerm: pid => {
    m.signalled.push(pid); m.table.procs = [];
  } });
  assert.deepEqual(m.signalled, [101]);
  assert.deepEqual(result.stopped, [101, 102, 103]);
});

for (const change of ['start', 'command', 'thread', 'provider', 'unknown-start'] as const) {
  test(`cleanup rechecks ${change} before signalling each target`, async () => {
    const m = machine();
    let reads = 0;
    await cleanupArchivedThread(threadId, { ...m.ports, read: async () => {
      if (++reads === 2) {
        if (change === 'start') m.table.times.set(101, { started: 'different', ageSec: 0 });
        if (change === 'command') m.table.procs.find(p => p.pid === 101)!.command = 'unrelated';
        if (change === 'thread') m.table.threadIds.set(101, 'thr_7f0xh7j5iv');
        if (change === 'provider') m.table.trees = [{ threadId, rootPid: 101, pids: [101, 102, 103] }];
        if (change === 'unknown-start') m.table.times.delete(101);
      }
      return m.table;
    } });
    assert.ok(!m.signalled.includes(101));
  });
}

test('an unreadable table aborts cleanup without signalling', async () => {
  const m = machine();
  const result = await cleanupArchivedThread(threadId, { ...m.ports, read: async () => { throw new Error('ps failed'); } });
  assert.equal(result.error, 'ps failed');
  assert.deepEqual(m.signalled, []);
});

test('a failed signal skips that target and still attempts the other targets', async () => {
  const m = machine();
  const result = await cleanupArchivedThread(threadId, { ...m.ports, signalTerm: pid => {
    if (pid === 101) throw new Error('permission denied');
    m.signalled.push(pid);
  } });
  assert.deepEqual(m.signalled, [102, 103]);
  assert.deepEqual(result.skipped, [{ pid: 101, reason: 'permission denied' }]);
});

test('a failed exit probe reports an unconfirmed exit and aborts further signals', async () => {
  const m = machine();
  let reads = 0;
  const result = await cleanupArchivedThread(threadId, { ...m.ports, read: async () => {
    if (++reads === 3) throw new Error('ps failed');
    return m.table;
  } });
  assert.deepEqual(m.signalled, [101]);
  assert.deepEqual(result.stillRunning, [101]);
  assert.equal(result.error, 'ps failed');
});

test('PID reuse during exit polling confirms the original process exited without signalling its replacement', async () => {
  const m = machine();
  m.table.procs = m.table.procs.filter(p => p.pid === 101);
  const result = await cleanupArchivedThread(threadId, { ...m.ports, sleep: async () => {
    m.table.times.set(101, { started: 'different', ageSec: 0 });
  } });
  assert.deepEqual(m.signalled, [101]);
  assert.deepEqual(result.stopped, [101]);
  assert.deepEqual(result.stillRunning, []);
});
