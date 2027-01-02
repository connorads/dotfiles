import type { BbPluginApi } from '@get-bb/plugin-sdk';
import {
  decideOnIdle,
  isNumberedForkTitle,
  isVisibleFork,
  parseState,
  type PendingFork,
  type TurnRequestEvent,
} from './src/decide.ts';

function kvKey(threadId: string): string {
  return `thread:${threadId}`;
}

export default function plugin(bb: BbPluginApi) {
  const queues = new Map<string, Promise<void>>();

  function serialise(threadId: string, fn: () => Promise<void>): Promise<void> {
    const prev = queues.get(threadId) ?? Promise.resolve();
    const next = prev.then(fn, fn).finally(() => {
      if (queues.get(threadId) === next) queues.delete(threadId);
    });
    queues.set(threadId, next);
    return next;
  }

  bb.events.on('thread.created', async ({ thread }) => {
    if (!isVisibleFork(thread) || !isNumberedForkTitle(thread.title)) return;
    const pending: PendingFork = { initialTitle: thread.title };
    await serialise(thread.id, async () => {
      await bb.storage.kv.set(kvKey(thread.id), pending);
    });
  });

  bb.events.on('thread.idle', async ({ thread }) => {
    if (!isVisibleFork(thread)) return;
    await serialise(thread.id, async () => {
      const state = parseState(await bb.storage.kv.get(kvKey(thread.id)));
      if (!state) return;

      const rows = await bb.sdk.threads.events.list({
        threadId: thread.id,
        types: ['client/turn/requested'],
        order: 'desc',
        limit: '1',
      });
      const row = rows[0];
      const latestTurn: TurnRequestEvent | null =
        row && row.type === 'client/turn/requested' ? { seq: row.seq, data: row.data } : null;

      const decision = decideOnIdle(state, thread.title, latestTurn);
      if (decision === 'wait') return;
      await bb.storage.kv.delete(kvKey(thread.id));
      if (decision === 'stop') return;

      try {
        await bb.sdk.threads.experimental_regenerateTitle({ threadId: thread.id });
      } catch (err) {
        bb.log.warn(`auto-retitle: ${thread.id}: ${String(err)}`);
      }
    });
  });

  bb.events.on('thread.deleted', async ({ thread }) => {
    await serialise(thread.id, async () => {
      await bb.storage.kv.delete(kvKey(thread.id));
    });
  });
}
