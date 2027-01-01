import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import plugin, { rpcContract } from '../server.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bbSample, hasCacheEvidence, reportsCache, prefixStats, cacheStateSchema, expiresAt, HISTORY_LIMIT, hitRatio, initialState, observe, type CacheState, type Observation } from './cache.ts';

const run = (observations: Observation[]) => observations.reduce<CacheState>(observe, initialState());
const request = (at: number, prompt: number, read: number, { ttlMs = null, model = null }: { ttlMs?: number | null; model?: string | null } = {}): Observation =>
  ({ kind: 'usage', sample: { at, prompt, read, write: prompt - read, ttlMs, model } });
const hour = 3_600_000;

test('Codex input already contains cached tokens', () => {
  const sample = bbSample('codex', { inputTokens: 133468, cachedInputTokens: 133248, cacheReadInputTokens: 133248, cacheWriteInputTokens: 0 }, 1);
  assert.deepEqual(sample, { at: 1, prompt: 133468, read: 133248, write: 0, ttlMs: null, model: null });
});

test('Pi input excludes cache reads and writes', () => {
  const sample = bbSample('pi', { inputTokens: 22, cachedInputTokens: 630815, cacheReadInputTokens: 577111, cacheWriteInputTokens: 53704 }, 1);
  assert.equal(sample.prompt, 630837);
  assert.equal(Math.round(hitRatio(sample.read, sample.prompt)! * 100), 91);
});

test('a request that re-sends the previous prompt uncached counts as a miss with its idle gap', () => {
  const state = run([request(0, 100000, 99000), request(420000, 101000, 0)]);
  assert.equal(state.misses, 1);
  assert.deepEqual(state.lastMiss, { at: 420000, tokens: 100000, idleMs: 420000, cause: 'idle' });
});

test('the uncached tail of a warm request is noise, not a miss', () => {
  const state = run([request(0, 100000, 99000), request(1, 101500, 100224)]);
  assert.equal(state.misses, 0);
});

test('a partial hit under a quarter of the shared prefix is not a miss, whatever its size', () => {
  // OpenAI often serves part of a warm prefix; Claude Code trims old tool results mid-prefix.
  const state = run([request(0, 400000, 399000), request(1, 401000, 320000)]);
  assert.equal(state.misses, 0);
});

test('a miss past the cache lifetime is expired', () => {
  const state = run([request(0, 100000, 0, { ttlMs: hour }), request(hour + 1, 101000, 0)]);
  assert.equal(state.lastMiss?.cause, 'expired');
});

test('a miss on a different model names the switch, even past the lifetime', () => {
  const state = run([request(0, 100000, 0, { ttlMs: hour, model: 'claude-fable-5-1' }), request(2 * hour, 101000, 0, { ttlMs: hour, model: 'claude-opus-5-5' })]);
  assert.equal(state.lastMiss?.cause, 'model');
});

test('transcript signals before a warm miss name its cause, and clear on the next request', () => {
  const tools = run([request(0, 100000, 0, { ttlMs: hour }), { kind: 'signal', signal: 'tools' }, request(1000, 101000, 0)]);
  assert.equal(tools.lastMiss?.cause, 'tools');
  const prefix = run([request(0, 100000, 0, { ttlMs: hour }), { kind: 'signal', signal: 'prefix' }, request(1000, 101000, 0)]);
  assert.equal(prefix.lastMiss?.cause, 'prefix');
  const cleared = run([request(0, 100000, 0, { ttlMs: hour }), { kind: 'signal', signal: 'tools' }, request(1000, 101000, 100000), request(2000, 102000, 0)]);
  assert.equal(cleared.lastMiss?.cause, 'idle');
});

test('an expired cache stays expired even when a resumed session also re-sent its account', () => {
  const state = run([request(0, 100000, 0, { ttlMs: hour }), { kind: 'signal', signal: 'account' }, request(2 * hour, 101000, 0)]);
  assert.equal(state.lastMiss?.cause, 'expired');
});

test('compaction resets the baseline, so the smaller rebuilt prompt is not a miss', () => {
  const state = run([request(0, 150000, 149000), { kind: 'reset' }, request(1, 30000, 0), request(2, 31000, 29952)]);
  assert.equal(state.misses, 0);
});

test('every read refreshes the cache lifetime from the last write', () => {
  const state = run([request(0, 50000, 0, { ttlMs: hour }), request(600000, 51000, 50000)]);
  assert.equal(expiresAt(state), 600000 + hour);
});

test('expiry is unknown until a request reports its cache lifetime', () => {
  assert.equal(expiresAt(run([request(0, 50000, 49000)])), null);
});

test('an account switch makes a warm cache cold at once', () => {
  const state = run([request(0, 100000, 99000, { ttlMs: hour }), { kind: 'invalidate', at: 60000 }]);
  assert.equal(expiresAt(state), 60000);
});

test('the request after an account switch is a miss caused by the switch and warms the cache again', () => {
  const state = run([request(0, 100000, 99000, { ttlMs: hour }), { kind: 'invalidate', at: 60000 }, request(120000, 101000, 12000, { ttlMs: hour })]);
  assert.equal(state.misses, 1);
  assert.equal(state.lastMiss?.cause, 'account');
  assert.equal(expiresAt(state), 120000 + hour);
});

