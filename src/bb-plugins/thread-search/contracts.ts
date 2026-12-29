import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';

export const lifecycleFilterSchema = z.enum(['all', 'active', 'archived']);
export type LifecycleFilter = z.infer<typeof lifecycleFilterSchema>;

export const matchKindSchema = z.enum(['hybrid', 'bm25', 'vector']);
export type MatchKind = z.infer<typeof matchKindSchema>;

export const searchModeSchema = z.enum(['hybrid', 'bm25', 'recent']);
export type SearchMode = z.infer<typeof searchModeSchema>;

export const embedderStateSchema = z.enum(['ready', 'idle', 'unavailable']);
export type EmbedderState = z.infer<typeof embedderStateSchema>;

export const highlightRangeSchema = z
  .object({
    start: z.number().int().nonnegative(),
    end: z.number().int().nonnegative(),
  })
  .strict();
export type HighlightRange = z.infer<typeof highlightRangeSchema>;

export const searchHitSchema = z
  .object({
    threadId: z.string(),
    projectId: z.string(),
    projectName: z.string(),
    title: z.string(),
    archived: z.boolean(),
    updatedAt: z.number(),
    score: z.number(),
    matchKind: matchKindSchema,
    snippet: z.string(),
    highlightRanges: z.array(highlightRangeSchema),
    messageSeq: z.number().int().nonnegative().nullable(),
  })
  .strict();
export type SearchHit = z.infer<typeof searchHitSchema>;

export const indexStatusSchema = z
  .object({
    indexedThreads: z.number().int().nonnegative(),
    totalVisibleThreads: z.number().int().nonnegative(),
    embeddedThreads: z.number().int().nonnegative(),
    totalChunks: z.number().int().nonnegative(),
    backfilling: z.boolean(),
    embedderState: embedderStateSchema,
    embedderDetail: z.string().nullable(),
  })
  .strict();
export type IndexStatus = z.infer<typeof indexStatusSchema>;

export const projectOptionSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    threadCount: z.number().int().nonnegative(),
  })
  .strict();
export type ProjectOption = z.infer<typeof projectOptionSchema>;

export const searchInputSchema = z
  .object({
    query: z.string().max(500),
    lifecycle: lifecycleFilterSchema.default('all'),
    projectId: z.string().nullable().default(null),
    limit: z.number().int().min(1).max(50).default(20),
  })
  .strict();
export type SearchInput = z.input<typeof searchInputSchema>;
export type ParsedSearchInput = z.infer<typeof searchInputSchema>;

export const searchOutputSchema = z
  .object({
    hits: z.array(searchHitSchema),
    durationMs: z.number().nonnegative(),
    mode: searchModeSchema,
    status: indexStatusSchema,
  })
  .strict();
export type SearchOutput = z.infer<typeof searchOutputSchema>;

export const projectsOutputSchema = z
  .object({
    projects: z.array(projectOptionSchema),
  })
  .strict();
export type ProjectsOutput = z.infer<typeof projectsOutputSchema>;

export const reindexInputSchema = z
  .object({
    force: z.boolean().default(false),
  })
  .strict();
export type ReindexInput = z.input<typeof reindexInputSchema>;
export type ParsedReindexInput = z.infer<typeof reindexInputSchema>;

export const reindexOutputSchema = z
  .object({
    started: z.boolean(),
  })
  .strict();
export type ReindexOutput = z.infer<typeof reindexOutputSchema>;

export const rpcContract = defineRpcContract({
  search: {
    input: searchInputSchema,
    output: searchOutputSchema,
  },
  status: {
    input: z.null(),
    output: indexStatusSchema,
  },
  projects: {
    input: z.null(),
    output: projectsOutputSchema,
  },
  reindex: {
    input: reindexInputSchema,
    output: reindexOutputSchema,
  },
});

export type ThreadSearchRpcContract = typeof rpcContract;
