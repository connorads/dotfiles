// The last-turn scope against real throwaway repositories.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { experimental_createHostEntryHarness } from '@get-bb/plugin-sdk/testing/host';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import type { LoadResult, TurnRef, View } from '../contracts.ts';
import entry from '../host.ts';
import plugin from '../server.ts';
import { fingerprint, load, loadFile } from './git.ts';
import { startTurn, withTurn } from './turn.ts';
import { fixtureGit as git, tempDir } from './test-git.ts';

const thread = 'thr_example';
const turnScope = { kind: 'turn' } as const;
const turn = (generation = 1, recording = false): TurnRef => ({ threadId: thread, generation, recording });
function okView(result: LoadResult): Extract<View, { ok: true }> {
  assert.ok(result.kind !== 'none' && result.view.ok, JSON.stringify(result));
  return result.view;
}
function refusal(result: LoadResult): string {
  assert.ok(result.kind !== 'none' && !result.view.ok, JSON.stringify(result));
  return result.view.message;
}
const listed = (result: LoadResult) => okView(result).files.map(file => [file.path, file.status, file.additions, file.deletions]);

function repo() {
  const home = tempDir(), work = join(home, 'work');
  mkdirSync(work);
  git(work, 'init', '-q');
  writeFileSync(join(work, 'a.txt'), 'one\ntwo\n');
  writeFileSync(join(work, 'b.txt'), 'bee\n');
  writeFileSync(join(work, '.gitignore'), 'ignored.txt\n');
  git(work, 'add', '.');
  git(work, 'commit', '-qm', 'base');
  return { home, work };
}
/** The thread's record folder, and the objects folder in it. */
function record(home: string) {
  const store = join(home, '.cache', 'bb-diff-viewer', 'turns');
  const own = join(store, readdirSync(store)[0]!);
  const objects = readdirSync(own).filter(name => name.startsWith('objects-'));
  return { store, own, objects, reads: () => readdirSync(join(own, objects[0]!)).filter(name => name.startsWith('now-')) };
}
/** Everything a read must leave alone. */
const state = (work: string) => ({
  index: readFileSync(join(work, '.git', 'index')).toString('hex'), status: git(work, 'status', '--porcelain'),
  objects: git(work, 'count-objects', '-v'), refs: git(work, 'for-each-ref'),
});

test('only edits made since the turn began show, committed or not', async () => {
  const { home, work } = repo();
  writeFileSync(join(work, 'a.txt'), 'one\nedited before\n');
  writeFileSync(join(work, 'draft.md'), 'before\n');
  assert.equal(await startTurn(work, home, turn()), true);
  assert.deepEqual(listed(await load(work, home, turnScope, turn())), []);

  writeFileSync(join(work, 'b.txt'), 'bee\nsee\n');
  git(work, 'commit', '-qm', 'committed in the turn', 'b.txt');
  writeFileSync(join(work, 'draft.md'), 'before\nafter\n');
  writeFileSync(join(work, 'new.ts'), 'export {};\n');
  writeFileSync(join(work, 'ignored.txt'), 'secret\n');
  assert.deepEqual(listed(await load(work, home, turnScope, turn())), [
    ['b.txt', 'modified', 1, 0], ['draft.md', 'modified', 1, 0], ['new.ts', 'added', 1, 0],
  ]);
  rmSync(join(work, 'draft.md'));
  assert.ok(listed(await load(work, home, turnScope, turn())).some(([path, status]) => path === 'draft.md' && status === 'deleted'));
});

test('recording and reading a turn leave the repository untouched, staged work included', async () => {
  const { home, work } = repo();
  writeFileSync(join(work, 'a.txt'), 'staged\n');
  git(work, 'add', 'a.txt');
  writeFileSync(join(work, 'a.txt'), 'staged\nthen edited\n');
  writeFileSync(join(work, 'new.ts'), 'x\n');
  const before = state(work);
  await startTurn(work, home, turn());
  writeFileSync(join(work, 'new.ts'), 'x\ny\n');
  await load(work, home, turnScope, turn());
  assert.deepEqual(state(work), before);
});

test('a new turn replaces the last one, and old snapshots do not pile up', async () => {
  const { home, work } = repo();
  await startTurn(work, home, turn(1));
  writeFileSync(join(work, 'a.txt'), 'first turn\n');
  await startTurn(work, home, turn(2));
  writeFileSync(join(work, 'b.txt'), 'second turn\n');
  assert.deepEqual(listed(await load(work, home, turnScope, turn(2))).map(([path]) => path), ['b.txt']);
  const { store, own } = record(home);
  assert.equal(readdirSync(own).length, 2, 'one record and its objects');
  assert.equal(statSync(store).mode & 0o777, 0o700);

  // Another thread's record from long ago goes when any turn starts.
  const old = join(store, 'old');
  mkdirSync(old);
  utimesSync(old, 0, 0);
  await startTurn(work, home, { threadId: 'thr_other', generation: 3 });
  assert.equal(existsSync(old), false);
  assert.equal(readdirSync(store).length, 2);
});

