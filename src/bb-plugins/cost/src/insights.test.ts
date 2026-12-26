import assert from 'node:assert/strict';
import { test } from 'node:test';
import { byLength, byProvider, downsample, foldThreads, growth, histogram, requestPrices, requestTokens, rootOf, stats, type InsightPoint } from './insights.ts';
import type { UsageRow } from './ledger.ts';

const point = (threadId: string, usd: number, extra: Partial<InsightPoint> = {}): InsightPoint =>
  ({ threadId, title: threadId, provider: 'claude-code', usd, tokens: Math.round(usd * 1_000_000), requests: 10, turns: 2, peakContext: 40_000, subThreads: 0, ...extra });

test('statistics report the middle, the spread and how concentrated spend is', () => {
  const result = stats([1, 2, 3, 4, 100]);
  assert.equal(result.median, 3);
  assert.equal(result.mean, 22);
  assert.equal(result.max, 100);
  // The top tenth of five threads is one thread: 100 of 110.
  assert.ok(Math.abs(result.topTenShare - 100 / 110) < 1e-12);
  assert.ok(Math.abs(result.p90 - 61.6) < 1e-9);
});

test('sub-threads fold into the thread that started them', () => {
  const parents = new Map([['child', 'root'], ['grandchild', 'child']]);
  assert.equal(rootOf(parents, 'grandchild'), 'root');
  assert.equal(rootOf(new Map([['a', 'b'], ['b', 'a']]), 'a').length, 1);
  const folded = foldThreads([point('root', 1), point('child', 2, { peakContext: 90_000 }), point('grandchild', 3), point('solo', 5)],
    parents, () => undefined);
  assert.deepEqual(folded.map(value => [value.threadId, value.usd, value.tokens, value.requests, value.peakContext, value.subThreads]),
    [['root', 6, 6_000_000, 30, 90_000, 2], ['solo', 5, 5_000_000, 10, 40_000, 0]]);
});

test('a sub-thread whose root spent nothing still folds under the root', () => {
  const folded = foldThreads([point('child', 2)], new Map([['child', 'root']]),
    id => id === 'root' ? { title: 'Root thread', provider: 'codex' } : undefined);
  assert.deepEqual(folded.map(value => [value.threadId, value.title, value.provider, value.subThreads]), [['root', 'Root thread', 'codex', 1]]);
});

test('costs and tokens fall into decade bins, length bands and provider summaries', () => {
  const points = [
    point('a', 0.05, { tokens: 50_000 }),
    point('b', 0.5, { tokens: 500_000 }),
    point('c', 5, { tokens: 5_000_000, requests: 300 }),
    point('d', 50, { tokens: 50_000_000, requests: 300, provider: 'codex' }),
    point('e', 0, { tokens: 200_000_000, provider: 'antigravity' }),
  ];
  assert.deepEqual(histogram(points, 'cost').map(bin => bin.count), [2, 1, 1, 1, 0]);
  assert.deepEqual(histogram(points, 'tokens').map(bin => [bin.count, bin.value]),
    [[1, 50_000], [1, 500_000], [1, 5_000_000], [1, 50_000_000], [1, 200_000_000]]);
  const bands = byLength(points, 'requests', 'cost');
  assert.deepEqual(bands.map(band => band.count), [3, 0, 0, 2, 0]);
  assert.ok(Math.abs(bands[3]!.perRequest - 55 / 600) < 1e-12);
  const tokenBands = byLength(points, 'requests', 'tokens');
  assert.equal(tokenBands[3]!.median, 27_500_000);
  assert.ok(Math.abs(tokenBands[3]!.perRequest - 55_000_000 / 600) < 1e-6);
  const providers = byProvider(points, 'tokens');
  assert.equal(providers.find(row => row.provider === 'antigravity')?.total, 200_000_000);
});

test('growth compares the last tenth of requests with the first and downsample preserves peaks', () => {
  assert.equal(growth(Array(10).fill(1)), null);
  assert.equal(growth([...Array(10).fill(1), ...Array(10).fill(3)]), 3);
  // Unpriced (null) requests are skipped rather than counted as $0.
  assert.equal(growth([...Array(10).fill(1), ...Array(20).fill(null)]), null);
  assert.equal(growth([...Array(10).fill(1), ...Array(10).fill(null), ...Array(10).fill(2)]), 2);
  // Cost peak and token peak on different requests both survive downsampling.
  const costs = Array.from({ length: 1600 }, (_, i) => i === 800 ? 5 : 0.1);
  const tokenCounts = Array.from({ length: 1600 }, (_, i) => i === 420 ? 400_000 : 10_000);
  const sampled = downsample(costs, tokenCounts, 160);
  assert.ok(sampled.length <= 160);
  assert.equal(Math.max(...sampled.map(point => point.usd)), 5);
  assert.equal(Math.max(...sampled.map(point => point.tokens)), 400_000);
  // Unpriced threads fall back to token peaks.
  const unpriced = downsample(Array(400).fill(0), Array.from({ length: 400 }, (_, i) => i === 123 ? 900_000 : 5_000), 100);
  assert.equal(Math.max(...unpriced.map(point => point.tokens)), 900_000);
  const row: UsageRow = {
    day: null, provider: 'claude-code', model: 'm', threadId: null, cwd: null, speed: 'standard',
    over200k: 0, over272k: 0, requests: 1, input: 100, cacheRead: 900, cacheWrite5m: 50, cacheWrite1h: 25, output: 125, webSearches: 0, lastAt: 1,
  };
  assert.deepEqual(requestTokens([row]), [1200]);
  assert.deepEqual(requestPrices([row], {}), [null]);
});
