import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { PluginBrowserBbSdk } from '@get-bb/plugin-sdk/app';
import { createFakeSdk } from '@get-bb/plugin-sdk/testing';
import { noticeQueue, noticeReceiver } from './notices.ts';

test('thread changes and reconnection clear only settled notices until the receiver stops', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const controller = new AbortController();
  const rendered: string[] = [];
  const queue = noticeQueue(item => rendered.push(item?.threadId ?? 'none'), () => false);
  t.after(() => queue.dispose());
  const show = noticeReceiver(queue, controller.signal);
  const subscriptions = new Set<Parameters<PluginBrowserBbSdk['subscribe']>[0]>();
  const reads: string[] = [];
  const pending = new Set(['first', 'second']);
  const { sdk } = createFakeSdk({ pluginId: 'worker-attention', overrides: {
    subscribe(input) {
      subscriptions.add(input);
      return () => subscriptions.delete(input);
    },
    threads: { interactions: { list: async ({ threadId, signal }) => {
      assert.equal(signal, controller.signal);
      reads.push(threadId);
      return pending.has(threadId) ? [{ id: 'request-' + threadId, status: 'pending' }] : [];
    } } },
  } });
  for (const threadId of pending) {
    show({ cue: 'Question', threadId, interactionId: 'request-' + threadId, title: 'Choose', open() {} }, sdk as unknown as PluginBrowserBbSdk);
  }
  await setImmediate();
  assert.deepEqual(reads, ['first', 'second']);
  assert.equal(subscriptions.size, 2);
  const thread = [...subscriptions].find(sub => sub.event === 'thread:changed');
  const connection = [...subscriptions].find(sub => sub.event === 'realtime:connection');
  assert.ok(thread && connection);

  const changed = { type: 'changed', entity: 'thread', id: 'first' } as const;
  thread.callback({ ...changed, changes: ['title-changed'] });
  connection.callback({ state: 'connected', reconnected: false, reconnectDelayMs: null });
  thread.callback({ ...changed, changes: ['interactions-changed'], metadata: { hasPendingInteraction: false } });
  await setImmediate();
  assert.equal(rendered.at(-1), 'second');
  assert.deepEqual(reads, ['first', 'second']);

  thread.callback({ ...changed, id: 'second', changes: ['interactions-changed'] });
  await setImmediate();
  assert.deepEqual(reads, ['first', 'second', 'second']);
  assert.equal(rendered.at(-1), 'second');

  pending.clear();
  connection.callback({ state: 'connected', reconnected: true, reconnectDelayMs: null });
  await setImmediate();
  assert.equal(rendered.at(-1), 'none');
  controller.abort();
  assert.equal(subscriptions.size, 0);
});
