import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  boundApprovalArgs, describeApprovalSubmission, ThreadApprovalQueue,
} from './approval.ts';
import { GRANT_PREFIX, ThreadGrantStore, type GrantKvLike } from './thread-grants.ts';

function memoryKv(): GrantKvLike & { store: Map<string, unknown> } {
  const store = new Map<string, unknown>();
  return {
    store,
    async get<T>(key: string) { return store.get(key) as T | undefined; },
    async set(key: string, value: unknown) { store.set(key, value); },
    async delete(key: string) { store.delete(key); },
    async list(prefix = '') { return [...store.keys()].filter(k => k.startsWith(prefix)); },
  };
}

test('boundApprovalArgs preserves small args and trims huge strings below the interaction payload cap', () => {
  const small = boundApprovalArgs({ channel: '#tech', text: 'hello' });
  assert.deepEqual(small, { arguments: { channel: '#tech', text: 'hello' }, truncated: false });

  const huge = boundApprovalArgs({ html: 'x'.repeat(25_000), title: 'Report' });
  assert.equal(huge.truncated, true);
  assert.equal(huge.arguments.title, 'Report');
  assert.equal(typeof huge.arguments.html, 'string');
  assert.match(huge.arguments.html as string, /25000 chars/);
  assert.ok(Buffer.byteLength(JSON.stringify(huge.arguments), 'utf8') < 20_000);
});

test('describeApprovalSubmission formats timeline titles and denial notes', () => {
  assert.deepEqual(describeApprovalSubmission('Slack', 'slack_send_message', { action: 'allow-once' }), {
    title: 'Allowed Slack/slack_send_message once',
  });
  assert.deepEqual(describeApprovalSubmission('Slack', 'slack_send_message', { action: 'allow-thread', scope: 'tool' }), {
    title: 'Allowed Slack/slack_send_message for this thread',
  });
  assert.deepEqual(describeApprovalSubmission('Claude Code Artifacts', 'Artifact', { action: 'always-allow', scope: 'connector' }), {
    title: 'Always allowed Claude Code Artifacts',
  });
  assert.deepEqual(describeApprovalSubmission('Slack', 'slack_send_message', { action: 'deny', note: 'Use draft' }), {
    title: 'Denied Slack/slack_send_message',
    detail: 'Use draft',
  });
});

test('ThreadApprovalQueue serialises prompts within one thread and runs other threads independently', async () => {
  const queue = new ThreadApprovalQueue();
  const order: string[] = [];
  let releaseFirst!: () => void;

  const t1a = queue.enqueue('thr_1', async () => {
    order.push('t1a:start');
    await new Promise<void>(resolve => { releaseFirst = resolve; });
    order.push('t1a:end');
    return 'a';
  });
  const t1b = queue.enqueue('thr_1', async () => {
    order.push('t1b:start');
    return 'b';
  });
  const t2 = queue.enqueue('thr_2', async () => {
    order.push('t2:run');
    return 'c';
  });

  await t2;
  assert.deepEqual(order, ['t1a:start', 't2:run']);
  releaseFirst();
  assert.deepEqual(await Promise.all([t1a, t1b]), ['a', 'b']);
  assert.deepEqual(order, ['t1a:start', 't2:run', 't1a:end', 't1b:start']);
});

test('ThreadGrantStore persists grants in KV, prunes expired entries on load, and clears on archive/delete', async () => {
  const kv = memoryKv();
  let clock = 10_000;
  const store = new ThreadGrantStore(kv, { now: () => clock, ttlMs: 1_000 });

  await store.grant('thr_keep', 'slack/slack_send_message');
  assert.equal(store.get('thr_keep').has('slack/slack_send_message'), true);
  assert.ok(kv.store.has(`${GRANT_PREFIX}thr_keep`));

  // Simulate an expired entry persisted earlier.
  await kv.set(`${GRANT_PREFIX}thr_stale`, { keys: ['slack/*'], updatedAt: 1_000 });

  const reloaded = new ThreadGrantStore(kv, { now: () => clock, ttlMs: 1_000 });
  await reloaded.load();
  assert.equal(reloaded.get('thr_keep').has('slack/slack_send_message'), true);
  assert.equal(reloaded.get('thr_stale').size, 0);
  assert.equal(kv.store.has(`${GRANT_PREFIX}thr_stale`), false);

  // Lazy TTL expiry on get().
  clock += 2_000;
  assert.equal(reloaded.get('thr_keep').size, 0);

  // Explicit clear on archive/delete.
  await reloaded.grant('thr_clear', 'claude code artifacts/*');
  assert.equal(reloaded.get('thr_clear').size, 1);
  await reloaded.clear('thr_clear');
  assert.equal(reloaded.get('thr_clear').size, 0);
  assert.equal(kv.store.has(`${GRANT_PREFIX}thr_clear`), false);
});
