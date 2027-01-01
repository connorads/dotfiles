import { useCallback, useEffect, useRef } from 'react';
import type { PluginBrowserBbSdk } from '@get-bb/plugin-sdk/app';
import type { MeasuredRequest, ObservationState, Target } from '../observation';
import { createRefresher, type Refresher } from './refresh';
import { settleWithin } from './settle';
import { bbObservations } from './steps';

type ReadingType = 'thread/identity' | 'thread/context/cleared' | 'thread/compacted' | 'thread/contextWindowUsage/updated' | 'thread/tokenUsage/updated';
export interface Observed {
  target: Target;
  state: ObservationState;
  /** False when a read failed. A live update keeps what it shows instead: a missing identity here is no context reset. */
  complete: boolean;
}

/** One consistent reading of a thread's recorded context, its provider session and whether it was reset since. */
export async function readObservation(sdk: Pick<PluginBrowserBbSdk, 'threads'>, { threadId, hostId, providerId }: { threadId: string; hostId: string; providerId: string }, signal?: AbortSignal): Promise<Observed> {
  const latest = async (types: [ReadingType, ...ReadingType[]]) =>
    (await settleWithin(sdk.threads.events.list({ threadId, types, order: 'desc', limit: '1', signal }))).at(0);
  const reads = await Promise.allSettled([
    settleWithin(sdk.threads.context({ threadId, signal })),
    latest(['thread/identity', 'thread/context/cleared']),
    latest(['thread/contextWindowUsage/updated', 'thread/compacted', 'thread/context/cleared']),
    latest(['thread/tokenUsage/updated']),
  ]);
  const complete = reads.every(read => read.status === 'fulfilled');
  const [context, identity, reading, usage] = reads;
  // Built afresh each time, so a session that was cleared cannot live on in a target passed back in.
  const target: Target = { threadId, hostId };
  if (identity.status === 'fulfilled' && identity.value?.type === 'thread/identity') target.providerSessionId = identity.value.data.providerThreadId;
  if (context.status === 'rejected') return { target, complete, state: { kind: 'unavailable', reason: 'Recorded context read failed.' } };
  // BB keeps the reading from before a reset, so the newer of the two events says whether it still holds.
  const last = reading.status === 'fulfilled' ? reading.value?.type : undefined;
  const boundary = last === 'thread/compacted' ? 'compacted' : last === 'thread/context/cleared' ? 'cleared' : undefined;
  let request: MeasuredRequest | null = null;
  if (usage.status === 'fulfilled' && usage.value?.type === 'thread/tokenUsage/updated') {
    const { data } = usage.value;
    // Codex and Pi derive the window reading from this total, so another total belongs to another request.
    const matches = data.tokenUsage.last.totalTokens === context.value.usage?.usedTokens && data.providerThreadId === target.providerSessionId;
    const [observation] = matches ? bbObservations(providerId, [usage.value]) : [];
    if (observation?.kind === 'request') request = { prompt: observation.prompt, at: observation.at };
  }
  return { target, complete, state: { kind: 'recorded', observation: { target, receivedAt: new Date().toISOString(), context: context.value, request, ...boundary ? { boundary } : {} } } };
}

/**
 * Calls `refresh` when the thread changes: at most once per interval, and never twice at once. The returned function
 * asks for a run now. It joins the same queue, so an answer that was asked for earlier can never land last.
 */
export function useThreadChanges(sdk: PluginBrowserBbSdk, threadId: string | null, refresh: () => Promise<void>, intervalMs?: number): () => void {
  const latest = useRef(refresh);
  const refresher = useRef<Refresher | null>(null);
  useEffect(() => { latest.current = refresh; });
  useEffect(() => {
    if (!threadId) return;
    const own = createRefresher(() => latest.current(), intervalMs);
    refresher.current = own;
    const unsubscribe = sdk.subscribe({ event: 'thread:changed', threadId, callback: () => own.request() });
    return () => { unsubscribe(); own.dispose(); refresher.current = null; };
  }, [sdk, threadId, intervalMs]);
  return useCallback(() => refresher.current?.flush(), []);
}
