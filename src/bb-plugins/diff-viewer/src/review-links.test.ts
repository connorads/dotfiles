import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseReviewReference } from '../review-links.ts';

test('review references identify an exact host, path and comparison', () => {
  assert.deepEqual(parseReviewReference('git-review://host_test/work/review%20copy?scope=uncommitted'), {
    target: { hostId: 'host_test', path: '/work/review copy' }, scope: { kind: 'uncommitted' },
  });
  assert.deepEqual(parseReviewReference('git-review://host_test/work?scope=unpushed')?.scope, { kind: 'unpushed', commit: null });
  assert.deepEqual(parseReviewReference('git-review://host_test/work?scope=branch')?.scope, { kind: 'branch' });
});

test('ambiguous or malformed review references stay plain text', () => {
  for (const text of [
    'git-checkout://host_test/work', 'git-review://host_test/work',
    'git-review://host_test/work?scope=unknown', 'git-review://host_test/work?scope=branch&scope=unpushed',
    'git-review://host_test/work?scope=branch&extra=1', 'git-review://host_test/work?scope=branch#x',
    'git-review://host_test/work%0a?scope=branch', 'git-review://host_test/work%GG?scope=branch',
    'git-review://user@host_test/work?scope=branch', 'git-review://other/work?scope=branch',
  ]) assert.equal(parseReviewReference(text), null, text);
});

test('a reference can name the last turn, a file, a line and the text on it', () => {
  assert.deepEqual(parseReviewReference('git-review://host_test/work?scope=turn')?.scope, { kind: 'turn' });
  assert.deepEqual(parseReviewReference('git-review://host_test/work?scope=branch&file=src/c++/my%20file.ts&line=42&text=a%20%3D%20b%20%26%20c%3B')?.anchor,
    { file: 'src/c++/my file.ts', line: 42, text: 'a = b & c;' });
  assert.deepEqual(parseReviewReference('git-review://host_test/work?file=a.ts&scope=branch')?.anchor, { file: 'a.ts', line: null, text: null });
});

test('a malformed file, line or text leaves the reference plain', () => {
  const base = 'git-review://host_test/work?scope=branch';
  for (const extra of ['&line=4', '&text=x', '&file=', '&file=/etc/hosts', '&file=../x', '&file=a/../../x', '&file=a%0ab', '&file=a&file=b',
    '&file=a&line=0', '&file=a&line=-1', '&file=a&line=1.5', '&file=a&line=x', '&file=a&line=', '&file=a&line=99999999', '&file=a%GG', `&file=a&text=${'x'.repeat(501)}`])
    assert.equal(parseReviewReference(base + extra), null, extra);
});
