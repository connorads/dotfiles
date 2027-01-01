import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import plugin, { rpcContract } from '../server.ts';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { descendantSql, Ledger, migrations, spendParent } from './ledger.ts';
import { parseLiteLlm } from './prices.ts';
import type { UsageRecord } from './records.ts';
import { groupProjects, summarise, sumTokens, threadCost, topThreads, type ThreadLine } from './report.ts';

function database() {
  const db = new DatabaseSync(':memory:');
  for (const statement of migrations) db.exec(statement);
  return db;
}
const ledger = () => new Ledger(database());
const record = (key: string, extra: Partial<UsageRecord> = {}): UsageRecord => ({
  key, provider: 'claude-code', sessionId: 'sess-1', at: new Date(2026, 10, 3, 12).getTime(), model: 'claude-opus-5-5',
  input: 1000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 1000, reasoning: 0, speed: 'standard', webSearches: 0, ...extra,
});
const filler = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`model-${i}`, { mode: 'chat', input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 }]));
const cards = parseLiteLlm({ ...filler, 'claude-opus-5-5': { mode: 'chat', input_cost_per_token: 4e-6, output_cost_per_token: 2e-5 } });
const cursor = { size: 10, offset: 10, context: {} };

test('a request seen again keeps its larger copy and counts once', () => {
  const store = ledger();
  store.ingest('host', '/a.jsonl', { cursor, records: [record('k1', { output: 10 })] });
  store.ingest('host', '/a.jsonl', { cursor, records: [record('k1', { output: 1000 }), record('k1', { output: 5 })] });
  store.mapThread({ threadId: 'thr_1', title: 'Fix', projectId: null, provider: 'claude-code', parentId: null }, ['sess-1'], 1);
  const cost = threadCost(store.threadRows('thr_1'), cards);
  assert.equal(cost.requests, 1);
  // 1000×4e-6 + 1000×2e-5
  assert.ok(Math.abs(cost.usd - 0.024) < 1e-12);
  assert.equal(store.counts().requests, 1);
});

test('file cursors survive with their parser context', () => {
  const store = ledger();
  store.ingest('host', '/codex.jsonl', { cursor: { size: 99, offset: 80, context: { sessionId: 's', model: 'gpt-6.1-sol' } }, records: [] });
  assert.deepEqual(store.cursors('host').get('/codex.jsonl'), { size: 99, offset: 80, context: { sessionId: 's', model: 'gpt-6.1-sol' } });
});

test('the summary fills empty days, separates usage outside BB, and counts unpriced models', () => {
  const store = ledger();
  store.ingest('host', '/a.jsonl', { cursor, records: [
    record('k1', { output: 2000 }),
    record('k2', { sessionId: 'cli-session' }),
    record('k3', { model: 'codex-auto-review', provider: 'codex', sessionId: 'cli-codex', at: new Date(2026, 10, 1, 9).getTime() }),
  ], sessions: { 'sess-1': '/work/app', 'cli-session': '/work/game', 'cli-codex': '/work/game' } });
  store.mapThread({ threadId: 'thr_1', title: 'Fix', projectId: null, provider: 'claude-code', parentId: null }, ['sess-1'], 1);
  const summary = summarise(store.rowsSince(0), cards, '2026-11-01', '2026-11-04');
  assert.deepEqual(summary.days.map(day => [day.day, Math.round(day.usd * 1000)]),
    [['2026-11-01', 0], ['2026-11-02', 0], ['2026-11-03', 68], ['2026-11-04', 0]]);
  // Unpriced models still count in daily and provider token totals.
  assert.deepEqual(summary.days.map(day => [day.day, day.tokens, day.tokensByProvider]),
    [['2026-11-01', 2000, { codex: 2000 }], ['2026-11-02', 0, {}], ['2026-11-03', 5000, { 'claude-code': 5000 }], ['2026-11-04', 0, {}]]);
  assert.deepEqual(summary.tokensByProvider, { 'claude-code': 5000, codex: 2000 });
  // Usage outside BB groups by directory; a mapped thread never shows its directory.
  assert.deepEqual(summary.threads.map(line => [line.threadId, line.cwd, Math.round(line.usd * 1000), line.providers]),
    [['thr_1', null, 44, ['claude-code']], [null, '/work/game', 24, ['claude-code', 'codex']]]);
  assert.equal(summary.total.unpricedTokens, 2000); // k3: 1000 input + 1000 output
  assert.equal(summary.models.find(model => model.model === 'codex-auto-review')?.priced, false);
});

