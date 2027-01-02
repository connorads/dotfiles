import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import {
  bridgeBucketSchema,
  decisionSchema,
  declaredStandingSchema,
  effectSchema,
  eventSchema,
  internalStandingSchema,
  prChecksStatusSchema,
  prMergeableSchema,
  prRegionStateSchema,
  workItemSchema,
} from './src/domain.ts';

const providerBadge = z.object({
  id: z.string(),
  name: z.string(),
  logoUrl: z.string().nullable(),
  glyph: z.string().nullable(),
});

const workItem = workItemSchema
  .omit({
    captainId: true,
    brief: true,
    providerId: true,
    lastActiveAt: true,
    quietNotifiedAt: true,
    declaredStanding: true,
    settledAt: true,
    prCiWakes: true,
    prLastCommentAt: true,
    prConsecutiveMisses: true,
  })
  .extend({
    standing: internalStandingSchema,
    bucket: bridgeBucketSchema,
    needsYou: z.boolean(),
    quietMs: z.number().nullable(),
    provider: providerBadge.nullable(),
    reasoning: z.string().nullable(),
    account: z.string().nullable(),
  });

const decisionOption = z.object({
  id: z.string(),
  label: z.string(),
  follows: z.string(),
  recommended: z.boolean(),
  danger: z.boolean(),
  declines: z.boolean(),
  effectKind: z.enum(['reply', 'settle_work', 'merge_pr', 'apply_rule', 'stop_work']).nullable(),
  effectSummary: z.string().nullable(),
});

const changeFacts = z.object({
  repo: z.string().nullable(),
  prNumber: z.number().nullable(),
  prUrl: z.string().nullable(),
  prDiffUrl: z.string().nullable(),
  prState: prRegionStateSchema,
  prIsDraft: z.boolean(),
  prChecksStatus: prChecksStatusSchema,
  prMergeable: prMergeableSchema,
  prHeadSha: z.string().nullable(),
  expectedHeadSha: z.string().nullable(),
  shaMatches: z.boolean(),
  doneWhen: z.string().nullable(),
});

const decision = decisionSchema.omit({ captainId: true, options: true }).extend({
  changeFacts: changeFacts.nullable(),
  options: z.array(decisionOption),
});

const relayedInteraction = z.object({
  interactionId: z.string(),
  threadId: z.string(),
  workKey: z.string(),
  workTitle: z.string(),
  title: z.string(),
  adopted: z.boolean(),
  createdAt: z.number(),
});

const event = eventSchema.omit({ captainId: true, payload: true });

const effect = effectSchema.omit({ captainId: true, payload: true, result: true, createdAt: true });

const bridge = z.object({
  id: z.string(),
  threadId: z.string(),
  title: z.string(),
  statusLine: z.string().nullable(),
  demoted: z.boolean(),
  maxCrew: z.number(),
  liveCrewCount: z.number(),
  needsYouCount: z.number(),
  viewerRole: z.enum(['captain', 'crew', 'other']),
  viewerWorkKey: z.string().nullable(),
  sharedModel: z.string().nullable(),
  items: z.array(workItem),
  decisions: z.array(decision),
  interactions: z.array(relayedInteraction),
  interactionsError: z.string().nullable(),
  recentEvents: z.array(event),
  recentEffects: z.array(effect),
  rulesCaptain: z.string(),
  rulesCrew: z.string(),
  rulesRevision: z.number(),
  memory: z.string(),
  memoryRevision: z.number(),
  memoryMaxChars: z.number(),
});

export type ProviderBadge = z.infer<typeof providerBadge>;
export type WorkItemView = z.infer<typeof workItem>;
export type ChangeFactsView = z.infer<typeof changeFacts>;
export type DecisionOptionView = z.infer<typeof decisionOption>;
export type DecisionView = z.infer<typeof decision>;
export type RelayedInteractionView = z.infer<typeof relayedInteraction>;
export type EventView = z.infer<typeof event>;
export type EffectView = z.infer<typeof effect>;
export type CaptainBridgeView = z.infer<typeof bridge>;

const outcome = z.object({ ok: z.boolean(), text: z.string() });

export const changedChannel = 'captains-changed';
export const bridgeDirective = 'captain-bridge';

export const rpcContract = defineRpcContract({
  bridgeForThread: {
    input: z.object({ threadId: z.string() }).strict(),
    output: z.object({ bridge: bridge.nullable() }),
  },
  bridgeById: {
    input: z.object({ captainId: z.string(), viewerThreadId: z.string().optional() }).strict(),
    output: z.object({ bridge: bridge.nullable() }),
  },
  promote: {
    input: z.object({ threadId: z.string(), title: z.string().optional() }).strict(),
    output: outcome,
  },
  demote: {
    input: z.object({ captainId: z.string() }).strict(),
    output: outcome,
  },
  answerDecision: {
    input: z.object({
      captainId: z.string(),
      decisionId: z.string(),
      expectedRevision: z.number().int().positive(),
      optionId: z.string(),
      note: z.string().optional(),
    }).strict(),
    output: outcome,
  },
  withdrawDecision: {
    input: z.object({
      captainId: z.string(),
      decisionId: z.string(),
      reason: z.string().optional(),
    }).strict(),
    output: outcome,
  },
  adoptThread: {
    input: z.object({ captainId: z.string(), threadId: z.string() }).strict(),
    output: outcome,
  },
  settleWork: {
    input: z.object({
      captainId: z.string(),
      workKey: z.string(),
      standing: declaredStandingSchema,
    }).strict(),
    output: outcome,
  },
  stopWork: {
    input: z.object({ captainId: z.string(), workKey: z.string() }).strict(),
    output: outcome,
  },
  releaseWork: {
    input: z.object({ captainId: z.string(), workKey: z.string() }).strict(),
    output: outcome,
  },
  saveRules: {
    input: z.object({
      captainId: z.string(),
      expectedRevision: z.number().int().positive(),
      rulesCaptain: z.string(),
      rulesCrew: z.string(),
    }).strict(),
    output: outcome,
  },
  saveMemory: {
    input: z.object({
      captainId: z.string(),
      expectedRevision: z.number().int().positive(),
      memory: z.string(),
    }).strict(),
    output: outcome,
  },
  pollPrs: {
    input: z.object({}).strict(),
    output: outcome,
  },
});
