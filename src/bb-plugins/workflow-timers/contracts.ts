import { defineRpcContract } from '@get-bb/plugin-sdk';
import { activitySchema } from './activity';
import { z } from 'zod';

export const ACTIVE_WORKFLOW_THREADS_CHANNEL = 'active-workflow-threads';

export const activeWorkflowThreadsSchema = z.object({
  threadIds: z.array(z.string()),
});

export const rpcContract = defineRpcContract({
  activity: {
    input: z.object({
      threadId: z.string().nullable(),
      /** Skips the shared snapshot. */
      force: z.boolean().optional(),
    }),
    output: z.object({ items: z.array(activitySchema), partial: z.boolean() }),
  },
  activeWorkflowThreads: {
    input: z.object({}),
    output: activeWorkflowThreadsSchema,
  },
});
