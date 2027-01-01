import { defineRpcContract } from '@get-bb/plugin-sdk';
import { activitySchema } from './activity';
import { z } from 'zod';

export const ACTIVE_WORKFLOW_THREADS_CHANNEL = 'active-workflow-threads';

export const activeWorkflowThreadsSchema = z.object({
  threadIds: z.array(z.string()),
});

export type ActiveWorkflowThreadsPayload = z.infer<typeof activeWorkflowThreadsSchema>;

export const rpcContract = defineRpcContract({
  activity: {
    input: z.object({ threadId: z.string().nullable() }),
    output: z.object({ items: z.array(activitySchema), partial: z.boolean() }),
  },
  activeWorkflowThreads: {
    input: z.object({}),
    output: activeWorkflowThreadsSchema,
  },
});
