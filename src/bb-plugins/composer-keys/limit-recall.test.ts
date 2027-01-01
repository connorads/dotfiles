import { expect, test } from 'vitest';
import { createRecallTracker, findRefusal, isLimitError, RECALL_WINDOW_MS } from './limit-recall.ts';

const NOW = 1_800_000_000_000;
let id = 0;
const row = (seq: number, type: string, data: unknown, opts: { createdAt?: number; turnId?: string } = {}) => {
  const { createdAt = NOW - 5_000, turnId = 'turn-a' } = opts;
  return { id: `event-${++id}`, seq, type, createdAt, data, scope: type.startsWith('client/') ? { kind: 'thread' } : { kind: 'turn', turnId } };
};
const requested = (seq: number, text: string, extra: object = {}) =>
  row(seq, 'client/turn/requested', { initiator: 'user', originPluginId: null, requestId: `req-${seq}`, input: [{ type: 'text', text, mentions: [] }], ...extra });
const accepted = (seq: number, requestId: string, turnId?: string) => row(seq, 'turn/input/accepted', { clientRequestId: requestId }, { turnId });
// A request and the turn that took it in.
const asked = (seq: number, text: string, extra?: object) => [requested(seq, text, extra), accepted(seq + 0.5, `req-${seq}`)];
const limited = (seq: number, extra: object = {}, createdAt?: number) =>
  row(seq, 'provider/error', { message: 'Limit reached', errorInfo: { category: 'rate-limit', httpStatusCode: 429, providerCode: null }, ...extra }, { createdAt });
const ended = (seq: number, status = 'failed') => row(seq, 'turn/completed', { status });
const started = (seq: number, type: string) => row(seq, 'item/started', { item: { type } });
const find = (rows: Parameters<typeof findRefusal>[0], maxAgeMs = RECALL_WINDOW_MS) => findRefusal(rows, { now: NOW, maxAgeMs });

test('finds the prompt a rate limit refused', () => {
  const failure = limited(6);
  expect(find([...asked(2, 'earlier'), ended(3, 'completed'), ...asked(5, 'refused prompt'), failure, ended(7)])).toEqual({
    id: failure.id, requestId: 'req-5', failedAt: failure.createdAt, draft: { text: 'refused prompt', mentions: [], attachments: [] },
  });
});

test('row order does not matter', () => {
  expect(find([ended(7), limited(6), ...asked(5, 'refused prompt')])?.requestId).toBe('req-5');
});

test('a request turned away before the turn started counts as refused', () => {
  const rejected = row(6, 'client/turn/rejected', { requestId: 'req-5', reason: 'rate_limited', message: 'Rate limited' });
  expect(find([requested(5, 'refused prompt'), rejected])?.id).toBe(rejected.id);
  expect(find([requested(5, 'refused prompt'), row(6, 'client/turn/rejected', { requestId: 'req-5', reason: 'auth_required', message: 'Sign in' })])).toBeNull();
});

test('a rejection of another request restores nothing', () => {
  const rejected = row(8, 'client/turn/rejected', { requestId: 'req-other', reason: 'rate_limited', message: 'Rate limited' });
  expect(find([requested(5, 'still waiting'), rejected])).toBeNull();
});

test('a limit or an end in another turn is not about this prompt', () => {
  const limitIn = (turnId: string) => row(6, 'provider/error', { errorInfo: { category: 'rate-limit', httpStatusCode: 429 } }, { turnId });
  const endOf = (turnId: string) => row(7, 'turn/completed', { status: 'failed' }, { turnId });
  expect(find([...asked(5, 'p'), limitIn('turn-a'), endOf('turn-b')])).toBeNull();
  expect(find([...asked(5, 'p'), limitIn('turn-b'), endOf('turn-a')])).toBeNull();
  expect(find([...asked(5, 'p'), limitIn('turn-a'), endOf('turn-a')])).not.toBeNull();
  // Without an acceptance nothing ties the turn to the prompt.
  expect(find([requested(5, 'p'), limitIn('turn-a'), endOf('turn-a')])).toBeNull();
});

test('the reply that carries the limit notice is not work, but a command is', () => {
  expect(find([...asked(5, 'refused prompt'), started(6, 'agentMessage'), limited(7), ended(8)])).not.toBeNull();
  expect(find([...asked(5, 'half done'), started(6, 'commandExecution'), limited(7), ended(8)])).toBeNull();
});

test.each([
  ['the provider is still retrying', [...asked(5, 'p'), limited(6, { willRetry: true })]],
  ['the turn has not ended', [...asked(5, 'p'), limited(6)]],
  ['the turn failed for another reason', [...asked(5, 'p'), limited(6, { errorInfo: { category: 'overloaded', httpStatusCode: 529 } }), ended(7)]],
  ['a newer request is running', [...asked(5, 'p'), limited(6), ended(7), ...asked(8, 'next')]],
  ['the turn was sent by an agent', [...asked(5, 'p', { initiator: 'agent' }), limited(6), ended(7)]],
  ['the turn was sent by a plugin', [...asked(5, 'p', { originPluginId: 'sample-plugin' }), limited(6), ended(7)]],
  ['the turn recovered', [...asked(5, 'p'), limited(6), ended(7, 'completed')]],
  ['the request is older than the loaded events', [limited(6), ended(7)]],
  ['the prompt was empty', [...asked(5, ' '), limited(6), ended(7)]],
])('nothing to recall when %s', (_, rows) => { expect(find(rows)).toBeNull(); });

test('a failure up to 60 seconds old is recalled, an older one is not', () => {
  expect(find([...asked(5, 'p'), limited(6, {}, NOW - 60_000), ended(7)])).not.toBeNull();
  expect(find([...asked(5, 'p'), limited(6, {}, NOW - 60_001), ended(7)])).toBeNull();
});

test('limits are rate, quota and spend refusals, or any final 429', () => {
  const error = (category: string, httpStatusCode: number | null = null) => ({ category, httpStatusCode });
  expect(['rate-limit', 'billing', 'budget-exceeded'].map(category => isLimitError(error(category)))).toEqual([true, true, true]);
  expect(isLimitError(error('stream-disconnected', 429))).toBe(true);
  expect(isLimitError(error('unauthorized', 401))).toBe(false);
  expect(isLimitError(null)).toBe(false);
});

test('each failure is claimed once, and the memory of claims is bounded', () => {
  const tracker = createRecallTracker(2);
  expect([tracker.claim('a'), tracker.claim('a'), tracker.claim('b')]).toEqual([true, false, true]);
  tracker.claim('c');
  // The oldest claim made room; the newer ones are still remembered.
  expect([tracker.claim('b'), tracker.claim('c'), tracker.claim('a')]).toEqual([false, false, true]);
  tracker.release('a');
  expect(tracker.claim('a')).toBe(true);
});
