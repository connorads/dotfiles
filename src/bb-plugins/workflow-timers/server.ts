import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { activitySource } from './collect';
import {
  createWorkflowActivityTracker,
  originThreadIdFromEvent,
  type ActivityEventThread,
} from './activity-tracker';
import { ACTIVE_WORKFLOW_THREADS_CHANNEL, rpcContract } from './contracts';

const INITIAL_THREAD_SCAN_LIMIT = 40;
const DISCOVERY_TIMEOUT_MS = 15_000;

export default function plugin(bb: BbPluginApi) {
  const publishChange = () => bb.realtime.publish('activity-changed', {});
  const activity = activitySource(bb.sdk, publishChange);
  /** False until the runs of every starting thread have been checked, because some may be missing from the activity. */
  let discovered = false;
  const tracker = createWorkflowActivityTracker({
    hasActiveRuns: activity.check,
    async listInitialCandidateThreadIds() {
      const signal = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
      const [workers, recent] = await Promise.allSettled([
        bb.sdk.threads.list({
          originPluginId: 'workflows',
          includeHidden: true,
          archived: false,
          limit: INITIAL_THREAD_SCAN_LIMIT,
          signal,
        }),
        bb.sdk.threads.list({
          archived: false,
          limit: INITIAL_THREAD_SCAN_LIMIT,
          signal,
        }),
      ]);
      const threadIds: string[] = [];
      const read = [workers, recent].filter(batch => batch.status === 'fulfilled');
      for (const batch of read) {
        for (const thread of batch.value) {
          const originId = originThreadIdFromEvent(thread);
          if (originId) threadIds.push(originId);
        }
      }
      return { threadIds, complete: read.length === 2 };
    },
    reportDiscovery(complete) {
      if (complete === discovered) return;
      discovered = complete;
      publishChange();
    },
    publishActiveThreads(threadIds) {
      bb.realtime.publish(ACTIVE_WORKFLOW_THREADS_CHANNEL, { threadIds });
    },
  });

  bb.rpc.register(rpcContract, {
    activity: async ({ threadId, force }) => {
      const reading = await activity.read(threadId, { force });
      return { ...reading, partial: reading.partial || !discovered };
    },
    lineage: async ({ threadId }) => ({ rows: await activity.lineage(threadId) }),
    activeWorkflowThreads: () => ({ threadIds: tracker.listActiveThreadIds() }),
  });

  const handleThread = (thread: ActivityEventThread) => {
    const originId = originThreadIdFromEvent(thread);
    return originId ? tracker.checkThread(originId) : Promise.resolve();
  };
  const announce = () => {
    activity.invalidate();
    publishChange();
  };
  // The run view has to catch up first, or the finished worker would return as running.
  const handleEnd = (thread: ActivityEventThread) => { void handleThread(thread).then(announce); };

  bb.events.on('interaction.pending', announce);
  bb.events.on('thread.created', ({ thread }) => { void handleThread(thread); });
  bb.events.on('thread.active', ({ thread }) => { void handleThread(thread); });
  bb.events.on('thread.idle', ({ thread }) => handleEnd(thread));
  bb.events.on('thread.failed', ({ thread }) => handleEnd(thread));
  bb.events.on('thread.archived', ({ thread }) => handleEnd(thread));
  bb.events.on('thread.deleted', ({ thread }) => handleEnd(thread));
  bb.events.on('experimental_thread.events', ({ thread }) => { void handleThread(thread); });

  bb.background.service('workflow-activity', {
    async start(signal) {
      await tracker.seed();
      await new Promise<void>(resolve => {
        if (signal.aborted) {
          resolve();
          return;
        }
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      tracker.dispose();
    },
  });
}
