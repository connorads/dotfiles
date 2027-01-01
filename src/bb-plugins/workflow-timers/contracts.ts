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
  /** The run around a worker that the activity no longer lists. Empty outside a workflow, and null when it could not be read. */
  lineage: {
    input: z.object({ threadId: z.string() }),
    output: z.object({ rows: z.array(activitySchema).nullable() }),
  },
  activeWorkflowThreads: {
    input: z.object({}),
    output: activeWorkflowThreadsSchema,
  },
});
