import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import type { Timeline } from '../contracts';
import type { TranscriptPage, TranscriptRequest } from './claude-transcript';
import { createInOrder } from './in-order';
import { bbObservations, foldSteps, initialSteps, stepStateSchema, usageEventTypes } from './steps';
import { checkpointSchema, startOfTranscript } from './transcript-checkpoint';

const savedSchema = z.object({
  /** The last BB event folded. */
  sequence: z.number(),
  /** Claude Code only: the transcript, how much of it was folded and what the next read needs to go on from there. */
  sessionId: z.string().nullable(), offset: z.number(), checkpoint: checkpointSchema.default(startOfTranscript),
  state: stepStateSchema,
});
type Saved = z.infer<typeof savedSchema>;
const empty = (): Saved => ({ sequence: 0, sessionId: null, offset: 0, checkpoint: startOfTranscript, state: initialSteps() });
const pageSize = 100;
type ReadTranscript = (request: TranscriptRequest, hostId: string) => Promise<TranscriptPage>;

/** Per-request history. BB keeps only the latest usage event of a thread, so this collects them as they arrive. */
export function createTimeline(bb: BbPluginApi, readTranscript: ReadTranscript) {
  const key = (threadId: string) => `steps:${threadId}`;
  /** One fold per thread at a time, so two readers cannot count an event twice. */
  const inOrder = createInOrder();
  const load = async (threadId: string) => savedSchema.safeParse(await bb.storage.kv.get(key(threadId))).data ?? empty();

  async function fromEvents(threadId: string, providerId: string, saved: Saved): Promise<Saved> {
    let { sequence, state } = saved;
    for (;;) {
      const events = await bb.sdk.threads.events.list({ threadId, types: [...usageEventTypes], order: 'asc', limit: String(pageSize), ...sequence ? { afterSeq: String(sequence) } : {} });
      for (const event of events) {
        sequence = Math.max(sequence, event.seq);
        if (event.type === 'thread/tokenUsage/updated' || event.type === 'thread/contextWindowUsage/updated' || event.type === 'thread/compacted' || event.type === 'thread/context/cleared') state = foldSteps(state, bbObservations(providerId, [event]));
      }
      if (events.length < pageSize) return { ...saved, sequence, state };
    }
  }

  async function fromTranscript(threadId: string, environmentId: string | null, saved: Saved, save: (next: Saved) => Promise<void>): Promise<Saved> {
    const [[identity], [resolved]] = await Promise.all([
      bb.sdk.threads.events.list({ threadId, types: ['thread/identity'], order: 'desc', limit: '1' }),
      bb.sdk.threads.events.list({ threadId, types: ['provider.env-resolved'], order: 'desc', limit: '1' }),
    ]);
    if (identity?.type !== 'thread/identity' || !environmentId) return saved;
    const directory = resolved?.type === 'provider.env-resolved' ? resolved.data.entries.find(entry => entry.name === 'CLAUDE_CONFIG_DIR') : undefined;
    if (directory && typeof directory.value !== 'string') throw new Error('The Claude account directory is hidden, so its transcript cannot be found.');
    const configDir = directory && typeof directory.value === 'string' && directory.value ? directory.value : null;
    const sessionId = identity.data.providerThreadId;
    let next = sessionId === saved.sessionId ? saved
      : { ...saved, sessionId, offset: 0, checkpoint: startOfTranscript, state: saved.sessionId ? foldSteps(saved.state, [{ kind: 'boundary', reason: 'clear' }]) : saved.state };
    const { hostId } = await bb.sdk.environments.get({ environmentId });
    for (;;) {
      const page = await readTranscript({ configDir, sessionId, offset: next.offset, checkpoint: next.checkpoint }, hostId);
      next = { ...next, offset: page.offset, checkpoint: page.checkpoint, state: foldSteps(next.state, page.observations) };
      if (!page.more) return next;
      await save(next);
    }
  }

  async function sync(threadId: string, providerId: string, environmentId: string | null): Promise<Saved> {
    const saved = await load(threadId);
    const save = (next: Saved) => bb.storage.kv.set(key(threadId), next);
    const next = providerId === 'claude-code' ? await fromTranscript(threadId, environmentId, saved, save) : await fromEvents(threadId, providerId, saved);
    if (next.sequence !== saved.sequence || next.offset !== saved.offset || next.sessionId !== saved.sessionId) await save(next);
    return next;
  }

  bb.events.on('experimental_thread.events', async ({ thread }) => {
    // A Claude transcript keeps every request, so it is read only when someone looks.
    if (thread.providerId === 'claude-code') return;
    try { await inOrder(thread.id, () => sync(thread.id, thread.providerId, thread.environmentId)); }
    catch (error) { bb.log.warn(`Context history sync failed for ${thread.id}: ${error instanceof Error ? error.message : 'unknown error'}`); }
  });
  bb.events.on('thread.deleted', async ({ thread }) => { await inOrder(thread.id, () => bb.storage.kv.delete(key(thread.id))); });

  return {
    async read(threadId: string): Promise<Timeline> {
      const { providerId, environmentId } = await bb.sdk.threads.get({ threadId });
      const source = providerId === 'claude-code' ? 'transcript' : 'events';
      return inOrder(threadId, async () => {
        try { return { steps: (await sync(threadId, providerId, environmentId)).state.steps, source, error: null }; }
        catch { return { steps: (await load(threadId)).state.steps, source, error: source === 'transcript' ? 'The Claude Code transcript could not be read.' : 'BB usage events could not be read.' }; }
      });
    },
  };
}
