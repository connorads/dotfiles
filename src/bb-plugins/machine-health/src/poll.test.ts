import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPoll, createPolls, type Page } from './poll.ts';

/** A window whose visibility and clock the test drives. */
function fakePage() {
  let tick: (() => void) | null = null;
  const page = {
    visible: true,
    isVisible: () => page.visible,
    watch: (wake: () => void) => { tick = wake; return () => { tick = null; }; },
    tick: () => tick?.(),
    get watched() { return tick !== null; },
  };
  return page satisfies Page;
}
/** Each read waits until the test settles it, so replies can arrive out of order. */
function fakeReads() {
  const calls: { resolve: (value: string) => void; reject: (cause: unknown) => void }[] = [];
  return { calls, read: () => new Promise<string>((resolve, reject) => { calls.push({ resolve, reject }); }) };
}
const settled = () => new Promise(resolve => setImmediate(resolve));

test('a second reader starts with the value the first already holds, on the same timer', async () => {
  const page = fakePage();
  const { calls, read } = fakeReads();
  const poll = createPoll(read, page);
  poll.subscribe(() => {});
  calls[0]?.resolve('72%');
  await settled();
  const leave = poll.subscribe(() => {});
  assert.deepEqual(poll.get(), { value: '72%', error: null });
  assert.equal(calls.length, 2, 'the new reader asks for a fresh reading');
  page.tick();
  assert.equal(calls.length, 3, 'one tick reads once, however many readers');
  leave();
  assert.equal(page.watched, true);
});

test('every reader hears a new reading, so the chip and its dialog agree', async () => {
  const { calls, read } = fakeReads();
  const poll = createPoll(read, fakePage());
  const heard: string[] = [];
  poll.subscribe(() => heard.push('chip'));
  poll.subscribe(() => heard.push('dialog'));
  calls[1]?.resolve('72%');
  await settled();
  assert.deepEqual(heard, ['chip', 'dialog']);
});

test('only the latest request sets the reading', async () => {
  const { calls, read } = fakeReads();
  const poll = createPoll(read, fakePage());
  poll.subscribe(() => {});
  poll.refresh();
  calls[1]?.resolve('new');
  calls[0]?.resolve('old');
  await settled();
  assert.equal(poll.get().value, 'new');
});

test('a failed read keeps the last value beside its error, and a good one clears it', async () => {
  const { calls, read } = fakeReads();
  const poll = createPoll(read, fakePage());
  poll.subscribe(() => {});
  calls[0]?.resolve('72%');
  await settled();
  poll.refresh();
  calls[1]?.reject(new Error('Host call timed out'));
  await settled();
  assert.deepEqual(poll.get(), { value: '72%', error: 'Host call timed out' });
  poll.refresh();
  calls[2]?.resolve('60%');
  await settled();
  assert.deepEqual(poll.get(), { value: '60%', error: null });
});

test('the last reader to leave stops the poll and drops a reply still in flight', async () => {
  const page = fakePage();
  const { calls, read } = fakeReads();
  const poll = createPoll(read, page);
  poll.subscribe(() => {})();
  assert.equal(page.watched, false);
  calls[0]?.resolve('stale');
  await settled();
  assert.deepEqual(poll.get(), { value: null, error: null });
});

test('a hidden window reads nothing until it wakes', () => {
  const page = fakePage();
  page.visible = false;
  const { calls, read } = fakeReads();
  createPoll(read, page).subscribe(() => {});
  page.tick();
  assert.equal(calls.length, 0);
  page.visible = true;
  page.tick();
  assert.equal(calls.length, 1);
});

test('readers of one key share a poll, and the last to leave drops it', () => {
  const polls = createPolls<string>(fakePage());
  const { read } = fakeReads();
  const first = polls('thr_tide', read);
  assert.equal(polls('thr_tide', read), first);
  assert.notEqual(polls('thr_reef', read), first);
  const leaveChip = first.subscribe(() => {});
  const leaveDialog = first.subscribe(() => {});
  leaveChip();
  assert.equal(polls('thr_tide', read), first, 'the dialog still reads it');
  leaveDialog();
  assert.notEqual(polls('thr_tide', read), first);
});

test('a reader that takes over as the last one leaves still shares its poll', () => {
  const polls = createPolls<string>(fakePage());
  const { read } = fakeReads();
  const poll = polls('thr_tide', read);
  poll.subscribe(() => {})();
  poll.subscribe(() => {});
  assert.equal(polls('thr_tide', read), poll);
});
