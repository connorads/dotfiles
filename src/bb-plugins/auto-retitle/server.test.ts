import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import plugin from './server.ts';

type EventHandlers = Record<string, (payload: unknown) => Promise<void> | void>;

function createHarness() {
  const kv = new Map<string, unknown>();
  const handlers: EventHandlers = {};
  const regenerated: string[] = [];
  const warnings: string[] = [];
  let latestEvent: unknown = null;
  let regenError: Error | null = null;

  const bb = {
    storage: {
      kv: {
        get: async (key: string) => kv.get(key),
        set: async (key: string, value: unknown) => {
          kv.set(key, value);
        },
        delete: async (key: string) => {
          kv.delete(key);
        },
      },
    },
    events: {
      on: (event: string, handler: (payload: unknown) => Promise<void> | void) => {
        handlers[event] = handler;
      },
    },
    sdk: {
      threads: {
        events: {
          list: async () => (latestEvent ? [latestEvent] : []),
        },
        experimental_regenerateTitle: async ({ threadId }: { threadId: string }) => {
          if (regenError) throw regenError;
          regenerated.push(threadId);
          return { id: threadId };
        },
      },
    },
    log: {
      warn: (msg: string) => warnings.push(msg),
    },
  } as unknown as BbPluginApi;

  plugin(bb);

  return {
    kv,
    regenerated,
    warnings,
    setLatestEvent: (event: unknown) => {
      latestEvent = event;
    },
    setRegenError: (err: Error | null) => {
      regenError = err;
    },
    emit: (event: string, payload: unknown) => handlers[event]?.(payload),
  };
}

function makeThread(overrides: Record<string, unknown> = {}) {
  return {
    id: 'thr_abc',
    title: null,
    visibility: 'visible',
    originKind: null,
    originPluginId: null,
    ...overrides,
  };
}

function makeTurnEvent(seq: number, text = 'prompt') {
  return {
    seq,
    type: 'client/turn/requested',
    data: {
      initiator: 'user',
      senderThreadId: null,
      input: [{ type: 'text', text }],
    },
  };
}

test('regenerates once on turn 3 and cleans up kv on thread.deleted', async () => {
  const h = createHarness();

  await h.emit('thread.created', { thread: makeThread() });
  assert.ok(h.kv.has('thread:thr_abc'));

  h.setLatestEvent(makeTurnEvent(1, 'first'));
  await h.emit('thread.idle', { thread: makeThread({ title: 'Initial title' }) });
  assert.deepEqual(h.regenerated, []);

  h.setLatestEvent(makeTurnEvent(4, 'second'));
  await h.emit('thread.idle', { thread: makeThread({ title: 'Initial title' }) });
  assert.deepEqual(h.regenerated, []);

  h.setLatestEvent(makeTurnEvent(7, 'third'));
  await h.emit('thread.idle', { thread: makeThread({ title: 'Initial title' }) });
  assert.deepEqual(h.regenerated, ['thr_abc']);

  // Turn 4 does nothing.
  h.setLatestEvent(makeTurnEvent(10, 'fourth'));
  await h.emit('thread.idle', { thread: makeThread({ title: 'Updated title' }) });
  assert.deepEqual(h.regenerated, ['thr_abc']);

  await h.emit('thread.deleted', { thread: makeThread() });
  assert.equal(h.kv.has('thread:thr_abc'), false);
});

test('regenerates a fork after its first user turn', async () => {
  const h = createHarness();
  const fork = makeThread({ id: 'thr_fork', title: '(1) Original', originKind: 'fork', originPluginId: 'fork' });

  await h.emit('thread.created', { thread: fork });
  h.setLatestEvent(makeTurnEvent(2, 'Try Redis rotation'));
  await h.emit('thread.idle', { thread: fork });
  assert.deepEqual(h.regenerated, ['thr_fork']);

  // Second turn does not regenerate again.
  h.setLatestEvent(makeTurnEvent(5, 'Follow up'));
  await h.emit('thread.idle', { thread: { ...fork, title: 'Redis rotation' } });
  assert.deepEqual(h.regenerated, ['thr_fork']);
});

test('ignores pre-existing threads with no kv record', async () => {
  const h = createHarness();
  h.setLatestEvent(makeTurnEvent(1));
  await h.emit('thread.idle', { thread: makeThread({ id: 'thr_old', title: 'Old title' }) });
  assert.deepEqual(h.regenerated, []);
  assert.equal(h.kv.has('thread:thr_old'), false);
});

test('logs a warning and stays done when title regeneration fails', async () => {
  const h = createHarness();
  h.setRegenError(new Error('title service unavailable'));

  await h.emit('thread.created', { thread: makeThread() });
  for (const seq of [1, 2, 3]) {
    h.setLatestEvent(makeTurnEvent(seq));
    await h.emit('thread.idle', { thread: makeThread({ title: 'Initial title' }) });
  }

  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings[0]!, /title service unavailable/);

  // Does not retry endlessly on turn 4.
  h.setRegenError(null);
  h.setLatestEvent(makeTurnEvent(4));
  await h.emit('thread.idle', { thread: makeThread({ title: 'Initial title' }) });
  assert.deepEqual(h.regenerated, []);
});
