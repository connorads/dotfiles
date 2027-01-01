import { useCallback, useEffect } from 'react';
import { useRealtime, useRealtimeConnectionState, useRpc, useSdk } from '@get-bb/plugin-sdk/app';
import {
  ACTIVE_WORKFLOW_THREADS_CHANNEL,
  activeWorkflowThreadsSchema,
  type rpcContract,
} from './contracts';
import { ActivityHub } from './hub';
import { setActiveWorkflowThreads } from './sidebar-status';
import { setSource, workflowViewSchema } from './timers';

// Content scripts cannot call the SDK or plugin RPC, so this overlay supplies both.
export function TimerBridge() {
  const sdk = useSdk();
  const rpc = useRpc<typeof rpcContract>();
  const connectionState = useRealtimeConnectionState();

  useEffect(() => {
    setSource({
      calls: async (threadId, runId, signal) => {
        const { run } = await sdk.plugins.callRpc({
          pluginId: 'workflows',
          method: 'workflowRunView',
          input: { threadId, runId },
          outputSchema: workflowViewSchema,
          signal,
        });
        return run ? [...run.phases.flatMap(phase => phase.calls), ...run.unphasedCalls] : [];
      },
      // The run view's activity time only changes at call boundaries; worker thread events change throughout.
      lastActivity: async (threadId, signal) => {
        const [latest] = await sdk.threads.events.list({ threadId, order: 'desc', limit: '1', signal });
        return latest?.createdAt ?? null;
      },
    });
    return () => setSource(null);
  }, [sdk]);

  const loadActiveWorkflows = useCallback(() => {
    rpc.call('activeWorkflowThreads', {}).then(
      ({ threadIds }) => setActiveWorkflowThreads(threadIds),
      () => {},
    );
  }, [rpc]);

  useEffect(() => {
    loadActiveWorkflows();
    return () => setActiveWorkflowThreads([]);
  }, [loadActiveWorkflows]);

  useEffect(() => {
    if (connectionState === 'connected') loadActiveWorkflows();
  }, [connectionState, loadActiveWorkflows]);

  useRealtime(ACTIVE_WORKFLOW_THREADS_CHANNEL, payload => {
    const parsed = activeWorkflowThreadsSchema.safeParse(payload);
    if (parsed.success) setActiveWorkflowThreads(parsed.data.threadIds);
  });

  return <ActivityHub />;
}
