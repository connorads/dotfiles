import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { cacheStateSchema } from './src/cache.ts';
import { transcriptItemSchema } from './src/transcript.ts';

export const hostContract = defineRpcContract({
  transcript: {
    input: z.object({ configDir: z.string().nullable(), sessionId: z.string().regex(/^[\w-]+$/), offset: z.number().int().nonnegative() }),
    output: z.object({ offset: z.number(), items: z.array(transcriptItemSchema) }),
  },
});
/**
 * A thread's cache state and how far to trust it. `stale` means the newest sync failed, so later requests may be missing.
 * `updatedAt` is when a sync last saved these figures.
 */
export const cacheReadingSchema = cacheStateSchema.extend({ stale: z.boolean(), updatedAt: z.number() });
export type CacheReading = z.infer<typeof cacheReadingSchema>;

export const rpcContract = defineRpcContract({
  thread: { input: z.object({ threadId: z.string() }), output: cacheReadingSchema.nullable() },
  // Called by claude-profiles after it switches a thread's account.
  invalidate: { input: z.object({ threadId: z.string() }), output: z.object({ invalidated: z.boolean() }) },
});
