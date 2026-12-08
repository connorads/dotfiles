import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';

export const botStatusSchema = z.enum(['checking', 'watching', 'blocked', 'paused', 'done', 'archived']);
export const botMutableStatusSchema = z.enum(['watching', 'paused', 'done', 'archived']);
export const botReviewActionSchema = z.enum(['done', 'pause']);
export const botPermissionModeSchema = z.enum(['accept-edits', 'auto', 'full']);
export const botRunTriggerSchema = z.enum(['schedule', 'manual', 'catchup', 'wakeup', 'retry']);
export const botRunKindSchema = z.enum(['llm_turn']);
export const botRunStatusSchema = z.enum([
  'running',
  'done',
  'nothing_to_do',
  'failed',
  'ran',
  'skipped_busy',
]);
export const notificationChannelSchema = z.enum(['bb']);

export const botWakeupSchema = z.object({
  id: z.string().min(1),
  at: z.number().finite(),
  label: z.string().max(120),
});

export const botBlockerSchema = z.object({
  code: z.string().min(1),
  summary: z.string().min(1),
  missing: z.array(z.string()).optional(),
  fix: z.enum(['switch_account', 'sign_in', 'recheck', 'open_chat']),
});

export const executorChoiceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('default') }),
  z.object({ kind: z.literal('connection'), id: z.string().min(1) }),
  z.object({ kind: z.literal('off') }),
]);

export const concreteExecutorChoiceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('connection'), id: z.string().min(1) }),
  z.object({ kind: z.literal('off') }),
]);

export const executorConnectionViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  url: z.string(),
  host: z.string(),
  webUrl: z.string(),
  approvalMode: z.enum(['model', 'browser']),
  status: z.enum(['signed-in', 'signed-out', 'signing-in']),
  isDefault: z.boolean(),
  health: z.object({
    state: z.enum(['unknown', 'checking', 'ok', 'degraded', 'reauth', 'unreachable']),
    checkedAt: z.number().nullable(),
    message: z.string().nullable(),
    apps: z.array(
      z.object({
        app: z.string(),
        account: z.string().nullable(),
        ok: z.boolean(),
        reason: z.string().nullable(),
      }),
    ),
    toolCount: z.number().nullable(),
  }),
});

export const notificationStatusViewSchema = z.object({
  bbPushEnabled: z.boolean(),
  quietHoursSummary: z.string().nullable(),
});

export const notificationPolicySchema = z.object({
  allowed: z.boolean(),
  reason: z.string().nullable(),
  deferredUntil: z.number().nullable(),
});

export const botSummaryViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: botStatusSchema,
  threadId: z.string().nullable(),
  threadGeneration: z.number().int().min(1),
  scheduleLabel: z.string(),
  cron: z.string().nullable(),
  timezone: z.string(),
  wakeups: z.array(botWakeupSchema),
  blocker: botBlockerSchema.nullable(),
  statusSummary: z.string().nullable(),
  attentionSummary: z.string().nullable(),
  attentionAt: z.number().nullable(),
  executorChoice: executorChoiceSchema,
  executorConnectionName: z.string().nullable(),
  pushEnabled: z.boolean(),
  unreadRunCount: z.number().int().min(0),
  hasPendingInteraction: z.boolean(),
  isRunning: z.boolean(),
  needsYou: z.boolean(),
  lastCheckedAt: z.number().nullable(),
  lastAttemptAt: z.number().nullable(),
  lastRunStatus: botRunStatusSchema.nullable(),
  nextRunAt: z.number().nullable(),
  reviewAt: z.number().nullable(),
  onReview: botReviewActionSchema.nullable(),
  consecutiveFailures: z.number().int().min(0),
  admissions7d: z.number().int().min(0),
  updatedAt: z.number(),
});

export const botDetailViewSchema = botSummaryViewSchema.extend({
  projectId: z.string(),
  originThreadId: z.string().nullable(),
  originProjectId: z.string().nullable(),
  providerId: z.string(),
  agreement: z.string(),
  state: z.record(z.string(), z.unknown()),
  createdAt: z.number(),
});

export const botThreadViewSchema = z.object({
  threadId: z.string(),
  botId: z.string(),
  generation: z.number().int().min(1),
  providerId: z.string(),
  createdAt: z.number(),
  retiredAt: z.number().nullable(),
});

