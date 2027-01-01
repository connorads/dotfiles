import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { sectionKinds, wireSlots } from './src/codex-wire';
import { stepObservation } from './src/steps';
import { bucketIds } from './src/taxonomy';
import { checkpointSchema } from './src/transcript-checkpoint';

export const threadKey = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
export const claudeLaunchOverrides = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
  'ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'] as const;
const count = z.number().finite().nonnegative();
export const nativeCategory = z.object({
  id: z.string(), label: z.string(), kind: z.enum(['used', 'reserved', 'free', 'deferred']), tokens: count,
  entries: z.array(z.object({ id: z.string(), label: z.string(), tokens: count, rawIndex: z.number().int().optional() })).max(500),
  /** Set when the plugin classified the request itself, so nothing has to be read from the label. */
  bucket: z.enum(bucketIds).optional(), inputTokens: count.optional(), outputTokens: count.optional(),
});
export const nativeResult = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('unavailable'), reason: z.string() }),
  z.object({ kind: z.literal('available'), provider: z.enum(['codex', 'claude-code']),
    scope: z.enum(['last-request', 'saved-session']), capturedAt: z.string(), providerSessionId: z.string(),
    requestId: z.string().nullable(), method: z.string(), totalTokens: count,
    categories: z.array(nativeCategory).max(100), notes: z.array(z.string()).max(20),
  }),
]);
export type NativeResult = z.infer<typeof nativeResult>;
export type NativeReport = Extract<NativeResult, { kind: 'available' }>;
const unavailable = z.object({ kind: z.literal('unavailable'), reason: z.string() });
/** Metadata for each part of the latest recorded request. A short excerpt at most, no bodies. */
export const rawIndexResult = z.discriminatedUnion('kind', [unavailable, z.object({
  kind: z.literal('available'), requestId: z.string(), providerSessionId: z.string(), capturedAt: z.string(), totalTokens: count,
  parts: z.array(z.object({
    index: z.number().int(), slot: z.enum(wireSlots), path: z.string(), bucket: z.enum(bucketIds), title: z.string(), excerpt: z.string().nullable(),
    tokens: count.nullable(), offset: count, chars: count, side: z.enum(['input', 'output']).nullable(), failed: z.boolean(),
  })),
})]);
export type RawIndexResult = z.infer<typeof rawIndexResult>;
export type RawIndex = Extract<RawIndexResult, { kind: 'available' }>;
export type RawIndexPart = RawIndex['parts'][number];
/** Text past this many characters stays on the execution host. `chars` gives the full length. */
export const rawSectionLimit = 120_000;
export const rawPartResult = z.discriminatedUnion('kind', [unavailable, z.object({
  kind: z.literal('available'), requestId: z.string(), index: z.number().int(),
  sections: z.array(z.object({ kind: z.enum(sectionKinds), text: z.string(), chars: count, from: z.number().int().optional() })),
})]);
export type RawPartResult = z.infer<typeof rawPartResult>;
export type RawPart = Extract<RawPartResult, { kind: 'available' }>;
export const exportResult = z.object({ path: z.string(), files: z.array(z.string()), hasRequest: z.boolean() });
export type ExportResult = z.infer<typeof exportResult>;

/** Whether a Codex process is recording this thread. `unknown` when nothing proves that it stopped. */
export const traceWriter = z.enum(['writing', 'stopped', 'unknown']);
export type TraceWriter = z.infer<typeof traceWriter>;

const session = z.object({ threadId: threadKey, sessionId: z.string().min(1) }).strict();
export const nativeHostContract = defineRpcContract({
  traceRoot: { input: z.object({ threadId: threadKey }).strict(), output: z.object({ path: z.string() }) },
  traceStatus: { input: z.object({ threadId: threadKey }).strict(), output: z.object({ writer: traceWriter }) },
  codex: { input: session, output: nativeResult },
  rawIndex: { input: session, output: rawIndexResult },
  rawPart: { input: session.extend({ requestId: z.string().min(1), index: z.number().int().nonnegative() }).strict(), output: rawPartResult },
  exportSnapshot: { input: z.object({ threadId: threadKey, sessionId: z.string().min(1).nullable(), context: z.string().max(4_000_000) }).strict(), output: exportResult },
  purge: { input: z.object({ threadId: threadKey }).strict(), output: z.object({ purged: z.boolean() }) },
  claude: { input: z.object({ sessionId: z.string().uuid(), cwd: z.string().min(1), configDir: z.string().optional() }).strict(), output: nativeResult },
  /** Sizes, timings and IDs from a Claude Code session transcript, from a byte offset. No text. */
  transcript: {
    input: z.object({ configDir: z.string().nullable(), sessionId: z.string().uuid(), offset: z.number().int().nonnegative(), checkpoint: checkpointSchema }).strict(),
    output: z.object({ offset: z.number(), checkpoint: checkpointSchema, more: z.boolean(), observations: z.array(stepObservation) }),
  },
});
