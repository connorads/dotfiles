import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cueFor, notice, policies, route, schedule, soundLock, type Cue } from './attention.ts';
import { noticeQueue, noticeText } from './notices.ts';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import plugin from '../server.ts';

test('BB handles all visible finishes, including children and owned threads', () => {
  const root = { visibility: 'visible', parentThreadId: null, lifecycleOwnerThreadId: null };
  for (const thread of [root, { ...root, parentThreadId: 'parent' }, { ...root, lifecycleOwnerThreadId: 'owner' }]) {
    assert.equal(cueFor({ kind: 'idle', thread }), null);
  }
  assert.equal(cueFor({ kind: 'idle', thread: { ...root, visibility: 'hidden', lifecycleOwnerThreadId: 'owner' } }), 'SubagentDone');
  assert.equal(cueFor({ kind: 'failed' }), 'Error');
});

test('each channel follows its own focus rule', () => {
  for (const visual of policies) for (const audio of policies) {
    assert.deepEqual(route({ visual, audio }, true), { visual: visual !== 'Blurred' && visual !== 'Off', audio: audio !== 'Blurred' && audio !== 'Off' });
    assert.deepEqual(route({ visual, audio }, false), { visual: visual !== 'Focused' && visual !== 'Off', audio: audio !== 'Focused' && audio !== 'Off' });
  }
});

test('drops unknown notices and strips extra event details', () => {
  const event = { cue: 'Permission', interactionId: 'first', threadId: 'worker', title: 'Validate' };
  assert.deepEqual(notice.parse({ ...event, command: 'print' }), event);
  assert.equal(notice.safeParse({ ...event, cue: 'Other' }).success, false);
});

test('five short distinct earcons share a bounded clock and refuse stacked bursts', () => {
  const sounds = new Set<string>();
  for (const cue of ['SubagentDone', 'Question', 'Request', 'Permission', 'Error'] satisfies Cue[]) {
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
  const hidden = { ...thread, id: 'hidden', visibility: 'hidden' as const, originPluginId: 'other', lifecycleOwnerThreadId: 'owner' };
  await harness.emitThreadEvent('thread.idle', { thread, lastAssistantText: 'Output' });
  await harness.emitThreadEvent('thread.idle', { thread: hidden, lastAssistantText: null });
  await harness.emitThreadEvent('thread.idle', { thread: { ...hidden, originPluginId: 'workflows' }, lastAssistantText: null });
  await harness.emitThreadEvent('thread.failed', { thread, error: 'Error output' });
  assert.deepEqual(harness.realtimeSignals.map(signal => signal.payload), [
    { cue: 'SubagentDone', threadId: 'hidden', title: 'Release' },
    { cue: 'Error', threadId: 'release', title: 'Release' },
  ]);
});

test('visual delivery skips the focused thread and makes worker completions opt-in', () => {
  const settings = { visual: 'Always', audio: 'Always' } as const;
  const event = { cue: 'Error', threadId: 'review', title: 'Review' } as const;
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

test('notices name the event and say how many more are waiting', () => {
  const item = { cue: 'Permission', interactionId: 'first', threadId: 'worker', title: 'Validate' } as const;
  assert.equal(Object.values(noticeText(item, 0)).join(''), 'Approval needed · Validate');
  assert.equal(Object.values(noticeText(item, 2)).join(''), 'Approval needed · Validate · 2 more');
});

test('leaving early preserves the notice, leaving after expiry reveals the next urgent notice', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let held = false;
  const rendered: string[] = [];
  const queue = noticeQueue((item, count) => rendered.push(item ? item.cue + count : 'none'), () => held);
  const event = { threadId: 'worker', title: 'Validate', open: t.mock.fn() };
  queue.add({ ...event, cue: 'Permission', interactionId: 'first' });
  t.mock.timers.tick(6400);
  queue.release();
  assert.deepEqual(rendered, ['Permission0']);
  held = true;
  queue.add({ ...event, cue: 'Error' });
  queue.add({ ...event, cue: 'SubagentDone' });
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

test('sound locks group duplicate deliveries but keep simultaneous prompts distinct', () => {
  const first = { cue: 'Question', threadId: 'worker', interactionId: 'first', title: 'Review' } as const;
  assert.equal(soundLock(first), soundLock({ ...first, title: 'Changed' }));
  assert.notEqual(soundLock(first), soundLock({ ...first, interactionId: 'second' }));
  assert.equal(notice.safeParse({ cue: 'Question', threadId: 'worker', title: 'Review' }).success, false);
});

test('settling a queued notice updates the count without restarting the current timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const rendered: string[] = [];
  const queue = noticeQueue((item, count) => rendered.push(item ? item.cue + count : 'none'), () => false);
  const event = { threadId: 'worker', title: 'Review', open: t.mock.fn() };
  queue.add({ ...event, cue: 'Permission', interactionId: 'first' });
  queue.add({ ...event, cue: 'Request', interactionId: 'second' });
  t.mock.timers.tick(6400);
  await queue.refresh(async () => [{ id: 'first', status: 'pending' }, { id: 'second', status: 'resolved' }], 'worker');
  assert.equal(rendered.at(-1), 'Permission0');
  t.mock.timers.tick(100);
  assert.equal(rendered.at(-1), 'none');
  queue.dispose();
});

test('settlement removes held and queued prompts together and preserves other threads and failures', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const rendered: string[] = [];
  const queue = noticeQueue((item, count) => rendered.push(item ? item.cue + count : 'none'), () => true);
  const event = { threadId: 'worker', title: 'Review', open: t.mock.fn() };
  queue.add({ ...event, cue: 'Question', interactionId: 'first' });
  queue.add({ ...event, cue: 'Permission', interactionId: 'second' });
  queue.add({ ...event, cue: 'Error' });
  queue.add({ ...event, cue: 'Request', threadId: 'other', interactionId: 'third' });
  await queue.refresh(async () => [], 'worker');
  assert.deepEqual(rendered, ['Question0', 'Question1', 'Question2', 'Question3', 'Error1']);
  queue.dismiss();
  assert.equal(rendered.at(-1), 'Request0');
  await queue.refresh(async () => [{ id: 'third', status: 'interrupted' }]);
  assert.equal(rendered.at(-1), 'none');
  assert.equal(event.open.mock.callCount(), 0);
  queue.dispose();
});

test('an earlier pending read cannot withdraw a new prompt or revive a settled one', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const rendered: string[] = [];
  const queue = noticeQueue((item, count) => rendered.push(item ? item.title + count : 'none'), () => false);
  const event = { threadId: 'worker', cue: 'Question', interactionId: 'first', title: 'A', open: t.mock.fn() } as const;
  queue.add(event);
  const earlier = queue.refresh(async () => [], 'worker');
  queue.add({ ...event, interactionId: 'second', title: 'B' });
  await earlier;
  assert.equal(rendered.at(-1), 'B0');
  await queue.refresh(async () => { throw new Error('offline'); }, 'worker');
  assert.equal(rendered.at(-1), 'B0');
  const stale = queue.refresh(async () => [{ id: 'second', status: 'pending' }], 'worker');
  queue.dismiss();
  await stale;
  assert.equal(rendered.at(-1), 'none');
  queue.dispose();
});
