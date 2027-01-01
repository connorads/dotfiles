import { expect, test } from 'vitest';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import plugin from './server.ts';
import { CLAIM_MS, createStash, STASH_LIMIT } from './stash.ts';
import { REFUSED_CHANNEL, STASH_CHANNEL, type StashClaim, type StashEntry } from './contracts.ts';

const draft = (text: string) => ({ text, mentions: [], attachments: [] });

async function host() {
  const fake = createFakePluginHost({ pluginId: 'composer-keys' });
  plugin(fake.bb);
  const call = (method: string, input: unknown) => fake.harness.behavior.callRpc(method, input);
  return {
    ...fake,
    push: async (text: string) => await call('stash_push', { draft: draft(text) }) as { entry: StashEntry },
    claim: async (id: string) => (await call('stash_claim', { id }) as { claimed: StashClaim | null }).claimed,
    settle: (id: string, claim: string, used: boolean) => call('stash_settle', { id, claim, used }),
    remove: (id: string) => call('stash_delete', { id }),
    list: async () => (await call('stash_list', {}) as { entries: StashEntry[] }).entries,
    call,
  };
}

test('lists stashed prompts newest first, with mentions and attachments intact', async () => {
  const { push, list, call } = await host();
  await push('first');
  const full = { text: '@x', mentions: [{ from: 0, to: 2, kind: 'thread', threadId: 'thr_x', label: 'x' }], attachments: [{ type: 'localFile', path: 'uploads/a.txt', name: 'a.txt' }] };
  await call('stash_push', { draft: full });
  const entries = await list();
  expect(entries.map(entry => entry.draft.text)).toEqual(['@x', 'first']);
  expect(entries[0]!.draft).toEqual(full);
});

test('two windows taking the same prompt: one gets it, the other is told it has gone', async () => {
  const { push, claim, settle, list } = await host();
  const { entry } = await push('only once');
  const [first, second] = await Promise.all([claim(entry.id), claim(entry.id)]);
  expect([first?.entry.draft.text, second]).toEqual(['only once', null]);
  // Still stored, so a window that never got the reply loses nothing.
  expect(await list()).toHaveLength(1);
  await settle(entry.id, first!.claim, true);
  expect(await list()).toEqual([]);
});

test('prompts stashed at the same moment are all kept, in order', async () => {
  const { push, list } = await host();
  await Promise.all(['one', 'two', 'three'].map(push));
  expect((await list()).map(entry => entry.draft.text)).toEqual(['three', 'two', 'one']);
});

test('a full stash refuses a new prompt rather than losing an old one', async () => {
  const { bb } = createFakePluginHost({ pluginId: 'composer-keys' });
  let clock = 0;
  const stash = createStash({ kv: bb.storage.kv, now: () => ++clock, newId: () => `id-${clock}` });
  for (let i = 0; i < STASH_LIMIT; i++) await stash.push(draft(`prompt ${i}`));
  await expect(stash.push(draft('one too many'))).rejects.toThrow(`The stash is full (${STASH_LIMIT} prompts). Delete one first.`);
  expect(await stash.list()).toHaveLength(STASH_LIMIT);
  // A refused push does not block the next change.
  expect(await stash.remove('id-1')).toBe(true);
  await stash.push(draft('fits now'));
  expect((await stash.list())[0]!.draft.text).toBe('fits now');
});

test('a claim whose reply was lost runs out, and only the claim that holds a prompt can remove it', async () => {
  const { bb } = createFakePluginHost({ pluginId: 'composer-keys' });
  let clock = 1_000;
  let ids = 0;
  const stash = createStash({ kv: bb.storage.kv, now: () => clock, newId: () => `id-${++ids}` });
  const { id } = await stash.push(draft('kept'));
  const lost = (await stash.claim(id))!;
  clock += CLAIM_MS - 1;
  expect(await stash.claim(id)).toBeNull();
  clock += 1;
  const held = (await stash.claim(id))!;
  await stash.settle(id, lost.claim, true);
  expect(await stash.list()).toHaveLength(1);
  // Handing it back frees it at once.
  await stash.settle(id, held.claim, false);
  expect((await stash.claim(id))?.entry.draft.text).toBe('kept');
});

test('a claimed prompt keeps its place in a full stash', async () => {
  const { bb } = createFakePluginHost({ pluginId: 'composer-keys' });
  let clock = 0;
  const stash = createStash({ kv: bb.storage.kv, now: () => ++clock, newId: () => `id-${clock}` });
  for (let i = 0; i < STASH_LIMIT; i++) await stash.push(draft(`prompt ${i}`));
  const { id } = (await stash.list())[0]!;
  const { claim } = (await stash.claim(id))!;
  await expect(stash.push(draft('too many'))).rejects.toThrow('The stash is full');
  await stash.settle(id, claim, false);
  expect((await stash.list())[0]!.id).toBe(id);
});

test('an unreadable stored entry is skipped', async () => {
  const { bb, push, list } = await host();
  await push('good');
  await bb.storage.kv.set('stash:zzz', { unexpected: true });
  await bb.storage.kv.set('stash:000000000000001:broken', { unexpected: true });
  expect((await list()).map(entry => entry.draft.text)).toEqual(['good']);
});

test('an empty prompt is not stashed', async () => {
  const { push, list } = await host();
  await expect(push('  ')).rejects.toThrow();
  expect(await list()).toEqual([]);
});

test('other windows hear about each change', async () => {
  const { push, remove, harness } = await host();
  const { entry } = await push('shared');
  await remove(entry.id);
  await remove(entry.id);
  expect(harness.inspection.realtimeSignals.filter(signal => signal.channel === STASH_CHANNEL)).toHaveLength(2);
});

test('only a turn refused by a limit is announced', async () => {
  const { harness } = await host();
  const failed = (category: 'rate-limit' | 'overloaded') => ({
    threadId: 'thr_sample', requestId: 'req_sample', turnId: null, originPluginId: null, inputAccepted: true, rateLimits: null, attemptNumber: 1,
    errorInfo: { category, httpStatusCode: null, providerCode: null },
  });
  await harness.behavior.emitThreadEvent('turn.failed', failed('overloaded'));
  await harness.behavior.emitThreadEvent('turn.failed', failed('rate-limit'));
  expect(harness.inspection.realtimeSignals.filter(signal => signal.channel === REFUSED_CHANNEL).map(signal => signal.payload))
    .toEqual([{ threadId: 'thr_sample', requestId: 'req_sample' }]);
});