test('captures that finish out of order leave the newest turn, with its objects', async () => {
  const { home, work } = repo();
  assert.equal(await startTurn(work, home, turn(2)), true);
  assert.equal(await startTurn(work, home, turn(1)), false, 'a late, older capture is dropped');
  writeFileSync(join(work, 'draft.md'), 'untracked, so only the record holds it\n');
  const results = await Promise.all([5, 3, 4].map(generation => startTurn(work, home, turn(generation))));
  assert.equal(results[0], true);
  writeFileSync(join(work, 'draft.md'), 'changed\n');
  assert.deepEqual(listed(await load(work, home, turnScope, turn(5))), [['draft.md', 'modified', 1, 1]]);
  assert.equal(record(home).objects.length, 1);
});

test('a failed capture never shows the turn before it', async () => {
  const { home, work } = repo();
  await startTurn(work, home, turn(1));
  writeFileSync(join(work, 'a.txt'), 'earlier turn\n');
  const index = join(work, '.git', 'index'), whole = readFileSync(index);
  writeFileSync(index, 'not an index');
  await assert.rejects(startTurn(work, home, turn(2)));
  writeFileSync(index, whole);
  assert.equal(record(home).objects.length, 1, 'the failed capture leaves nothing behind');
  assert.match(refusal(await load(work, home, turnScope, turn(2, true))), /Recording the start/);
  assert.match(refusal(await load(work, home, turnScope, turn(2))), /was not recorded/);
});

test('a read that is under way keeps its objects when the next turn starts', async () => {
  const { home, work } = repo();
  writeFileSync(join(work, 'draft.md'), 'before\n');
  await startTurn(work, home, turn(1));
  let objects = '';
  await withTurn(home, thread, async held => {
    objects = held!.objects;
    await startTurn(work, home, turn(2));
    assert.equal(existsSync(objects), true);
  });
  assert.equal(existsSync(objects), false, 'gone once the read ends');
});

test('refreshes keep a few reads, share one for the same content, and still serve an earlier diff', async () => {
  const { home, work } = repo();
  await startTurn(work, home, turn());
  const views = [];
  for (const text of ['1', '2', '2', '3']) {
    writeFileSync(join(work, 'new.ts'), `${text}\n`);
    views.push(okView(await load(work, home, turnScope, turn())));
  }
  const { reads } = record(home);
  assert.equal(reads().length, 3);
  const file = (view: Extract<View, { ok: true }>) => loadFile(work, home, { spec: view.spec, path: 'new.ts', oldPath: null, untracked: false }, thread);
  const first = await file(views[0]!);
  assert.ok(first.kind === 'patch' && first.patch.includes('+1'));
  for (const text of ['4', '5']) { writeFileSync(join(work, 'new.ts'), `${text}\n`); await load(work, home, turnScope, turn()); }
  assert.equal(reads().length, 3);
  await assert.rejects(file(views[0]!), /out of date/);
});

test('a large untracked file is left out on both sides, with a note', async () => {
  const { home, work } = repo();
  writeFileSync(join(work, 'big.log'), 'x'.repeat(600 * 1024));
  await startTurn(work, home, turn());
  writeFileSync(join(work, 'big.log'), 'small now\n');
  writeFileSync(join(work, 'later.log'), 'y'.repeat(600 * 1024));
  const view = okView(await load(work, home, turnScope, turn()));
  assert.deepEqual(view.files, []);
  assert.match(view.note ?? '', /2 untracked files over 512 KB/);
});

test('a file that grows past the limit during the turn is left out with a note, not shown as deleted', async () => {
  const { home, work } = repo();
  writeFileSync(join(work, 'grows.txt'), 'x\n');
  writeFileSync(join(work, 'big.log'), 'x'.repeat(600 * 1024));
  await startTurn(work, home, turn());
  writeFileSync(join(work, 'grows.txt'), 'x\n'.repeat(300 * 1024));
  git(work, 'add', 'big.log');
  const view = okView(await load(work, home, turnScope, turn()));
  assert.deepEqual(view.files, [], 'nor does a file left out at the start show as added once tracked');
  assert.match(view.note ?? '', /2 untracked files over 512 KB/);
});

test('a repository with no commits, and one file fetched whole', async () => {
  const home = tempDir(), work = join(home, 'work');
  mkdirSync(work);
  git(work, 'init', '-q');
  await startTurn(work, home, turn());
  writeFileSync(join(work, 'a.ts'), 'one\n');
  const view = okView(await load(work, home, turnScope, turn()));
  assert.deepEqual(view.files.map(file => file.path), ['a.ts']);
  const body = await loadFile(work, home, { spec: view.spec, path: 'a.ts', oldPath: null, untracked: false }, thread);
  assert.ok(body.kind === 'patch' && body.patch.includes('+one'));
});

