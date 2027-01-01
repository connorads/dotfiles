import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Review } from '../contracts.ts';
import { createPlaceKeeper, maxWaitMs, panelKey, parsePlace, settleMs, type Place } from './place.ts';

const place = (offset: number): Place => ({ scope: 'uncommitted', collapsed: [], at: { path: 'src/a.ts', offset } });

/** A clock whose timers fire in order as it advances. */
function setup(read: () => Place) {
  let now = 0;
  let timer: { at: number; run: () => void } | null = null;
  const written: Place[] = [];
  const keeper = createPlaceKeeper({
    read, write: value => written.push(value), now: () => now,
    schedule: (run, delay) => {
      const own = { at: now + delay, run };
      timer = own;
      return () => { if (timer === own) timer = null; };
    },
  });
  const advance = (ms: number) => {
    const end = now + ms;
    while (timer && timer.at <= end) { const due = timer; timer = null; now = due.at; due.run(); }
    now = end;
  };
  return { keeper, written, advance };
}

test('a place is written once it has held still for three seconds', () => {
  let offset = 0;
  const { keeper, written, advance } = setup(() => place(offset));
  offset = 10; keeper.touch();
  advance(settleMs - 1);
  offset = 20; keeper.touch();
  advance(settleMs - 1);
  assert.deepEqual(written, []);
  advance(1);
  assert.deepEqual(written, [place(20)]);
  advance(60_000);
  assert.equal(written.length, 1);
});

test('constant scrolling still writes every six seconds', () => {
  let offset = 0;
  const { keeper, written, advance } = setup(() => place(offset));
  for (let ms = 0; ms < maxWaitMs * 2; ms += 500) { offset = ms; keeper.touch(); advance(500); }
  assert.equal(written.length, 2);
});

test('a flush writes what is waiting at once, and an unchanged place is not written again', () => {
  const { keeper, written, advance } = setup(() => place(5));
  keeper.flush();
  assert.equal(written.length, 0, 'nothing changed yet');
  keeper.touch();
  keeper.flush();
  assert.equal(written.length, 1);
  advance(maxWaitMs);
  keeper.touch();
  advance(settleMs);
  assert.equal(written.length, 1);
});

test('disposal writes what is waiting, and nothing is written after it', () => {
  const gone = setup(() => place(1));
  gone.keeper.touch();
  gone.keeper.dispose();
  gone.advance(maxWaitMs);
  assert.equal(gone.written.length, 1, 'disposal flushes');
  gone.keeper.touch();
  gone.advance(maxWaitMs);
  assert.equal(gone.written.length, 1);
});

test('stored places are parsed, and anything else is ignored', () => {
  const value: Place = { scope: 'turn', collapsed: [['a.ts', true]], at: { path: null, offset: 12 } };
  assert.deepEqual(parsePlace(JSON.stringify(value)), value);
  for (const text of [null, '', '{', '[]', '{"scope":"other","collapsed":[],"at":null}', JSON.stringify({ ...value, at: { path: 1, offset: 'x' } })])
    assert.equal(parsePlace(text), null, String(text));
});

test('each panel tab keeps its own place: by thread, checkout and the comparison it was opened for', () => {
  const review: Review = { target: { hostId: 'host_example', path: '/work/a' }, scope: { kind: 'turn' } };
  const keys = [panelKey('thr_a', null), panelKey('thr_b', null), panelKey('thr_a', review),
    panelKey('thr_a', { ...review, target: { ...review.target, path: '/work/b' } }), panelKey('thr_a', { ...review, scope: { kind: 'branch' } })];
  assert.equal(new Set(keys).size, 5);
  assert.equal(panelKey('thr_a', structuredClone(review)), keys[2]);
});