test('state stored before account switches were tracked still parses', () => {
  const stored = { last: null, ttlMs: null, prompt: 1, read: 1, misses: 1, missedTokens: 2000, lastMiss: { at: 1, tokens: 2000, idleMs: 5 } };
  const state = cacheStateSchema.parse(stored);
  assert.equal(state.invalidatedAt, null);
  assert.equal(state.lastMiss?.cause, 'idle');
});

test('history keeps each request with its miss, newest last, capped at the limit', () => {
  const observations = Array.from({ length: HISTORY_LIMIT + 5 }, (_, i) => request(i * 1000, 10000 + i * 100, 10000 + i * 100 - 100));
  const state = run([...observations, request(900_000_000, 20000, 0)]);
  assert.equal(state.history.length, HISTORY_LIMIT);
  assert.deepEqual(state.history.at(-1), { at: 900_000_000, prompt: 20000, read: 0, write: 20000, afterReset: false,
    miss: { tokens: 10000 + (HISTORY_LIMIT + 4) * 100, idleMs: 900_000_000 - (HISTORY_LIMIT + 4) * 1000, cause: 'idle' } });
  assert.equal(state.history.at(-2)?.miss, null);
});

test('history marks the first request after compaction', () => {
  const state = run([request(0, 150000, 149000), { kind: 'reset' }, request(1, 30000, 0)]);
  assert.deepEqual(state.history.map(entry => entry.afterReset), [false, true]);
});

test('state stored before history was kept parses with an empty history', () => {
  const stored = { last: null, ttlMs: null, prompt: 1, read: 1, misses: 0, missedTokens: 0, lastMiss: null, invalidatedAt: null };
  assert.deepEqual(cacheStateSchema.parse(stored).history, []);
});

test('zero cache reads require a provider with known support or evidence of caching', () => {
  const first = observe(initialState(), { kind: 'usage', sample: bbSample('codex', { inputTokens: 2000, cachedInputTokens: 0 }, 1) });
  assert.equal(hasCacheEvidence(first), false);
  assert.equal(reportsCache('codex'), true);
  assert.equal(reportsCache('claude-code'), true);
  assert.equal(reportsCache('acp-example'), false);
  const supported = run([request(1, 2000, 0)]);
  assert.equal(hasCacheEvidence(supported), true);
  const pastRead = run([request(1, 2000, 1500), request(2, 2000, 0)]);
  assert.equal(hasCacheEvidence(pastRead), true);
});

test('the longest stable prefix spans turns, including its baseline, while the current streak counts hits', () => {
  const usage = (turnId: string, at: number, read: number): Observation => ({
    kind: 'usage', turnId, sample: { at, prompt: 10000, read, write: 0, ttlMs: null, model: null },
  });
  const state = run([
    usage('a', 1, 0), usage('a', 2, 9600), usage('b', 3, 9000), usage('c', 4, 7500),
    { kind: 'signal', signal: 'prefix' }, usage('d', 5, 4000), usage('e', 6, 0), usage('f', 7, 9600),
  ]);
  assert.deepEqual(prefixStats(cacheStateSchema.parse(state).history), {
    streak: 1, longest: 3, unit: 'turn', causes: { prefix: 1, idle: 1 },
  });
});

test('a reset or zero-read request breaks a streak even below the miss floor', () => {
  const state = run([request(1, 500, 300), request(2, 500, 300), { kind: 'reset' },
    request(3, 500, 200), request(4, 500, 0)]);
  assert.deepEqual(prefixStats(state.history), { streak: 0, longest: 2, unit: 'request', causes: {} });
});

test('prefix statistics only count the visible window and never invent a baseline for its first hit', () => {
  const state = run([request(0, 9000, 0), request(1, 9000, 0),
    ...Array.from({ length: HISTORY_LIMIT }, (_, at) => request(at + 2, 9000, 8800))]);
  assert.deepEqual(prefixStats(state.history), { streak: HISTORY_LIMIT, longest: HISTORY_LIMIT, unit: 'request', causes: {} });
});

test('the BB thread RPC hides unsupported zeroes and keeps turn IDs across event syncs', async () => {
  const usage = { inputTokens: 8192, cachedInputTokens: 0, outputTokens: 100, reasoningOutputTokens: 0, totalTokens: 8292 };
  const { bb, harness } = createFakePluginHost({ sdk: { threads: {
    get: async ({ threadId }) => makeThreadResponse({ id: threadId, providerId: threadId }),
    events: { list: async ({ threadId, afterSeq }) => [{
      id: 'sample', type: 'thread/tokenUsage/updated', threadId, seq: afterSeq ? 2 : 1, createdAt: 1,
      scope: { kind: 'turn', turnId: afterSeq ? 'next' : 'first' },
      data: { providerThreadId: 'session', tokenUsage: { last: usage, total: usage, modelContextWindow: null } },
    }] },
  } } });
  try {
    plugin(bb);
    const sync = async (id: string) => {
      await harness.behavior.emitThreadEvent('thread.idle', { thread: makeThreadResponse({ id }), lastAssistantText: null });
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(harness.inspection.logEntries, []);
      return rpcContract.thread.output.parse(await harness.behavior.callRpc('thread', { threadId: id }));
    };
    assert.equal(await sync('acp-sample'), null);
    assert.deepEqual((await sync('codex'))?.history.map(entry => entry.turnId), ['first']);
    assert.deepEqual((await sync('codex'))?.history.map(entry => entry.turnId), ['first', 'next']);
  } finally { await harness.lifecycle.dispose(); }
});
