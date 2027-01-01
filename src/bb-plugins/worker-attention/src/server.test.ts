import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import plugin from '../server.ts';

const worker = makeThreadResponse({
  id: 'worker', title: 'Review', visibility: 'hidden', originPluginId: 'workflows', lifecycleOwnerThreadId: 'owner',
});
const row = {
  threadId: 'worker', turnId: 'turn', status: 'pending', createdAt: 1, resolution: null, statusReason: null, resolvedAt: null,
} as const;
const executor = {
  ...row, id: 'approval',
  origin: { kind: 'plugin', pluginId: 'executor', rendererId: 'executor-approval' },
  payload: {
    kind: 'plugin', title: 'Allow Notes / read?',
    data: { kind: 'approval', appId: 'notes', appName: 'Notes', connectionId: 'demo', connectionName: 'Demo', tool: 'read', arguments: {} },
  },
} as const;
const question = {
  ...row, id: 'question', providerId: 'example', providerRequestId: 'prompt', providerThreadId: 'example-thread',
  payload: { kind: 'user_question' as const, questions: [{ id: 'q', prompt: 'Which file?', allowFreeText: true, multiSelect: false, required: true }] },
};

function host(channels: string[] | Error, subscriptions: object[] = []) {
  const { bb, harness } = createFakePluginHost({ sdk: {
    plugins: { callRpc: async ({ method, outputSchema }) => {
      if (method === 'pushSubscriptions.list') return outputSchema.parse({ subscriptions });
      if (channels instanceof Error) throw channels;
      return outputSchema.parse({ ok: true, channels });
    } },
    threads: { send: async () => ({ ok: true, delivery: 'sent' }) },
  } });
  plugin(bb);
  return harness;
}

test('hidden questions and Executor approvals reach the owner once each with both local channels off', async () => {
  const harness = host(['mobile']);
  await harness.setSettings({ visual: 'Off', audio: 'Off' });
  for (const interaction of [executor, question, executor]) {
    const result = await harness.emitThreadEvent('interaction.pending', { thread: worker, interaction });
    assert.deepEqual(result.errors, []);
  }
  assert.deepEqual(harness.realtimeSignals.map(signal => signal.payload), [
    { cue: 'Permission', interactionId: 'approval', threadId: 'worker', title: 'Review' },
    { cue: 'Question', interactionId: 'question', threadId: 'worker', title: 'Review' },
  ]);
  const messages = harness.sdk.callsTo('threads.send');
  assert.equal(messages.length, 2);
  assert.match(JSON.stringify(messages[0]), /"threadId":"owner".*Allow Notes/);
  assert.match(JSON.stringify(messages[1]), /"threadId":"owner".*Which file/);
  const pushes = harness.sdk.callsTo('plugins.callRpc');
  assert.equal(pushes.length, 2);
  assert.match(JSON.stringify(pushes[0]), /notifications.send.*needs approval.*"threadId":"worker"/);
  assert.match(JSON.stringify(pushes[1]), /notifications.send.*needs input.*"threadId":"worker"/);
  assert.deepEqual(harness.logEntries, []);
});

test('visible requests keep their cues without escalating, and settled rows stay silent', async () => {
  const harness = host([]);
  const thread = { ...worker, visibility: 'visible' as const };
  const neutral = { ...executor, id: 'request', origin: { ...executor.origin, pluginId: 'other' } };
  for (const interaction of [neutral, executor, { ...question, status: 'resolved' as const }]) {
    await harness.emitThreadEvent('interaction.pending', { thread, interaction });
  }
  assert.deepEqual(harness.realtimeSignals.map(signal => signal.payload), [
    { cue: 'Request', interactionId: 'request', threadId: 'worker', title: 'Review' },
    { cue: 'Permission', interactionId: 'approval', threadId: 'worker', title: 'Review' },
  ]);
  assert.equal(harness.sdk.calls.length, 0);
});

for (const [name, channels, reason] of [
  ['empty delivery', [], /no channel/i],
  ['web broadcast without mobile subscriptions', ['web', 'desktop'], /no mobile subscriptions/i],
  ['push failure', new Error('offline'), /offline/],
] as const) {
  test(name + ' warns and still sends the owner message', async () => {
    const harness = host(channels instanceof Error ? channels : [...channels]);
    await harness.emitThreadEvent('interaction.pending', { thread: worker, interaction: question });
    assert.equal(harness.sdk.callsTo('threads.send').length, 1);
    assert.ok(harness.logEntries.some(entry => entry.level === 'warn' && reason.test(entry.message)));
  });
}

test('a web broadcast with a registered phone does not report missing subscriptions', async () => {
  const harness = host(['web'], [{ id: 'demo' }]);
  await harness.emitThreadEvent('interaction.pending', { thread: worker, interaction: executor });
  assert.deepEqual(harness.logEntries, []);
});