test('no recorded turn, or one from another checkout, says so', async () => {
  const { home, work } = repo();
  assert.match(refusal(await load(work, home, turnScope, null)), /next turn/);
  const other = join(home, 'other');
  mkdirSync(other);
  git(other, 'init', '-q');
  await startTurn(other, home, turn());
  assert.match(refusal(await load(work, home, turnScope, turn())), /another checkout/);
  assert.equal(await startTurn(home, home, turn()), false, 'a plain folder records nothing');
});

test('the fingerprint moves when a turn starts and when its start is recorded, for the turn scope only', async () => {
  const { home, work } = repo();
  const plain = await fingerprint(work, home), before = await fingerprint(work, home, turnScope, null);
  writeFileSync(join(work, 'a.txt'), 'edited\n');
  const edited = await fingerprint(work, home);
  assert.notEqual(edited, plain);
  const pending = await fingerprint(work, home, turnScope, turn(1, true));
  await startTurn(work, home, turn(1));
  const recorded = await fingerprint(work, home, turnScope, turn(1, true));
  assert.equal(new Set([before, edited, pending, recorded]).size, 4);
  assert.equal(await fingerprint(work, home), edited);
});

/** The server with the real host entry behind it. `wait` can delay or fail a capture. */
async function served(work: string, run: (app: {
  start: () => Promise<unknown>; load: () => Promise<LoadResult>; restart: () => Promise<void>;
}) => Promise<void>, wait: (capture: number) => Promise<void> = async () => {}) {
  const previous = process.env.HOME;
  process.env.HOME = tempDir();
  const host = experimental_createHostEntryHarness(entry);
  let captures = 0;
  const { bb, harness } = createFakePluginHost({
    sdk: {
      threads: { get: async () => makeThreadResponse({ id: thread, environmentId: 'env_example' }) },
      environments: { get: async () => ({ id: 'env_example', hostId: 'host_example', path: work }) },
    },
    experimental_callHostRpc: async ({ method, input }) => {
      if (method === 'startTurn') await wait(++captures);
      return host.experimental_call(method as 'load', input as never);
    },
  });
  plugin(bb);
  let current = harness;
  try {
    await run({
      start: () => current.behavior.emitThreadEvent('thread.active', { thread: makeThreadResponse({ id: thread, environmentId: 'env_example' }) }),
      load: async () => await current.behavior.callRpc('load', { threadId: thread, scope: turnScope }) as LoadResult,
      restart: async () => { current = (await current.lifecycle.reload(plugin)).harness; },
    });
  } finally { process.env.HOME = previous; await current.lifecycle.dispose(); await host.experimental_dispose(); }
}

test('from a starting thread to its changes, through the server and the host', async () => {
  const { work } = repo();
  await served(work, async ({ start, load }) => {
    assert.match(refusal(await load()), /No turn recorded/);
    await start();
    writeFileSync(join(work, 'a.txt'), 'through the host\n');
    assert.deepEqual(listed(await load()).map(([path]) => path), ['a.txt']);
  });
});

test('Last turn says when the latest start is pending or failed, and a slow older capture does not come back', async () => {
  const { work } = repo();
  let finishSecond = () => {}, failThird = () => {};
  await served(work, async ({ start, load, restart }) => {
    await start();
    writeFileSync(join(work, 'a.txt'), 'first turn\n');
    assert.equal(listed(await load()).length, 1);
    const second = start();
    assert.match(refusal(await load()), /Recording the start/);
    const third = start();
    assert.match(refusal(await load()), /Recording the start/);
    failThird();
    await third;
    assert.match(refusal(await load()), /was not recorded/);
    finishSecond();
    await second;
    assert.match(refusal(await load()), /was not recorded/, 'the second turn is not the latest');
    await restart();
    assert.match(refusal(await load()), /was not recorded/, 'a restart does not bring an older turn back');
    await start();
    assert.deepEqual(listed(await load()), []);
  }, capture => capture === 2 ? new Promise(resolve => { finishSecond = resolve; })
    : capture === 3 ? new Promise((_, reject) => { failThird = () => reject(new Error('host is away')); }) : Promise.resolve());
});

test('hidden threads and threads with no checkout record nothing; failures do not disturb BB', async () => {
  const { bb, harness } = createFakePluginHost({
    sdk: { environments: { get: async () => ({ id: 'env_example', hostId: 'host_example', path: '/work/example' }) } },
    experimental_callHostRpc: async () => { throw new Error('host is away'); },
  });
  plugin(bb);
  try {
    await harness.behavior.emitThreadEvent('thread.active', { thread: makeThreadResponse({ id: thread, environmentId: 'env_example' }) });
    const [call] = harness.experimental_hostRpcCalls;
    assert.deepEqual([call?.method, call?.hostId], ['startTurn', 'host_example']);
    await harness.behavior.emitThreadEvent('thread.active', { thread: makeThreadResponse({ id: 'thr_worker', environmentId: 'env_example', visibility: 'hidden' }) });
    await harness.behavior.emitThreadEvent('thread.active', { thread: makeThreadResponse({ id: 'thr_bare', environmentId: null }) });
    assert.equal(harness.experimental_hostRpcCalls.length, 1);
  } finally { await harness.lifecycle.dispose(); }
});
