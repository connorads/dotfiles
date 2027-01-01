import { test } from 'node:test';
import assert from 'node:assert/strict';
import { age, ago, countColumns, describeDirt, freshKeys, parsePullRequestRepo, plural, splitPath } from './format.ts';

test('age shortens recent times and dates older ones', () => {
  const now = Date.UTC(2026, 9, 11, 12);
  const at = (seconds: number) => now / 1000 - seconds;
  assert.deepEqual([at(3), at(42), at(300), at(7200), at(3 * 86_400)].map(t => age(t, now)), ['now', '42s', '5m', '2h', '3d']);
  assert.equal(age(Date.UTC(2026, 2, 4) / 1000, now), '4 Mar');
  assert.equal(age(Date.UTC(2024, 2, 4) / 1000, now), '4 Mar 24');
});

test('ago reads as a phrase at every age', () => {
  const now = Date.UTC(2026, 9, 11, 12);
  const at = (seconds: number) => ago(now / 1000 - seconds, now);
  assert.deepEqual([at(3), at(59), at(60), at(7200), at(3 * 86_400)], ['just now', 'just now', '1m ago', '2h ago', '3d ago']);
  assert.equal(ago(Date.UTC(2026, 2, 4) / 1000, now), '4 Mar');
});

test('paths split into directory and name, including untracked directories', () => {
  assert.deepEqual(splitPath('a/b/c.ts'), { dir: 'a/b/', name: 'c.ts' });
  assert.deepEqual(splitPath('c.ts'), { dir: '', name: 'c.ts' });
  assert.deepEqual(splitPath('src/spikes/'), { dir: 'src/', name: 'spikes/' });
});

test('fresh keys are those added or changed since the previous render, never on the first', () => {
  const next = new Map([['a', '1/0'], ['b', '2/0'], ['c', '0/1']]);
  assert.deepEqual([...freshKeys(null, next)], []);
  assert.deepEqual([...freshKeys(new Map([['a', '1/0'], ['b', '1/0']]), next)], ['b', 'c']);
});

test('plural takes an irregular plural form', () => {
  assert.deepEqual([plural(1, 'file'), plural(2, 'file')], ['1 file', '2 files']);
  assert.deepEqual([plural(1, 'stash', 'stashes'), plural(2, 'stash', 'stashes')], ['1 stash', '2 stashes']);
});

const empty = { files: 0, conflicted: 0, staged: 0, unstaged: 0, untracked: 0, operation: null };
const warning = 'Archiving the last thread schedules removal of this worktree and its uncommitted work.';

test('dirty counts distinct paths and details every area in the tooltip', () => {
  assert.deepEqual(describeDirt({ ...empty, files: 3, staged: 1, untracked: 2 }), {
    text: '3 dirty', danger: false, title: `3 uncommitted files (1 staged, 2 untracked). ${warning}`,
  });
  assert.equal(describeDirt({ ...empty, files: 1, staged: 1, unstaged: 1 }).title,
    `1 uncommitted file (1 staged, 1 unstaged). ${warning}`);
});

test('conflicts take precedence over other changes', () => {
  assert.deepEqual(describeDirt({ ...empty, files: 3, staged: 2, conflicted: 1 }), {
    text: '1 conflict', danger: true, title: `3 uncommitted files (1 conflicted, 2 staged). ${warning}`,
  });
  assert.equal(describeDirt({ ...empty, files: 2, conflicted: 2 }).text, '2 conflicts');
});

test('an operation outranks conflicts and stays visible with no changed files', () => {
  for (const [operation, label] of [['merge', 'Merge'], ['rebase', 'Rebase'], ['cherry-pick', 'Pick'],
    ['revert', 'Revert'], ['bisect', 'Bisect']] as const) {
    const badge = describeDirt({ ...empty, files: 3, conflicted: 1, staged: 2, operation });
    assert.equal(badge.text, `${label} · 3`);
    assert.equal(badge.danger, true);
    if (operation === 'merge') assert.equal(badge.title, `Merge in progress, 3 uncommitted files (1 conflicted, 2 staged). ${warning}`);
  }
  assert.deepEqual(describeDirt({ ...empty, operation: 'rebase' }), {
    text: 'Rebase', danger: true, title: `Rebase in progress. ${warning}`,
  });
});

test('only the badge caps counts above 999', () => {
  assert.equal(describeDirt({ ...empty, files: 999, untracked: 999 }).text, '999 dirty');
  const large = { ...empty, files: 1000, untracked: 1000 };
  assert.equal(describeDirt(large).text, '999+ dirty');
  assert.equal(describeDirt(large).title, `1000 uncommitted files (1000 untracked). ${warning}`);
  assert.equal(describeDirt({ ...large, operation: 'merge' }).text, 'Merge · 999+');
  assert.equal(describeDirt({ ...empty, files: 1000, conflicted: 1000 }).text, '999+ conflicts');
});

test('count columns fit the widest figure on each side, sign included', () => {
  const file = (added: number | null, removed: number | null) => ({ added, removed });
  assert.deepEqual(countColumns([file(6, 4), file(11, 15), file(49, 0)]), { added: 3, removed: 3 });
  assert.deepEqual(countColumns([file(1200, 0), file(null, null)]), { added: 5, removed: 0 }, 'a side with no lines takes no room');
  assert.deepEqual(countColumns([]), { added: 0, removed: 0 });
});

test('parsePullRequestRepo reads owner and repo from GitHub pull request URLs', () => {
  assert.deepEqual(parsePullRequestRepo('https://github.com/acme/example-web/pull/374'), {
    owner: 'acme', repo: 'example-web',
  });
  assert.deepEqual(parsePullRequestRepo('https://git.internal.example/org/my%20repo/pull/57/files'), {
    owner: 'org', repo: 'my repo',
  });
  for (const invalid of [
    '',
    'not a url',
    'javascript:alert(1)',
    'https://github.com/acme/example-web/issues/374',
    'https://github.com/acme/example-web/pull/not-a-number',
    'https://github.com/acme',
  ]) {
    assert.equal(parsePullRequestRepo(invalid), null);
  }
});
