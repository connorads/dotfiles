import type { PluginComposerApi } from '@get-bb/plugin-sdk/app';
import { ownedDraft } from './attachment-project.ts';
import { createRecallTracker, findRefusal, RECALL_WINDOW_MS, type Refusal } from './limit-recall.ts';
import { notify } from './notice.tsx';
import { isEmptyDraft, isRecord } from './prompt-input.ts';
import { EVENT_PAGE, type Sdk } from './thread-events.ts';

// BB's Provider Retry plugin publishes what it decided for each failed request, after queueing any
// retry. Its docs ask others to wait up to a minute for that before sending the work again.
const RETRY_DECISION = { pluginId: 'provider-retry', method: 'decision.get' };
const DECISION_WAIT_MS = 60_000;
const DECISION_POLL_MS = 1_000;
// BB only calls `parse`. Its type asks for a zod schema, which this plugin does not depend on.
const unchecked = { parse: (value: unknown) => value } as never;

const recalled = createRecallTracker();

const pause = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

async function latestRefusal(sdk: Sdk, threadId: string, now: number) {
  const rows = await sdk.threads.events.list({
    threadId, order: 'desc', limit: String(EVENT_PAGE),
    types: ['client/turn/requested', 'client/turn/rejected', 'turn/input/accepted', 'provider/error', 'turn/completed', 'item/started'],
  });
  return findRefusal(rows, { now, maxAgeMs: RECALL_WINDOW_MS });
}

async function retryPlanned(sdk: Sdk, threadId: string, { requestId, failedAt }: Refusal, signal: AbortSignal) {
  // Absent when the plugin is off, and then nothing retries.
  if ((await sdk.plugins.experimental_discoverRpc({ ...RETRY_DECISION, signal })).length === 0) return false;
  while (!signal.aborted) {
    // A failed read is not a decision, so it waits like a missing one.
    const latest: unknown = await sdk.plugins.callRpc({ ...RETRY_DECISION, input: { threadId }, outputSchema: unchecked, signal }).catch(() => null);
    if (isRecord(latest) && latest.requestId === requestId) return isRecord(latest.decision) && latest.decision.kind === 'retry';
    if (Date.now() - failedAt >= DECISION_WAIT_MS) return false;
    await pause(DECISION_POLL_MS, signal);
  }
  return false;
}

async function retryQueued(sdk: Sdk, threadId: string, requestId: string) {
  const queued = await sdk.threads.queuedMessages.list({ threadId });
  return queued.some(({ payload }: { payload?: unknown }) =>
    isRecord(payload) && payload.kind === 'retry' && payload.retryOfTurnRequestId === requestId);
}

// Puts a prompt that a usage limit refused back into its thread's composer, unless BB will retry it.
export async function recallRefused(sdk: Sdk, composer: PluginComposerApi, threadId: string, signal: AbortSignal) {
  const now = Date.now();
  const refusal = await latestRefusal(sdk, threadId, now);
  if (!refusal || await retryPlanned(sdk, threadId, refusal, signal)) return;
  const [latest, queued, draft] = await Promise.all([
    // The wait can outlast a newer request or a retry queued by hand.
    latestRefusal(sdk, threadId, now), retryQueued(sdk, threadId, refusal.requestId), ownedDraft(sdk, composer, refusal.draft),
  ]);
  // Claimed even when the composer is busy, so clearing that draft later does not bring this one up.
  if (signal.aborted || queued || latest?.id !== refusal.id || !recalled.claim(refusal.id)) return;
  let landed = false;
  try {
    composer.replace(current => {
      landed = isEmptyDraft(current);
      return landed ? draft : current;
    });
  } catch (cause) {
    recalled.release(refusal.id);
    throw cause;
  }
  if (landed) notify('Usage limit reached. Your prompt is back in the composer.');
}
