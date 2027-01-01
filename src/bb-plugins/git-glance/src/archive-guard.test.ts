import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import type { WorkingState } from '../contracts.ts';
import plugin from '../server.ts';
import { probeWorkingState } from './dirt.ts';
import { fixtureGit, tempDir } from './test-git.ts';

function makeTempDir(t: TestContext) {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('probeWorkingState tracks dirty files, re-edits, commits, and bare dotfiles', async t => {
  const root = makeTempDir(t);
  fixtureGit(root, 'init', '-b', 'main');
  writeFileSync(join(root, 'a.txt'), 'one\n');
  fixtureGit(root, 'add', 'a.txt');
  fixtureGit(root, 'commit', '-m', 'init');

  const clean = await probeWorkingState(root, new AbortController().signal);
  assert.equal(clean?.kind, 'repo');
  assert.deepEqual(clean?.files, []);

  writeFileSync(join(root, 'a.txt'), 'two\n');
  writeFileSync(join(root, 'b.txt'), 'new\n');
  const dirty1 = await probeWorkingState(root, new AbortController().signal);
  assert.deepEqual(dirty1?.files.map(f => f.path), ['a.txt', 'b.txt']);
  const sigBefore = dirty1?.files.find(f => f.path === 'a.txt')?.signature;

  writeFileSync(join(root, 'a.txt'), 'two-longer\n');
  const dirty2 = await probeWorkingState(root, new AbortController().signal);
  const sigAfter = dirty2?.files.find(f => f.path === 'a.txt')?.signature;
  assert.notEqual(sigAfter, sigBefore);

  fixtureGit(root, 'add', 'a.txt', 'b.txt');
  fixtureGit(root, 'commit', '-m', 'save');
  const afterCommit = await probeWorkingState(root, new AbortController().signal);
  assert.deepEqual(afterCommit?.files, []);

  // Bare dotfiles layout: ~/git/dotfiles + work-tree ~
  const fakeHome = makeTempDir(t);
  const gitDir = join(fakeHome, 'git', 'dotfiles');
  fixtureGit(fakeHome, 'init', '--bare', '-b', 'master', gitDir);
  writeFileSync(join(fakeHome, '.gitignore'), '/*\n!/.tracked\n');
  writeFileSync(join(fakeHome, '.tracked'), 'v1\n');
  fixtureGit(fakeHome, `--git-dir=${gitDir}`, `--work-tree=${fakeHome}`, 'add', '-f', '.gitignore', '.tracked');
  fixtureGit(fakeHome, `--git-dir=${gitDir}`, `--work-tree=${fakeHome}`, 'commit', '-m', 'init');

  writeFileSync(join(fakeHome, '.tracked'), 'v2\n');
  const dotState = await probeWorkingState(fakeHome, new AbortController().signal, fakeHome);
  assert.equal(dotState?.kind, 'dotfiles');
  assert.equal(dotState?.name, 'dotfiles');
  assert.deepEqual(dotState?.files.map(f => f.path), ['.tracked']);

  const nonRepo = makeTempDir(t);
  assert.equal(await probeWorkingState(nonRepo, new AbortController().signal, fakeHome), null);
});

function setupServer(t: TestContext, options?: { archiveDirtyAlert?: boolean }) {
  let state: WorkingState | null = { kind: 'dotfiles', name: 'dotfiles', root: '/Users/test', files: [] };
  const sent: Array<{ pluginId: string; method: string; input: unknown }> = [];

  const { bb, harness } = createFakePluginHost({
    settings: { archiveDirtyAlert: options?.archiveDirtyAlert ?? true },
    sdk: {
      environments: {
        get: async ({ environmentId }) => ({
          id: environmentId,
          hostId: 'host',
          path: environmentId === 'wt' ? '/trees/wt' : '/Users/test',
          environmentProviderId: environmentId === 'wt' ? 'git-worktree' : 'local-path',
          managed: environmentId === 'wt',
          status: 'ready',
        }),
      },
      plugins: {
        callRpc: async req => {
          sent.push({ pluginId: req.pluginId, method: req.method, input: req.input });
          return { ok: true, channels: ['desktop'] };
        },
      },
    },
    experimental_callHostRpc: async ({ method }) => {
      if (method === 'workingState') return state;
      return { files: 0, conflicted: 0, staged: 0, unstaged: 0, untracked: 0, operation: null };
    },
  });
  plugin(bb);
  t.after(() => harness.lifecycle.dispose());

  async function flush() {
    for (let i = 0; i < 6; i++) await setImmediate();
  }

  return {
    sent,
    setState(next: WorkingState | null) { state = next; },
    async active(thread: ReturnType<typeof makeThreadResponse>) {
      await harness.behavior.emitThreadEvent('thread.active', { thread });
      await flush();
    },
    async idle(thread: ReturnType<typeof makeThreadResponse>) {
      await harness.behavior.emitThreadEvent('thread.idle', { thread, lastAssistantText: null });
      await flush();
    },
    async archive(thread: ReturnType<typeof makeThreadResponse>) {
      await harness.behavior.emitThreadEvent('thread.archived', { thread });
      await flush();
    },
  };
}

test('alerts only for files dirtied by the archived thread, ignoring pre-existing sibling dirt', async t => {
  const s = setupServer(t);
  const sibling = { path: 'sibling.ts', signature: 'unstaged:M|100:10' };
  s.setState({ kind: 'dotfiles', name: 'dotfiles', root: '/Users/test', files: [sibling] });

  const thread = makeThreadResponse({ id: 'thr_edit', title: 'Fix hook', environmentId: 'home' });
  await s.active(thread);
  s.setState({
    kind: 'dotfiles', name: 'dotfiles', root: '/Users/test',
    files: [sibling, { path: '.agents/AGENTS.md', signature: 'unstaged:M|200:20' }],
  });
  await s.idle(thread);
  await s.archive(thread);

  assert.equal(s.sent.length, 1);
  assert.deepEqual(s.sent[0], {
    pluginId: 'push-notifications',
    method: 'notifications.send',
    input: {
      title: 'Uncommitted edits in dotfiles',
      body: 'Archived "Fix hook" with 1 uncommitted file: .agents/AGENTS.md.',
      threadId: 'thr_edit',
    },
  });
});

test('does not alert when thread was read-only in a dirty shared checkout or committed its edits', async t => {
  const s = setupServer(t);
  const sibling = { path: 'sibling.ts', signature: 'unstaged:M|100:10' };
  s.setState({ kind: 'dotfiles', name: 'dotfiles', root: '/Users/test', files: [sibling] });

  const readOnly = makeThreadResponse({ id: 'thr_ro', title: 'Read only', environmentId: 'home' });
  await s.active(readOnly);
  await s.idle(readOnly);
  await s.archive(readOnly);
  assert.equal(s.sent.length, 0);

  const committed = makeThreadResponse({ id: 'thr_ok', title: 'Committed work', environmentId: 'home' });
  await s.active(committed);
  s.setState({
    kind: 'dotfiles', name: 'dotfiles', root: '/Users/test',
    files: [sibling, { path: 'mine.ts', signature: 'untracked:?|200:15' }],
  });
  await s.idle(committed);
  // Thread commits its file before archive; only sibling dirt remains.
  s.setState({ kind: 'dotfiles', name: 'dotfiles', root: '/Users/test', files: [sibling] });
  await s.archive(committed);
  assert.equal(s.sent.length, 0);
});

test('catches mid-turn archive and exclusive worktree dirt after plugin reload', async t => {
  const s = setupServer(t);
  s.setState({ kind: 'dotfiles', name: 'dotfiles', root: '/Users/test', files: [] });

  const midTurn = makeThreadResponse({ id: 'thr_mid', title: 'Mid turn', environmentId: 'home' });
  await s.active(midTurn);
  s.setState({
    kind: 'dotfiles', name: 'dotfiles', root: '/Users/test',
    files: [
      { path: 'a.ts', signature: 'untracked:?|1:1' },
      { path: 'b.ts', signature: 'untracked:?|1:1' },
      { path: 'c.ts', signature: 'untracked:?|1:1' },
      { path: 'd.ts', signature: 'untracked:?|1:1' },
    ],
  });
  await s.archive(midTurn);
  assert.equal(s.sent.length, 1);
  assert.deepEqual(s.sent[0]?.input, {
    title: 'Uncommitted edits in dotfiles',
    body: 'Archived "Mid turn" with 4 uncommitted files: a.ts, b.ts, c.ts, +1 more.',
    threadId: 'thr_mid',
  });

  // Exclusive managed worktree archived without prior thread.active baseline (e.g. plugin reload).
  s.setState({
    kind: 'repo', name: 'app', root: '/trees/wt',
    files: [{ path: 'src/index.ts', signature: 'unstaged:M|500:42' }],
  });
  const wtThread = makeThreadResponse({ id: 'thr_wt', title: 'Worktree task', environmentId: 'wt' });
  await s.archive(wtThread);
  assert.equal(s.sent.length, 2);
  assert.deepEqual(s.sent[1]?.input, {
    title: 'Uncommitted edits in app',
    body: 'Archived "Worktree task" with 1 uncommitted file: src/index.ts.',
    threadId: 'thr_wt',
  });
});

test('skips subthreads, hidden threads, and alerts when archiveDirtyAlert is disabled', async t => {
  const s = setupServer(t);
  s.setState({ kind: 'repo', name: 'app', root: '/trees/wt', files: [{ path: 'x.ts', signature: 'untracked:?|1:1' }] });

  await s.archive(makeThreadResponse({ id: 'thr_sub', parentThreadId: 'thr_parent', environmentId: 'wt' }));
  await s.archive(makeThreadResponse({ id: 'thr_hid', visibility: 'hidden', environmentId: 'wt' }));
  assert.equal(s.sent.length, 0);

  const disabled = setupServer(t, { archiveDirtyAlert: false });
  disabled.setState({ kind: 'repo', name: 'app', root: '/trees/wt', files: [{ path: 'x.ts', signature: 'untracked:?|1:1' }] });
  await disabled.archive(makeThreadResponse({ id: 'thr_off', environmentId: 'wt' }));
  assert.equal(disabled.sent.length, 0);
});
