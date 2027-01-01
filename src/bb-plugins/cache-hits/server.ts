import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { hostContract, rpcContract } from './contracts.ts';
import { bbSample, cacheStateSchema, hasCacheEvidence, initialState, observe, reportsCache } from './src/cache.ts';
export { rpcContract } from './contracts.ts';

const savedSchema = z.object({
  sequence: z.number(),
  // Claude Code only: the transcript session, bytes read so far and the last request folded.
  sessionId: z.string().nullable(), turnId: z.string().optional(), offset: z.number(), lastId: z.string().nullable(),
  state: cacheStateSchema,
  // When a sync last saved this reading. Readings saved by versions without it fall back to their last request.
  updatedAt: z.number().optional(),
  // The newest sync failed, so the reading may miss later requests. Kept in storage so a plugin reload cannot hide it.
  stale: z.boolean().default(false),
});
type Saved = z.infer<typeof savedSchema>;
const pageSize = 100;
const types = ['thread/tokenUsage/updated', 'thread/compacted', 'thread/context/cleared'] as const;

export default function plugin(bb: BbPluginApi) {
  const key = (id: string) => `thread:${id}`;
  const host = bb.hosts.experimental_client({ contract: hostContract });

  // Codex and Pi: fold BB's usage events, which arrive per request. BB keeps only recent ones.
  async function fromEvents(threadId: string, providerId: string, saved: Saved): Promise<Saved> {
    let { sequence, state } = saved;
    for (;;) {
      const events = await bb.sdk.threads.events.list({ threadId, types: [...types], order: 'asc', limit: String(pageSize),
        ...(sequence ? { afterSeq: String(sequence) } : {}) });
      for (const event of events) {
        state = observe(state, event.type === 'thread/tokenUsage/updated'
          ? { kind: 'usage', turnId: event.scope.kind === 'turn' ? event.scope.turnId : undefined,
              sample: bbSample(providerId, event.data.tokenUsage.last, event.createdAt) }
          : { kind: 'reset' });
        sequence = Math.max(sequence, event.seq);
      }
      if (events.length < pageSize) return { ...saved, sequence, state };
    }
  }

  // Claude Code: BB sums usage per turn, so read per-request usage and cache lifetimes from its transcript.
  // Null when the thread names no session or environment, so there is no transcript to look for.
  async function fromTranscript(threadId: string, environmentId: string | null, saved: Saved): Promise<Saved | null> {
    const [[identity], [resolved]] = await Promise.all([
      bb.sdk.threads.events.list({ threadId, types: ['thread/identity'], order: 'desc', limit: '1' }),
      bb.sdk.threads.events.list({ threadId, types: ['provider.env-resolved'], order: 'desc', limit: '1' }),
    ]);
    if (identity?.type !== 'thread/identity' || !environmentId) return null;
    const entry = resolved?.type === 'provider.env-resolved'
      ? resolved.data.entries.find(value => value.name === 'CLAUDE_CONFIG_DIR') : undefined;
    if (entry && typeof entry.value !== 'string') throw new Error('CLAUDE_CONFIG_DIR is masked, so the transcript cannot be found.');
    const configDir = typeof entry?.value === 'string' && entry.value ? entry.value : null;
    const sessionId = identity.data.providerThreadId;
    let { offset, lastId, turnId, state } = saved;
    if (sessionId !== saved.sessionId) { offset = 0; lastId = null; turnId = undefined; state = observe(state, { kind: 'reset' }); }
    const { hostId } = await bb.sdk.environments.get({ environmentId });
    const result = await host.call('transcript', { configDir, sessionId, offset }, { hostId, timeoutMs: 30000 });
    for (const item of result.items) {
      if (item.kind === 'turn') { turnId = item.id; continue; }
      if (item.kind !== 'usage') { state = observe(state, item); continue; }
      if (item.id === lastId) continue;
      lastId = item.id;
      state = observe(state, { ...item, turnId });
    }
    return { ...saved, sessionId, turnId, offset: result.offset, lastId, state };
  }

  const load = async (threadId: string) => savedSchema.safeParse(await bb.storage.kv.get(key(threadId))).data;
  async function save(threadId: string, saved: Saved) {
    await bb.storage.kv.set(key(threadId), saved);
    bb.realtime.publish('cache-changed', { threadId });
  }

  /** Keeps the reading and its time, and says that later requests may be missing. */
  async function markStale(threadId: string) {
    const kept = await load(threadId);
    if (kept && !kept.stale) await save(threadId, { ...kept, stale: true });
  }

  async function sync(threadId: string) {
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      const stored = await load(threadId);
      const saved: Saved = stored ?? { sequence: 0, sessionId: null, offset: 0, lastId: null, state: initialState(), stale: false };
      const next = thread.providerId === 'claude-code'
        ? await fromTranscript(threadId, thread.environmentId, saved)
        : await fromEvents(threadId, thread.providerId, saved);
      if (!next) return await markStale(threadId);
      if (stored && !stored.stale && JSON.stringify(next) === JSON.stringify(saved)) return;
      await save(threadId, { ...next, stale: false, updatedAt: Date.now() });
    } catch (error) {
      // This reads storage again, because the thread may have been deleted meanwhile.
      await markStale(threadId);
      throw error;
    }
  }
  async function invalidate(threadId: string) {
    const stored = await load(threadId);
    if (!stored) return false;
    await save(threadId, { ...stored, state: observe(stored.state, { kind: 'invalidate', at: Date.now() }) });
    return true;
  }
  // One queue per thread, so a sync and an invalidation never overwrite each other's state.
  const queues = new Map<string, Promise<unknown>>();
  function enqueue<T>(threadId: string, task: () => Promise<T>): Promise<T> {
    const next = (queues.get(threadId) ?? Promise.resolve()).catch(() => {}).then(task);
    queues.set(threadId, next);
    void next.finally(() => { if (queues.get(threadId) === next) queues.delete(threadId); }).catch(() => {});
    return next;
  }
  function schedule(threadId: string) {
    enqueue(threadId, () => sync(threadId))
      .catch(error => bb.log.warn(`Cache sync failed for ${threadId}: ${error instanceof Error ? error.message : error}`));
  }
  bb.events.on('experimental_thread.events', ({ thread }) => schedule(thread.id));
  // Claude Code can flush the last request to its transcript after BB's final event notification.
  bb.events.on('thread.idle', ({ thread }) => schedule(thread.id));
  bb.events.on('thread.deleted', ({ thread }) => bb.storage.kv.delete(key(thread.id)));
  bb.rpc.register(rpcContract, {
    thread: async ({ threadId }) => {
      const saved = await load(threadId);
      if (!saved?.state.last) return null;
      const { state, stale, updatedAt = saved.state.last.at } = saved;
      // Only an all-zero cache history needs a provider lookup, including readings saved before this distinction.
      return hasCacheEvidence(state) || reportsCache((await bb.sdk.threads.get({ threadId })).providerId)
        ? { ...state, stale, updatedAt } : null;
    },
    invalidate: async input => ({ invalidated: await enqueue(input.threadId, () => invalidate(input.threadId)) }),
  });
}
