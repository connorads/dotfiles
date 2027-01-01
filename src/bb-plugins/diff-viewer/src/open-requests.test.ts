import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOpenRequests, type Opening } from './open-requests.ts';

const link: Opening = { scope: { kind: 'turn' }, anchor: { file: 'src/a.ts', line: 4, text: null } };
const plain: Opening = { scope: { kind: 'turn' }, anchor: null };

test('an opening waits for its panel, which takes it once', () => {
  const requests = createOpenRequests();
  const seen: Opening[] = [];
  requests.ask('a', plain);
  requests.ask('a', link);
  assert.equal(requests.waiting('a'), link, 'the newest one');
  assert.equal(requests.waiting('b'), null);
  requests.listen('a', opening => seen.push(opening))();
  requests.listen('a', opening => seen.push(opening));
  assert.deepEqual(seen, [link], 'a panel mounted again does not jump again');
});

test('an open panel hears every opening, repeats and ones without a place included', () => {
  const requests = createOpenRequests();
  const seen: Opening[] = [];
  const stop = requests.listen('a', opening => seen.push(opening));
  for (const opening of [plain, plain, link]) requests.ask('a', opening);
  assert.deepEqual(seen, [plain, plain, link]);
  assert.equal(requests.waiting('a'), null);
  stop();
  requests.ask('a', plain);
  assert.equal(seen.length, 3);
  assert.equal(requests.waiting('a'), plain);
});
