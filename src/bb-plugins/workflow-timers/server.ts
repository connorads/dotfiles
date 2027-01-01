import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { activitySource } from './collect';
import {
  createWorkflowActivityTracker,
  originThreadIdFromEvent,
  type ActivityEventThread,
} from './activity-tracker';
import { ACTIVE_WORKFLOW_THREADS_CHANNEL, rpcContract } from './contracts';

const INITIAL_THREAD_SCAN_LIMIT = 40;

export default function plugin(bb: BbPluginApi) {
  const publishChange = () => bb.realtime.publish('activity-changed', {});
  const activity = activitySource(bb.sdk, publishChange);
  const tracker = createWorkflowActivityTracker({
    hasActiveRuns: activity.check,
    async listInitialCandidateThreadIds() {
      const [workers, recent] = await Promise.allSettled([
        bb.sdk.threads.list({
          originPluginId: 'workflows',
          includeHidden: true,
          archived: false,
          limit: INITIAL_THREAD_SCAN_LIMIT,
        }),
        bb.sdk.threads.list({
          archived: false,
          limit: INITIAL_THREAD_SCAN_LIMIT,
        }),
      ]);
      const ids: string[] = [];
      for (const batch of [workers, recent]) {
        if (batch.status !== 'fulfilled') continue;
        for (const thread of batch.value) {
          const originId = originThreadIdFromEvent(thread);
          if (originId) ids.push(originId);
        }
      }
      return ids;
    },
    publishActiveThreads(threadIds) {
      bb.realtime.publish(ACTIVE_WORKFLOW_THREADS_CHANNEL, { threadIds });
    },
  });

  bb.rpc.register(rpcContract, {
    activity: ({ threadId, force }) => activity.read(threadId, { force }),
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
