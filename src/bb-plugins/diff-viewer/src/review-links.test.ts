import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openInPane, openReviewEvent, parseReviewReference } from '../review-links.ts';
import { panelKey } from './place.ts';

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

const review = { target: { hostId: 'host_test', path: '/work/review' }, scope: { kind: 'uncommitted' as const } };
const anchor = { file: 'a.ts', line: 4, text: null };

/** Sends one request to split panes showing these threads, and reports what each pane did. */
function send(detail: unknown, { panes, focused, accepts = true }: { panes: string[]; focused: string; accepts?: boolean }) {
  const event = new CustomEvent(openReviewEvent, { cancelable: true, detail });
  const opened: string[] = [], asked: string[] = [];
  const answers = panes.map(threadId => openInPane(event, {
    threadId,
    isFocused: () => threadId === focused,
    openPanel: () => { opened.push(threadId); return accepts; },
    ask: panel => { asked.push(panel); },
  }));
  return { answers, opened, asked, handled: event.defaultPrevented };
}

test('a request opens in the pane of its own thread, which also receives its place', () => {
  assert.deepEqual(send({ ...review, threadId: 'thr_a', anchor }, { panes: ['thr_b', 'thr_a'], focused: 'thr_a' }),
    { answers: [null, true], opened: ['thr_a'], asked: [panelKey('thr_a', review)], handled: true });
});

test('a request for an unfocused pane opens nothing, in that pane or the focused one', () => {
  assert.deepEqual(send({ ...review, threadId: 'thr_a' }, { panes: ['thr_a', 'thr_b'], focused: 'thr_b' }),
    { answers: [false, null], opened: [], asked: [], handled: false });
});

test('a request stays unhandled when its thread is not shown, BB declines the panel, or it is malformed', () => {
  assert.deepEqual(send({ ...review, threadId: 'thr_a' }, { panes: ['thr_b'], focused: 'thr_b' }),
    { answers: [null], opened: [], asked: [], handled: false });
  assert.deepEqual(send({ ...review, threadId: 'thr_a' }, { panes: ['thr_a'], focused: 'thr_a', accepts: false }),
    { answers: [false], opened: ['thr_a'], asked: [], handled: false });
  assert.deepEqual(send({ threadId: 'thr_a' }, { panes: ['thr_a'], focused: 'thr_a' }),
    { answers: [null], opened: [], asked: [], handled: false });
});
