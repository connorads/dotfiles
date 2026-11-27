import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';

/** A profile name, "off", or "inherit" (clear this level). */
const value = z.string().min(1).max(64);
const skillsOverride = z.enum(['on', 'off', 'inherit']);
export const accessSchema = z.enum(['allow', 'ask', 'off']);
export const connectorModeSchema = z.enum(['allow-all', 'ask-writes', 'read-only', 'off']);

export const resolvedView = z.object({
  profile: z.string().nullable(),
  source: z.enum(['thread', 'owner', 'project', 'default']),
  readOnly: z.boolean(),
  only: z.array(z.string()).nullable(),
  skills: z.boolean(),
});
export type ResolvedView = z.infer<typeof resolvedView>;

export const stateView = z.object({
  profiles: z.array(z.string()),
  defaultChoice: z.string(),
  skillsDefault: z.boolean(),
  projects: z.array(z.object({ id: z.string(), name: z.string(), choice: z.string().nullable() })),
  modes: z.record(z.string(), z.record(z.string(), connectorModeSchema)).optional(),
});
export type StateView = z.infer<typeof stateView>;

export const threadView = z.object({
  threadId: z.string(),
  own: z.string().nullable(),
  ownSkills: z.boolean().nullable(),
  resolved: resolvedView,
  /** Whether threads this one starts get its connectors. */
  share: z.boolean(),
  /** Present when this thread was started by another thread, even after a direct pick overrides it. */
  owner: z.object({ profile: z.string().nullable(), share: z.boolean(), skills: z.boolean() }).nullable().optional(),
});
export type ThreadView = z.infer<typeof threadView>;

export const draftView = z.object({
  projectId: z.string(),
  own: z.string().nullable(),
  ownSkills: z.boolean().nullable(),
  resolved: resolvedView,
});
export type DraftView = z.infer<typeof draftView>;

export const toolView = z.object({
  name: z.string(),
  description: z.string(),
  readOnly: z.boolean(),
  access: accessSchema,
  overridden: z.boolean().optional(),
});
export type ToolRow = z.infer<typeof toolView>;

export const skillSummaryView = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  plugin: z.string().nullable(),
  fileCount: z.number(),
});
export type SkillSummaryRow = z.infer<typeof skillSummaryView>;

export const rpcContract = defineRpcContract({
  state: { input: z.null(), output: stateView },
  thread: { input: z.object({ threadId: z.string(), projectId: z.string() }), output: threadView },
  setThread: { input: z.object({ threadId: z.string(), value }), output: z.null() },
  setThreadSkills: { input: z.object({ threadId: z.string(), value: skillsOverride }), output: z.null() },
  setOnly: { input: z.object({ threadId: z.string(), only: z.array(z.string().min(1).max(200)).max(500).nullable() }), output: z.null() },
  setShare: { input: z.object({ threadId: z.string(), share: z.boolean() }), output: z.null() },
  draft: { input: z.object({ projectId: z.string() }), output: draftView },
  setDraft: { input: z.object({ projectId: z.string(), value }), output: z.null() },
  setDraftSkills: { input: z.object({ projectId: z.string(), value: skillsOverride }), output: z.null() },
  setProject: { input: z.object({ projectId: z.string(), value }), output: z.null() },
  setDefault: { input: z.object({ value }), output: z.null() },
  setSkillsDefault: { input: z.object({ enabled: z.boolean() }), output: z.null() },
  connectors: {
    input: z.object({ profile: z.string() }),
    output: z.object({
      connectors: z.array(z.string()),
      modes: z.record(z.string(), connectorModeSchema),
      error: z.string().nullable(),
    }),
  },
  skills: {
    input: z.object({ profile: z.string(), refresh: z.boolean().optional() }),
    output: z.object({
      skills: z.array(skillSummaryView),
      syncedAt: z.number().nullable(),
      error: z.string().nullable(),
    }),
  },
  tools: {
    input: z.object({ profile: z.string(), connector: z.string() }),
    output: z.object({
      mode: connectorModeSchema,
      tools: z.array(toolView),
      error: z.string().nullable(),
    }),
  },
  setAccess: {
    input: z.object({ profile: z.string(), connector: z.string(), tool: z.string(), access: accessSchema }),
    output: z.null(),
  },
  setConnectorMode: {
    input: z.object({ profile: z.string(), connector: z.string(), mode: connectorModeSchema }),
    output: z.null(),
  },
  clearConnectorOverrides: {
    input: z.object({ profile: z.string(), connector: z.string() }),
    output: z.null(),
  },
});

/** Realtime event telling windows to refetch. */
export const CHANGED = 'changed';
