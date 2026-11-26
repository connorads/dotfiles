import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Overrides } from './policy.ts';
import { PolicyStore } from './policy-store.ts';

test('PolicyStore leaves in-memory state unchanged when kv.set fails', async () => {
  const map = new Map<string, Overrides>();
  const store = new PolicyStore(map, {
    async set() { throw new Error('disk full'); },
    async delete() {},
  });
  await assert.rejects(store.setAccess('work', 'slack/slack_send_message', 'allow'), /disk full/);
  assert.deepEqual(store.get('work'), {});
  assert.equal(map.has('work'), false);
});

test('PolicyStore serialises concurrent writes for the same profile so neither is lost', async () => {
  const map = new Map<string, Overrides>();
  const persisted: Overrides[] = [];
  let releaseFirst!: () => void;
  let calls = 0;
  const store = new PolicyStore(map, {
    async set(_key, value) {
      calls++;
      if (calls === 1) await new Promise<void>(resolve => { releaseFirst = resolve; });
      persisted.push({ ...(value as Overrides) });
    },
    async delete() {},
  });
  const first = store.setAccess('work', 'slack/slack_send_message', 'allow');
  const second = store.setAccess('work', 'slack/slack_send_message_draft', 'allow');
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(calls, 1, 'second write waits for the first to finish');
  releaseFirst();
  await Promise.all([first, second]);
  assert.deepEqual(persisted, [
    { 'slack/slack_send_message': 'allow' },
    { 'slack/slack_send_message': 'allow', 'slack/slack_send_message_draft': 'allow' },
  ]);
  assert.deepEqual(store.get('work'), {
    'slack/slack_send_message': 'allow',
    'slack/slack_send_message_draft': 'allow',
  });
});

test('PolicyStore recovers after a failed write so queued writes succeed', async () => {
  const map = new Map<string, Overrides>();
  let calls = 0;
  const store = new PolicyStore(map, {
    async set() {
      calls++;
      if (calls === 1) throw new Error('transient');
    },
    async delete() {},
  });
  const first = store.setAccess('work', 'slack/slack_send_message', 'allow');
  const second = store.setAccess('work', 'slack/slack_send_message_draft', 'allow');
  await assert.rejects(first, /transient/);
  await second;
  assert.deepEqual(store.get('work'), { 'slack/slack_send_message_draft': 'allow' });
});
