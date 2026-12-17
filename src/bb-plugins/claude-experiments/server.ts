import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { hostContract, rpcContract } from './contracts.ts';
import { applySlotExperiments, experimentStateSchema, initialState, observe } from './src/experiment.ts';
export { rpcContract } from './contracts.ts';

const savedSchema = z.object({
  nonClaude: z.boolean().optional(),
  sessionId: z.string().nullable(),
  offset: z.number().int().nonnegative(),
  lastAssistantId: z.string().nullable(),
  state: experimentStateSchema,
});
type Saved = z.infer<typeof savedSchema>;

function emptySaved(): Saved {
  return { sessionId: null, offset: 0, lastAssistantId: null, state: initialState() };
}

export default function plugin(bb: BbPluginApi) {
  const key = (id: string) => `thread:${id}`;
  const host = bb.hosts.experimental_client({ contract: hostContract });

  async function fromTranscript(threadId: string, environmentId: string | null, saved: Saved): Promise<Saved | null> {
    const [[identity], [resolved]] = await Promise.all([
      bb.sdk.threads.events.list({ threadId, types: ['thread/identity'], order: 'desc', limit: '1' }),
      bb.sdk.threads.events.list({ threadId, types: ['provider.env-resolved'], order: 'desc', limit: '1' }),
    ]);
    if (identity?.type !== 'thread/identity' || !environmentId) return null;
    const entry = resolved?.type === 'provider.env-resolved'
      ? resolved.data.entries.find(value => value.name === 'CLAUDE_CONFIG_DIR')
      : undefined;
    if (entry && typeof entry.value !== 'string') {
      throw new Error('CLAUDE_CONFIG_DIR is masked, so the transcript cannot be found.');
    }
    const configDir = typeof entry?.value === 'string' && entry.value ? entry.value : null;
    const sessionId = identity.data.providerThreadId;
    let { offset, lastAssistantId, state } = saved;
    if (sessionId !== saved.sessionId) {
      offset = 0;
      lastAssistantId = null;
      state = initialState();
    }
    const { hostId } = await bb.sdk.environments.get({ environmentId });
    const result = await host.call('transcript', { configDir, sessionId, offset }, { hostId, timeoutMs: 30_000 });
    const seenIds = new Set<string>(lastAssistantId ? [lastAssistantId] : []);
    for (const item of result.items) {
      state = observe(state, item, seenIds);
      if (item.kind === 'assistant') lastAssistantId = item.id;
    }
    state = applySlotExperiments(state, result.slots);
    return { sessionId, offset: result.offset, lastAssistantId, state };
  }

  async function sync(threadId: string): Promise<Saved | null> {
    const stored = savedSchema.safeParse(await bb.storage.kv.get(key(threadId)));
    const thread = await bb.sdk.threads.get({ threadId });
    if (thread.providerId !== 'claude-code') {
      const next: Saved = { ...emptySaved(), nonClaude: true };
      if (!stored.success || !stored.data.nonClaude) await bb.storage.kv.set(key(threadId), next);
      return next;
    }
    const saved = stored.success && !stored.data.nonClaude ? stored.data : emptySaved();
    const next = await fromTranscript(threadId, thread.environmentId, saved);
    if (!next) return null;
    if (stored.success && JSON.stringify(next) === JSON.stringify(stored.data)) return next;
    await bb.storage.kv.set(key(threadId), next);
    if (JSON.stringify(next.state) !== JSON.stringify(saved.state)) {
      bb.realtime.publish('experiment-changed', { threadId });
    }
    return next;
  }

  const queues = new Map<string, Promise<unknown>>();
  function enqueue<T>(threadId: string, task: () => Promise<T>): Promise<T> {
    const next = (queues.get(threadId) ?? Promise.resolve()).catch(() => {}).then(task);
    queues.set(threadId, next);
    void next.finally(() => { if (queues.get(threadId) === next) queues.delete(threadId); }).catch(() => {});
    return next;
  }

  function schedule(threadId: string) {
    enqueue(threadId, () => sync(threadId))
      .catch(error => bb.log.warn(`Experiment sync failed for ${threadId}: ${error instanceof Error ? error.message : error}`));
  }

  bb.events.on('experimental_thread.events', ({ thread }) => schedule(thread.id));
  bb.events.on('thread.idle', ({ thread }) => schedule(thread.id));
  bb.events.on('thread.deleted', ({ thread }) => bb.storage.kv.delete(key(thread.id)));

  bb.rpc.register(rpcContract, {
    thread: async input => {
      const stored = savedSchema.safeParse(await bb.storage.kv.get(key(input.threadId)));
      if (stored.success) {
        if (stored.data.nonClaude) return null;
        return stored.data.state.experiments.length > 0 ? stored.data.state : null;
      }
      try {
        const synced = await enqueue(input.threadId, () => sync(input.threadId));
        if (!synced || synced.nonClaude) return null;
        return synced.state.experiments.length > 0 ? synced.state : null;
      } catch (error) {
        bb.log.warn(`Lazy experiment sync failed for ${input.threadId}: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      }
    },
  });
}