test('projects gather their threads and the CLI usage in their checkouts', () => {
  const store = ledger();
  store.ingest('host', '/a.jsonl', { cursor, records: [
    record('k1'), record('k2', { sessionId: 'cli-in-app' }), record('k3', { sessionId: 'cli-elsewhere' }),
  ], sessions: { 'sess-1': '/work/app', 'cli-in-app': '/work/app/packages/web', 'cli-elsewhere': '/work/scratch' } });
  store.mapThread({ threadId: 'thr_1', title: 'Fix', projectId: 'proj_app', provider: 'claude-code', parentId: null }, ['sess-1'], 1);
  const { threads } = summarise(store.rowsSince(0), cards, '2026-11-03', '2026-11-03');
  const app = { projectId: 'proj_app', name: 'app' };
  const projects = groupProjects(threads, () => app, cwd => cwd.startsWith('/work/app') ? app : null);
  assert.deepEqual(projects.map(line => [line.name, line.threads, Math.round(line.usd * 1000), Math.round(line.outsideUsd * 1000), line.outsideTokens]),
    [['app', 1, 48, 24, 2000], ['scratch', 0, 24, 24, 2000]]);
});

test('topThreads keeps the union of the top threads by cost and by tokens', () => {
  const line = (threadId: string, usd: number, input: number): ThreadLine => ({
    threadId, cwd: null, providers: ['claude-code'], usd, requests: 1, unpricedTokens: 0, lastAt: 1,
    parts: { input: usd, cacheRead: 0, cacheWrite: 0, output: 0, other: 0 },
    tokens: { input, cacheRead: 0, cacheWrite: 0, output: 0 },
  });
  const lines = [line('dear-1', 10, 500), line('dear-2', 8, 100), line('small', 5, 50), line('unpriced-big', 0, 9_000_000)];
  const kept = topThreads(lines, 2);
  assert.deepEqual(kept.map(item => item.threadId), ['dear-1', 'dear-2', 'unpriced-big']);
  assert.equal(sumTokens(kept[2]!.tokens), 9_000_000);
});

test('thread lengths count requests, turns and the largest prompt', () => {
  const store = ledger();
  store.ingest('host', '/a.jsonl', { cursor, records: [record('k1', { cacheRead: 150_000 }), record('k2')],
    turns: [{ key: 't1', sessionId: 'sess-1', at: 1 }, { key: 't1', sessionId: 'sess-1', at: 1 }, { key: 't2', sessionId: 'sess-1', at: 2 }] });
  store.mapThread({ threadId: 'thr_1', title: 'Fix', projectId: null, provider: 'claude-code', parentId: 'thr_0' }, ['sess-1'], 1);
  assert.deepEqual(store.lengths(0).get('thr_1'), { requests: 2, turns: 2, peakContext: 151_000 });
  assert.deepEqual([...store.parents()], [['thr_1', 'thr_0']]);
  assert.equal(store.threadRequests('thr_1').length, 2);
});