export const botCardViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: botStatusSchema,
  statusSummary: z.string().nullable(),
  attentionSummary: z.string().nullable(),
  blocker: botBlockerSchema.nullable(),
  scheduleLabel: z.string(),
  executorChoice: executorChoiceSchema,
  executorConnectionName: z.string().nullable(),
  providerId: z.string(),
  model: z.string().nullable(),
  needsYou: z.boolean(),
  lastCheckedAt: z.number().nullable(),
  nextRunAt: z.number().nullable(),
  panelPath: z.string(),
  readOnlyNote: z.string().nullable(),
});

export const botDraftViewSchema = z.object({
  id: z.string(),
  botId: z.string(),
  title: z.string(),
  body: z.string(),
  link: z.string().nullable(),
  createdAt: z.number(),
});

export const botRunViewSchema = z.object({
  id: z.string(),
  botId: z.string(),
  trigger: botRunTriggerSchema,
  kind: botRunKindSchema,
  status: botRunStatusSchema,
  summary: z.string().nullable(),
  error: z.string().nullable(),
  startedAt: z.number(),
  finishedAt: z.number().nullable(),
});

export const createBotEnvironmentSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('project-default') }),
  z.object({ type: z.literal('reuse'), environmentId: z.string().min(1) }),
]);

export const createBotInputSchema = z
  .object({
    name: z.string().trim().max(80).optional(),
    initialPrompt: z.string().max(8_000).optional(),
    agreement: z.string().max(16_000).optional(),
    cron: z.string().trim().max(120).nullable().optional(),
    timezone: z.string().trim().min(1).max(80).optional(),
    wakeups: z.array(botWakeupSchema).optional(),
    reviewAt: z.number().finite().nullable().optional(),
    onReview: botReviewActionSchema.nullable().optional(),
    pushEnabled: z.boolean().optional(),
    executorChoice: executorChoiceSchema.optional(),
    projectId: z.string().min(1).optional(),
    originThreadId: z.string().min(1).nullable().optional(),
    originProjectId: z.string().min(1).nullable().optional(),
    workspace: z.enum(['personal', 'project']).optional(),
    environment: createBotEnvironmentSchema.optional(),
    providerId: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    reasoningLevel: z.string().min(1).optional(),
    serviceTier: z.string().min(1).nullable().optional(),
    permissionMode: botPermissionModeSchema.optional(),
  })
  .refine(data => Boolean(data.name?.trim() || data.initialPrompt?.trim()), {
    message: 'Provide either a bot name or an initial prompt.',
  });

export const updateBotInputSchema = z.object({
  botId: z.string().min(1),
  name: z.string().trim().min(1).max(80).optional(),
  agreement: z.string().max(16_000).optional(),
  cron: z.string().trim().max(120).nullable().optional(),
  timezone: z.string().trim().min(1).max(80).optional(),
  wakeups: z.array(botWakeupSchema).optional(),
  reviewAt: z.number().finite().nullable().optional(),
  onReview: botReviewActionSchema.nullable().optional(),
  pushEnabled: z.boolean().optional(),
  status: botMutableStatusSchema.optional(),
  executorChoice: executorChoiceSchema.optional(),
  model: z.string().min(1).optional(),
  reasoningLevel: z.string().min(1).optional(),
});

export const testNotifyResultSchema = z.object({
  channel: notificationChannelSchema,
  status: z.enum(['sent', 'skipped', 'failed']),
  detail: z.string(),
});

