import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import {
  createWorkflowActivityTracker,
  originThreadIdFromEvent,
  type ActivityEventThread,
} from './activity-tracker';
import { ACTIVE_WORKFLOW_THREADS_CHANNEL, rpcContract } from './contracts';

const activeRunsSchema = z.object({
  runs: z.array(z.unknown()),
});

const INITIAL_THREAD_SCAN_LIMIT = 40;

export default function plugin(bb: BbPluginApi) {
  const tracker = createWorkflowActivityTracker({
    async hasActiveRuns(threadId) {
      const { runs } = await bb.sdk.plugins.callRpc({
        pluginId: 'workflows',
        method: 'workflowActiveRuns',
        input: { threadId },
        outputSchema: activeRunsSchema,
      });
      return runs.length > 0;
    },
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
    activeWorkflowThreads: () => ({ threadIds: tracker.listActiveThreadIds() }),
  });

  const handleThread = (thread: ActivityEventThread) => {
    const originId = originThreadIdFromEvent(thread);
    if (originId) void tracker.checkThread(originId);
  };

  bb.events.on('thread.created', ({ thread }) => handleThread(thread));
  bb.events.on('thread.active', ({ thread }) => handleThread(thread));
  bb.events.on('thread.idle', ({ thread }) => handleThread(thread));
  bb.events.on('thread.failed', ({ thread }) => handleThread(thread));
  bb.events.on('thread.archived', ({ thread }) => handleThread(thread));
  bb.events.on('thread.deleted', ({ thread }) => handleThread(thread));
  bb.events.on('experimental_thread.events', ({ thread }) => handleThread(thread));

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
