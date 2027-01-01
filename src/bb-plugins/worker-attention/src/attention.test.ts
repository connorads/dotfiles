import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cueFor, notice, policies, route, schedule, type Cue } from './attention.ts';

import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import plugin from '../server.ts';

test('distinguishes worker completion, thread completion, input and errors', () => {
  const root = { parentThreadId: null, lifecycleOwnerThreadId: null };
  assert.equal(cueFor({ kind: 'idle', thread: root }), 'Done');
  for (const thread of [{ ...root, parentThreadId: 'parent' }, { ...root, lifecycleOwnerThreadId: 'owner' }]) {
    assert.equal(cueFor({ kind: 'idle', thread }), 'SubagentDone');
  }
  assert.equal(cueFor({ kind: 'failed' }), 'Error');
  assert.equal(cueFor({ kind: 'pending', payload: 'approval' }), 'Permission');
  for (const payload of ['user_question', 'request_answer', 'provider-pi/extension-ui']) {
    assert.equal(cueFor({ kind: 'pending', payload }), 'Question');
  }
  assert.equal(cueFor({ kind: 'pending', payload: 'plugin_submitted' }), null);
});

test('each channel follows its own focus rule', () => {
  for (const visual of policies) for (const audio of policies) {
    assert.deepEqual(route({ visual, audio }, true), { visual: visual !== 'Blurred' && visual !== 'Off', audio: audio !== 'Blurred' && audio !== 'Off' });
    assert.deepEqual(route({ visual, audio }, false), { visual: visual !== 'Focused' && visual !== 'Off', audio: audio !== 'Focused' && audio !== 'Off' });
  }
});

test('drops unknown notices and strips extra event details', () => {
  const event = { cue: 'Permission', threadId: 'worker', title: 'Validate' };
  assert.deepEqual(notice.parse({ ...event, command: 'print' }), event);
  assert.equal(notice.safeParse({ ...event, cue: 'Other' }).success, false);
});

test('five short distinct earcons share a bounded clock and refuse stacked bursts', () => {
  const sounds = new Set<string>();
  for (const cue of ['Done', 'SubagentDone', 'Question', 'Permission', 'Error'] satisfies Cue[]) {
    const tones = schedule(cue, 4, 0);
    assert.ok(tones.length > 0);
    assert.equal(tones[0].start, 4);
    for (const tone of tones) {
      assert.ok(tone.hz > 0 && tone.end > tone.start && tone.end < 4.65);
    }
    sounds.add(JSON.stringify(tones));
  }
  assert.equal(sounds.size, 5);
  assert.deepEqual(schedule('SubagentDone', 1, 1.5), []);
  assert.ok(schedule('Permission', 1, 1.5).length);
});

test('the server publishes distinct cues without exposing output or unrelated hidden activity', async () => {
  const { bb, harness } = createFakePluginHost();
  plugin(bb);
  await harness.setSettings({ visual: 'Focused', audio: 'Blurred' });
  const thread = makeThreadResponse({ title: 'Release', id: 'release' });
  const hidden = { ...thread, visibility: 'hidden' as const, originPluginId: 'other', lifecycleOwnerThreadId: 'owner' };
  await harness.emitThreadEvent('thread.idle', { thread, lastAssistantText: 'Output' });
  await harness.emitThreadEvent('thread.idle', { thread: hidden, lastAssistantText: null });
  await harness.emitThreadEvent('thread.failed', { thread, error: 'Error output' });
  assert.deepEqual(harness.realtimeSignals.map(signal => signal.payload), [
    { cue: 'Done', threadId: 'release', title: 'Release' },
    { cue: 'Error', threadId: 'release', title: 'Release' },
  ]);
});

test('visual delivery skips the focused thread and makes worker completions opt-in', () => {
  const settings = { visual: 'Always', audio: 'Always' } as const;
  const event = { cue: 'Done', threadId: 'review', title: 'Review' } as const;
  assert.equal(route(settings, true, event, 'review').visual, false);
  assert.equal(route(settings, false, event, 'review').visual, true);
  assert.equal(route(settings, true, event, 'other').visual, true);
  const worker = { ...event, cue: 'SubagentDone' } as const;
  assert.deepEqual(route(settings, true, worker, 'other'), { visual: false, audio: true });
  assert.equal(route({ ...settings, workerCompletions: true }, true, worker, 'other').visual, true);
});

test('both channels can be switched off independently of hidden-worker escalation', async () => {
  const { bb, harness } = createFakePluginHost();
  plugin(bb);
  await harness.setSettings({ visual: 'Off', audio: 'Off' });
  assert.deepEqual(route({ visual: 'Off', audio: 'Off' }, true), { visual: false, audio: false });
});

test('notices name the event and say how many more are waiting', async () => {
  const { noticeText } = await import('./notices.ts');
  const item = { cue: 'Permission', threadId: 'worker', title: 'Validate' } as const;
  assert.equal(Object.values(noticeText(item, 0)).join(''), 'Approval needed · Validate');
  assert.equal(Object.values(noticeText(item, 2)).join(''), 'Approval needed · Validate · 2 more');
});

test('leaving early preserves the notice, leaving after expiry reveals the next urgent notice', async t => {
  const { noticeQueue } = await import('./notices.ts');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let held = false;
  const rendered: string[] = [];
  const queue = noticeQueue((item, count) => rendered.push(item ? item.cue + count : 'none'), () => held);
  const event = { threadId: 'worker', title: 'Validate', open: t.mock.fn() };
  queue.add({ ...event, cue: 'Permission' });
  t.mock.timers.tick(6400);
  queue.release();
  assert.deepEqual(rendered, ['Permission0']);
  held = true;
  queue.add({ ...event, cue: 'Error' });
  queue.add({ ...event, cue: 'Done' });
  t.mock.timers.tick(100);
  assert.equal(rendered.at(-1), 'Permission1');
  held = false;
  queue.release();
  assert.equal(rendered.at(-1), 'Error0');
  queue.open();
  assert.equal(event.open.mock.callCount(), 1);
  assert.equal(rendered.at(-1), 'none');
  queue.dispose();
});
