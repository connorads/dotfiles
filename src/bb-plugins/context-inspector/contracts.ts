import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { exportResult, nativeResult, rawIndexResult, rawPartResult, threadKey, traceWriter } from './native-contract';
import { stepSchema } from './src/steps';

export const ownerResult = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('available'), hostId: z.string(), text: z.string() }),
  z.object({ kind: z.literal('unavailable'), reason: z.string() }),
]);
export type OwnerResult = z.infer<typeof ownerResult>;
export const timelineResult = z.object({
  steps: z.array(stepSchema),
  /** `transcript` covers the whole session. `events` starts when this plugin first saw the thread. */
  source: z.enum(['transcript', 'events']),
  error: z.string().nullable(),
});
export type Timeline = z.infer<typeof timelineResult>;
export const recordingResult = z.object({
  /** The next Codex process will record. */
  enabled: z.boolean(),
  writer: traceWriter,
});
export type Recording = z.infer<typeof recordingResult>;
const thread = z.object({ threadId: threadKey }).strict();
export const recordingChannel = 'recording-changed';

export const rpcContract = defineRpcContract({
  owner: { input: z.object({ threadId: z.string().min(1) }).strict(), output: ownerResult },
  native: { input: z.object({ threadId: threadKey, collect: z.boolean() }).strict(), output: z.object({ providerId: z.string().nullable(), tracingEnabled: z.boolean(), report: nativeResult }) },
  tracing: { input: z.object({ threadId: threadKey, enabled: z.boolean() }).strict(), output: z.object({ enabled: z.boolean() }) },
  purge: { input: z.object({ threadId: threadKey }).strict(), output: z.object({ purged: z.boolean() }) },
  timeline: { input: thread, output: timelineResult },
  recording: { input: thread, output: recordingResult },
  rawIndex: { input: thread, output: rawIndexResult },
  rawPart: { input: thread.extend({ requestId: z.string().min(1), index: z.number().int().nonnegative() }).strict(), output: rawPartResult },
  exportSnapshot: { input: thread, output: exportResult },
});
