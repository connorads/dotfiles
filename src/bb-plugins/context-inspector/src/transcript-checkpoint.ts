import { z } from 'zod';
import { bucketIds } from './taxonomy';

/** What the lines before an offset leave open. The caller keeps it with the offset, so a restart between two lines loses nothing. */
export const checkpointSchema = z.object({
  /** The last request counted. */
  messageId: z.string().nullable(),
  /** Tool calls that wait for their result, oldest first. */
  calls: z.array(z.tuple([z.string(), z.enum(bucketIds)])),
});
export type Checkpoint = z.infer<typeof checkpointSchema>;
export const startOfTranscript: Checkpoint = { messageId: null, calls: [] };