export const rpcContract = defineRpcContract({
  bootstrap: {
    input: z.null(),
    output: z.object({
      bots: z.array(botSummaryViewSchema),
      needsYouCount: z.number().int().min(0),
      executorAvailable: z.boolean(),
      executorConnections: z.array(executorConnectionViewSchema),
      notifications: notificationStatusViewSchema,
      defaultTimezone: z.string(),
    }),
  },
  getBot: {
    input: z.object({ botId: z.string().min(1) }),
    output: z.object({
      bot: botDetailViewSchema,
      runs: z.array(botRunViewSchema),
      threads: z.array(botThreadViewSchema),
      threadStatus: z.string().nullable(),
      model: z.string().nullable(),
      reasoningLevel: z.string().nullable(),
    }),
  },
  getBotCard: {
    input: z.object({ botId: z.string().min(1) }),
    output: z.object({
      bot: botCardViewSchema.nullable(),
    }),
  },
  getBotDraft: {
    input: z.object({ draftId: z.string().min(1) }),
    output: z.object({
      draft: botDraftViewSchema.nullable(),
    }),
  },
  listLinkedBots: {
    input: z.object({ originThreadId: z.string().min(1) }),
    output: z.object({
      bots: z.array(botSummaryViewSchema),
      needsYouCount: z.number().int().min(0),
    }),
  },
  createBot: {
    input: createBotInputSchema,
    output: z.object({
      bot: botSummaryViewSchema,
    }),
  },
  updateBot: {
    input: updateBotInputSchema,
    output: z.object({
      bot: botDetailViewSchema,
    }),
  },
  setExecutor: {
    input: z.object({
      botId: z.string().min(1),
      executorChoice: concreteExecutorChoiceSchema,
      recheck: z.boolean().optional(),
    }),
    output: z.object({
      bot: botDetailViewSchema,
    }),
  },
  rotateProvider: {
    input: z.object({
      botId: z.string().min(1),
      providerId: z.string().min(1),
      model: z.string().min(1).optional(),
      reasoningLevel: z.string().min(1).optional(),
    }),
    output: z.object({
      bot: botDetailViewSchema,
      previousThreadId: z.string().nullable(),
      threadId: z.string(),
      generation: z.number().int().min(1),
    }),
  },
  setBotStatus: {
    input: z.object({
      botId: z.string().min(1),
      status: botMutableStatusSchema,
    }),
    output: z.object({
      bot: botSummaryViewSchema,
    }),
  },
  markBotRead: {
    input: z.object({ botId: z.string().min(1) }),
    output: z.object({ ok: z.literal(true) }),
  },
  markBotUnread: {
    input: z.object({
      botId: z.string().min(1),
      summary: z.string().max(160).optional(),
    }),
    output: z.object({ ok: z.literal(true) }),
  },
  runBotNow: {
    input: z.object({
      botId: z.string().min(1),
    }),
    output: z.object({
      runId: z.string().nullable(),
      outcome: z.enum(['dispatched', 'failed', 'skipped_busy', 'busy']),
    }),
  },
  resetBotContext: {
    input: z.object({ botId: z.string().min(1) }),
    output: z.object({ ok: z.literal(true) }),
  },
  recreateBotThread: {
    input: z.object({ botId: z.string().min(1) }),
    output: z.object({
      bot: botDetailViewSchema,
    }),
  },
  deleteBot: {
    input: z.object({
      botId: z.string().min(1),
      archiveThread: z.boolean().optional(),
    }),
    output: z.object({ ok: z.literal(true) }),
  },
  listExecutorConnections: {
    input: z.null(),
    output: z.object({
      available: z.boolean(),
      connections: z.array(executorConnectionViewSchema),
    }),
  },
  testNotify: {
    input: z.object({
      botId: z.string().min(1).optional(),
    }),
    output: z.object({
      policy: notificationPolicySchema,
      delivered: z.array(notificationChannelSchema),
      results: z.array(testNotifyResultSchema),
    }),
  },
});

export type ExecutorConnectionView = z.infer<typeof executorConnectionViewSchema>;
export type ConcreteExecutorChoice = z.infer<typeof concreteExecutorChoiceSchema>;
export type NotificationStatusView = z.infer<typeof notificationStatusViewSchema>;
export type NotificationPolicyView = z.infer<typeof notificationPolicySchema>;
export type BotSummaryView = z.infer<typeof botSummaryViewSchema>;
export type BotDetailView = z.infer<typeof botDetailViewSchema>;
export type BotThreadView = z.infer<typeof botThreadViewSchema>;
export type BotCardView = z.infer<typeof botCardViewSchema>;
export type BotDraftView = z.infer<typeof botDraftViewSchema>;
export type BotRunView = z.infer<typeof botRunViewSchema>;
export type CreateBotInput = z.infer<typeof createBotInputSchema>;
export type UpdateBotInput = z.infer<typeof updateBotInputSchema>;
export type TestNotifyResult = z.infer<typeof testNotifyResultSchema>;
