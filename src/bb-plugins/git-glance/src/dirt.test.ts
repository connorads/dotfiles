import assert from 'node:assert/strict';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { experimental_createHostEntryHarness } from '@get-bb/plugin-sdk/testing/host';
import host from '../host.ts';
import { fixtureGit as git, tempDir } from './test-git.ts';

const clean = { files: 0, conflicted: 0, staged: 0, unstaged: 0, untracked: 0, operation: null };

function linked(t: TestContext) {
  const main = tempDir();
  git(main, 'init', '-q');
  writeFileSync(join(main, 'a'), 'base\n');
  git(main, 'add', 'a');
  git(main, 'commit', '-qm', 'base');
  const root = join(tempDir(), 'tree');
  git(main, 'worktree', 'add', '-q', '-b', 'side', root);
  const harness = experimental_createHostEntryHarness(host, {
    experimental_watch: () => ({ dispose: async () => {} }),
  });
  t.after(() => harness.experimental_dispose());
  return { main, root, probe: (path = root) => harness.experimental_call('dirt', { root: path }),
    watch: (path = root) => harness.experimental_call('watch', { root: path }) };
}

test('reads a linked worktree without refreshing its index and counts each path once', async t => {
  const { main, root, probe } = linked(t);
  assert.deepEqual(await probe(), clean);
  writeFileSync(join(root, 'a'), 'staged\n');
  git(root, 'add', 'a');
  writeFileSync(join(root, 'a'), 'unstaged\n');
  mkdirSync(join(root, 'new'));
  writeFileSync(join(root, 'new/x'), '');
  writeFileSync(join(root, 'new/y'), '');
  const index = join(main, '.git/worktrees/tree/index');
  const before = statSync(index).mtimeMs;
  assert.deepEqual(await probe(), { ...clean, files: 3, staged: 1, unstaged: 1, untracked: 2 });
  assert.equal(statSync(index).mtimeMs, before);
});

for (const operation of ['merge', 'cherry-pick', 'revert']) {
  test(`reports a ${operation} conflict in the linked worktree`, async t => {
    const { main, root, probe } = linked(t);
    writeFileSync(join(root, 'a'), 'side\n');
    git(root, 'commit', '-qam', 'side');
    writeFileSync(join(main, 'a'), 'main\n');
    git(main, 'commit', '-qam', 'main');
    assert.throws(() => git(root, operation, 'main'));
    assert.deepEqual(await probe(), { ...clean, files: 1, conflicted: 1, operation });
  });
}

test('a bisect on a clean linked worktree still reports the operation', async t => {
  const { root, probe } = linked(t);
  git(root, 'bisect', 'start');
  assert.deepEqual(await probe(), { ...clean, operation: 'bisect' });
});

test('a rebase stopped on a clean tree still reports the operation', async t => {
  const { root, probe } = linked(t);
  writeFileSync(join(root, 'a'), 'side\n');
  git(root, 'commit', '-qam', 'side');
  assert.throws(() => git(root, 'rebase', '--exec', 'false', 'main'));
  assert.deepEqual(await probe(), { ...clean, operation: 'rebase' });
});

test('rejects missing roots and plain directories inside a repository', async t => {
  const { root, probe, watch } = linked(t);
  mkdirSync(join(root, 'nested'));
  await assert.rejects(probe(join(root, 'nested')), /not a checkout/);
  await watch(join(root, 'nested'));
  await assert.rejects(probe(join(root, 'nested')), /not a checkout/);
  await assert.rejects(probe(join(root, 'missing')), /not a checkout/);
});

test('a ready monitor supplies the complete snapshot without another status read', async t => {
  const { root, probe, watch } = linked(t);
  writeFileSync(join(root, 'first'), '');
  await watch();
  // No watch event for this change. A second status read would see both files.
  writeFileSync(join(root, 'second'), '');
  assert.deepEqual(await probe(), { ...clean, files: 1, untracked: 1 });
});

test('a capped monitor triggers a fresh probe for all files', async t => {
  const { root, probe, watch } = linked(t);
  for (let i = 0; i < 401; i++) writeFileSync(join(root, String(i)), '');
  const snapshot = await watch();
  assert.ok(snapshot.kind === 'repo' && snapshot.hidden === 1);
  writeFileSync(join(root, 'extra'), '');
  assert.deepEqual(await probe(), { ...clean, files: 402, untracked: 402 });
});
