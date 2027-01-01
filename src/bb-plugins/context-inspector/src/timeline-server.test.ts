import { afterEach, expect, test } from 'vitest';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import plugin from '../server';
import { startOfTranscript, type Checkpoint } from './transcript-checkpoint';

const sessionId = '00000000-0000-4000-8000-000000000001';
const hosts: ReturnType<typeof createFakePluginHost>[] = [];
afterEach(async () => { for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose(); });
const thread = (providerId: string) => makeThreadResponse({ id: 'thread-synthetic', environmentId: 'env-synthetic', providerId });

interface Input { offset: number; checkpoint: Checkpoint }
function setup(providerId: string, transcript: (input: Input) => { offset: number; checkpoint?: Checkpoint; more: boolean; observations: unknown[] } = () => ({ offset: 0, more: false, observations: [] })) {
  const events: { type: string; seq: number; createdAt: number; data: unknown }[] = [];
  const calls: { method: string; input: Input }[] = [];
  let session = sessionId;
  const fixture = createFakePluginHost({ pluginId: 'context-inspector', sdk: {
    threads: { get: () => thread(providerId), events: { list: ({ types, afterSeq, limit }) => {
      if (types?.[0] === 'thread/identity') return [{ type: 'thread/identity', seq: 1, data: { providerThreadId: session } }];
      if (types?.[0] === 'provider.env-resolved') return [];
      if (Number(limit) > 100) throw new Error('BB rejects pages over 100.');
      return events.filter(event => event.seq > Number(afterSeq ?? 0)).slice(0, Number(limit));
    } }, context: () => ({ usage: null }) },
    environments: { get: () => ({ id: 'env-synthetic', hostId: 'host-synthetic' }) },
  }, experimental_callHostRpc: async ({ method, input }) => {
    if (method === 'transcript') { const request = input as Input; calls.push({ method, input: request }); return { checkpoint: request.checkpoint, ...transcript(request) }; }
    return { path: '/synthetic/export', files: [], hasRequest: false };
  } });
  hosts.push(fixture); plugin(fixture.bb);
  const read = () => fixture.harness.behavior.callRpc('timeline', { threadId: 'thread-synthetic' });
  const window = (seq: number, usedTokens: number) => events.push({ type: 'thread/contextWindowUsage/updated', seq, createdAt: seq, data: { contextWindowUsage: { usedTokens } } });
  return { ...fixture, events, calls, read, window, resume: (id: string) => { session = id; } };
}
const request = (prompt: number) => ({ kind: 'request', at: 1, prompt, cacheRead: 0, model: 'claude-demo' });

test('keeps steps whose events BB has since dropped', async () => {
  const f = setup('acp-demo');
  f.window(1, 100);
  await f.harness.behavior.emitThreadEvent('experimental_thread.events', { thread: thread('acp-demo'), sequence: 1 });
  f.events.length = 0;
  f.window(2, 180);
  expect(await f.read()).toMatchObject({ source: 'events', error: null, steps: [{ prompt: 100 }, { prompt: 180, added: 80, cacheRead: null }] });
});
test('two readers at once count each event once', async () => {
  const f = setup('acp-demo');
  f.window(1, 100); f.window(2, 150);
  const [first, second] = await Promise.all([f.read(), f.read()]);
  expect(first).toEqual(second);
  expect(first).toMatchObject({ steps: [{ index: 1 }, { index: 2 }] });
});
test('reads a Claude transcript page by page and resumes at its offset', async () => {
  const f = setup('claude-code', ({ offset }) => offset === 0 ? { offset: 10, more: true, observations: [request(100)] }
    : offset === 10 ? { offset: 20, more: false, observations: [request(160)] } : { offset, more: false, observations: [] });
  expect(await f.read()).toMatchObject({ source: 'transcript', steps: [{ prompt: 100 }, { prompt: 160, added: 60 }] });
  await f.read();
  expect(f.calls.map(call => call.input.offset)).toEqual([0, 10, 20]);
});
test('hands each transcript read what the one before it left open, and starts a new session clean', async () => {
  const checkpoint: Checkpoint = { messageId: 'message-demo', calls: [['call-demo', 'files']] };
  const f = setup('claude-code', ({ offset }) => ({ offset: offset + 10, checkpoint, more: false, observations: [] }));
  await f.read();
  await f.read();
  f.resume('00000000-0000-4000-8000-000000000002');
  await f.read();
  expect(f.calls.map(call => call.input.checkpoint)).toEqual([startOfTranscript, checkpoint, startOfTranscript]);
});
test('a new Claude session starts a new transcript after a break', async () => {
  const f = setup('claude-code', ({ offset }) => ({ offset: 10, more: false, observations: offset === 0 ? [request(100)] : [] }));
  await f.read();
  f.resume('00000000-0000-4000-8000-000000000002');
  expect(await f.read()).toMatchObject({ steps: [{ boundary: null }, { boundary: 'clear' }] });
});
test('a failed transcript read keeps the steps already known and says so', async () => {
  let fail = false;
  const f = setup('claude-code', () => { if (fail) throw new Error('/synthetic/private/path'); return { offset: 10, more: false, observations: [request(100)] }; });
  await f.read();
  fail = true;
  const result = await f.read();
  expect(result).toMatchObject({ steps: [{ prompt: 100 }], error: 'The Claude Code transcript could not be read.' });
  expect(JSON.stringify(result)).not.toContain('/synthetic/private');
});
test('deleting a thread deletes its history', async () => {
  const f = setup('acp-demo');
  f.window(1, 100);
  await f.read();
  await f.harness.behavior.emitThreadEvent('thread.deleted', { thread: thread('acp-demo') });
  expect(await f.bb.storage.kv.get('steps:thread-synthetic')).toBeFalsy();
});
