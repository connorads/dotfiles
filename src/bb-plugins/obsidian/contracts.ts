import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';

export const openerSourceSchema = z.object({
  kind: z.enum(['workspace', 'host', 'thread-storage']),
  threadId: z.string().nullable(),
  environmentId: z.string().nullable(),
  projectId: z.string().nullable(),
  experimental_hostId: z.string().optional(),
});

export const resolvedLinkSchema = z.object({
  rawTarget: z.string(),
  status: z.enum(['resolved', 'ambiguous', 'missing']),
  resolvedPath: z.string().nullable(),
  absolutePath: z.string().nullable(),
  kind: z.enum(['note', 'asset']),
  candidates: z.array(z.object({
    relPath: z.string(),
    absolutePath: z.string(),
    title: z.string(),
    noteType: z.string().nullable(),
  })),
});

export const backlinkSchema = z.object({
  srcPath: z.string(),
  srcAbsolutePath: z.string(),
  srcTitle: z.string(),
  srcType: z.string().nullable(),
  lineNum: z.number().int().nonnegative(),
  snippet: z.string(),
});

export const graphNodeSchema = z.object({
  id: z.string(),
  label: z.string(),
  relPath: z.string().nullable(),
  absolutePath: z.string().nullable(),
  noteType: z.string().nullable(),
  degree: z.number().int().nonnegative(),
  hop: z.number().int().nonnegative(),
  exists: z.boolean(),
});

export const graphEdgeSchema = z.object({
  source: z.string(),
  target: z.string(),
});

export const vaultSummarySchema = z.object({
  vaultRoot: z.string(),
  vaultName: z.string(),
  hostId: z.string(),
  noteCount: z.number().int().nonnegative(),
});

export const searchHitSchema = z.object({
  relPath: z.string(),
  absolutePath: z.string(),
  title: z.string(),
  noteType: z.string().nullable(),
  tags: z.array(z.string()),
  excerpt: z.string(),
});

export const rpcContract = defineRpcContract({
  resolveVaultContext: {
    input: z.object({
      source: openerSourceSchema,
      path: z.string(),
    }),
    output: z.object({
      hostId: z.string().nullable(),
      workspaceRoot: z.string().nullable(),
      documentPath: z.string().nullable(),
      vaultRoot: z.string().nullable(),
      vaultName: z.string().nullable(),
      relPath: z.string().nullable(),
      isLocalHost: z.boolean(),
    }),
  },

  inspectNote: {
    input: z.object({
      vaultRoot: z.string(),
      relPath: z.string(),
      targets: z.array(z.string()).max(2000),
      localGraphHops: z.number().int().min(1).max(2).default(1),
    }),
    output: z.object({
      vaultRoot: z.string(),
      vaultName: z.string(),
      hostId: z.string(),
      previewBaseUrl: z.string().nullable(),
      resolutions: z.record(z.string(), resolvedLinkSchema),
      backlinks: z.array(backlinkSchema),
      localGraph: z.object({
        nodes: z.array(graphNodeSchema),
        edges: z.array(graphEdgeSchema),
      }),
      noteCount: z.number().int().nonnegative(),
    }),
  },

  hoverPreview: {
    input: z.object({
      vaultRoot: z.string(),
      relPath: z.string(),
      heading: z.string().nullable().optional(),
      maxChars: z.number().int().min(100).max(8000).default(2400),
    }),
    output: z.object({
      found: z.boolean(),
      title: z.string(),
      relPath: z.string(),
      absolutePath: z.string(),
      noteType: z.string().nullable(),
      tags: z.array(z.string()),
      markdown: z.string(),
      truncated: z.boolean(),
    }),
  },

  searchVault: {
    input: z.object({
      vaultRoot: z.string(),
      query: z.string().max(200),
      noteType: z.string().nullable().optional(),
      tag: z.string().nullable().optional(),
      limit: z.number().int().min(1).max(200).default(40),
    }),
    output: z.object({
      hits: z.array(searchHitSchema),
      totalIndexed: z.number().int().nonnegative(),
    }),
  },

  getVaultGraph: {
    input: z.object({
      vaultRoot: z.string(),
      mode: z.enum(['notes', 'linked', 'all']).default('notes'),
      types: z.array(z.string()).optional(),
      tag: z.string().nullable().optional(),
      query: z.string().max(200).optional(),
      maxNodes: z.number().int().min(50).max(6000).default(1800),
    }),
    output: z.object({
      vaultRoot: z.string(),
      vaultName: z.string(),
      hostId: z.string(),
      nodes: z.array(graphNodeSchema),
      edges: z.array(graphEdgeSchema),
      totalNotes: z.number().int().nonnegative(),
      totalLinked: z.number().int().nonnegative(),
      truncated: z.boolean(),
      typeCounts: z.record(z.string(), z.number().int().nonnegative()),
      topTags: z.array(z.object({ tag: z.string(), count: z.number().int().nonnegative() })),
    }),
  },

  listVaults: {
    input: z.object({}),
    output: z.object({
      vaults: z.array(vaultSummarySchema),
    }),
  },

  pathExists: {
    input: z.object({
      hostId: z.string(),
      path: z.string(),
    }),
    output: z.object({
      exists: z.boolean(),
    }),
  },
});

export type ResolvedLink = z.infer<typeof resolvedLinkSchema>;
export type Backlink = z.infer<typeof backlinkSchema>;
export type GraphNode = z.infer<typeof graphNodeSchema>;
export type GraphEdge = z.infer<typeof graphEdgeSchema>;
export type VaultSummary = z.infer<typeof vaultSummarySchema>;
export type SearchHit = z.infer<typeof searchHitSchema>;