test('descendant spend looks up requests by session without scanning the ledger', () => {
  const db = database();
  try {
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${descendantSql}`).all({ threadId: 'leaf' })
      .map(row => row.detail).join('\n');
    assert.doesNotMatch(plan, /SCAN r\b/);
    assert.match(plan, /SEARCH r USING INDEX requests_session/);
    assert.match(plan, /SEARCH t USING INDEX threads_parent/);
  } finally { db.close(); }
});

test('sub-thread spend includes nested workers through an empty parent and excludes peers, ancestors and CLI requests', () => {
  const store = ledger();
  const map = (threadId: string, parentId: string | null, lifecycleOwnerThreadId: string | null = null) =>
    store.mapThread({ threadId, title: 'Build', projectId: null, provider: 'claude-code',
      parentId: spendParent({ parentThreadId: parentId, lifecycleOwnerThreadId }) }, [threadId], 1);
  map('root', null);
  map('focus', 'root');
  map('peer', 'root');
  map('worker', null, 'focus');
  map('nested', 'worker', 'root');
  map('helper', 'focus');
  const records = ['root', 'peer', 'nested', 'helper', 'cli'].map(sessionId => record(sessionId, { sessionId }));
  store.ingest('host', '/usage.jsonl', { cursor, records });
  assert.equal(store.threadRows('focus').length, 0);
  const spend = threadCost(store.descendantRows('focus'), cards);
  assert.equal(spend.requests, 2);
  assert.ok(Math.abs(spend.usd - 0.048) < 1e-12);
  assert.equal(threadCost(store.descendantRows('worker'), cards).requests, 1);
  assert.deepEqual(store.descendantRows('helper'), []);
  map('root', 'worker');
  assert.equal(threadCost(store.descendantRows('root'), cards).requests, 3);
});

test('workers going idle together share a scan and each contributes to the origin chip', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { bb, harness } = createFakePluginHost({
    sdk: {
      environments: { get: async () => ({
        id: 'env', hostId: 'host', projectId: 'project', hostLifecycle: 'active', status: 'ready',
        lifecycle: { phase: 'active', retireAt: null, teardown: null }, managed: false, name: null, path: null,
        isGitRepo: false, isWorktree: false, baseBranch: null, branchName: null, defaultBranch: null, mergeBaseBranch: null,
        environmentProviderId: null, environmentProviderInstanceKey: null, environmentProviderSelection: null,
        workspaceProvisionType: null, createdAt: 1, updatedAt: 1,
      }) },
      threads: { events: { list: async ({ threadId }) => [{
        id: threadId, type: 'thread/identity', threadId, scope: { kind: 'thread' }, seq: 1, createdAt: 1,
        data: { providerThreadId: threadId },
      }] } },
    },
    experimental_callHostRpc: () => ({ files: [] }),
  });
  const db = new DatabaseSync(':memory:');
  // SAFETY: the plugin uses only Ledger's Database subset, also exercised above with node:sqlite.
  bb.storage.database = () => db as unknown as ReturnType<typeof bb.storage.database>;
  bb.storage.migrate = (_, statements) => { for (const statement of statements) db.exec(statement); };
  try {
    plugin(bb);
    const read = async (threadId: string) => rpcContract.thread.output.parse(await harness.behavior.callRpc('thread', { threadId }));
    assert.equal(await read('origin'), null);
    const store = new Ledger(db);
    store.savePrices(1, cards);
    const ids = ['first', 'second'];
    store.ingest('host', '/sample.jsonl', { cursor, records: ids.map(id => record(id, { sessionId: id })) });
    for (const id of ids) {
      const thread = makeThreadResponse({ id, environmentId: 'env', providerId: 'codex', lifecycleOwnerThreadId: 'origin' });
      await harness.behavior.emitThreadEvent('thread.idle', { thread, lastAssistantText: null });
    }
    t.mock.timers.tick(3000);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(harness.inspection.logEntries, []);
    assert.equal(harness.inspection.experimental_hostRpcCalls.length, 1);
    assert.equal((await read('origin'))?.subThreads?.requests, 2);
    assert.equal((await read('first'))?.requests, 1);
    assert.equal(harness.inspection.realtimeSignals.at(-1)?.channel, 'usage-changed');
  } finally { db.close(); await harness.lifecycle.dispose(); }
});
