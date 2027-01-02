import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';

const providerBadge = z.object({
  id: z.string(),
  name: z.string(),
  logoUrl: z.string().nullable(),
  glyph: z.string().nullable(),
});

const workItem = z.object({
  key: z.string(),
  title: z.string(),
  doneWhen: z.string(),
  isolation: z.enum(['worktree', 'reuse', 'adopted']),
  baseBranch: z.string().nullable(),
  threadId: z.string().nullable(),
  threadState: z.enum(['unspawned', 'spawning', 'active', 'idle', 'failed', 'gone']),
  workState: z.enum(['open', 'reported', 'settled', 'dropped']),
  standing: z.enum(['needs', 'failed', 'working', 'waiting', 'ready', 'idle', 'resolved']),
  bucket: z.enum(['attention', 'in_progress', 'done']),
  needsYou: z.boolean(),
  quietMs: z.number().nullable(),
  lastSummary: z.string().nullable(),
  proof: z.string().nullable(),
  lastError: z.string().nullable(),
  reviewRounds: z.number(),
  prState: z.enum(['none', 'watching', 'merged', 'closed']),
  prUrl: z.string().nullable(),
  prNumber: z.number().nullable(),
  prHeadSha: z.string().nullable(),
  prIsDraft: z.boolean(),
  prChecksStatus: z.enum(['unknown', 'pending', 'passing', 'failing']),
  prMergeable: z.enum(['unknown', 'mergeable', 'conflicting']),
  provider: providerBadge.nullable(),
  model: z.string().nullable(),
  reasoning: z.string().nullable(),
  account: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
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
  prState: z.enum(['none', 'watching', 'merged', 'closed']),
  prIsDraft: z.boolean(),
  prChecksStatus: z.enum(['unknown', 'pending', 'passing', 'failing']),
  prMergeable: z.enum(['unknown', 'mergeable', 'conflicting']),
  prHeadSha: z.string().nullable(),
  expectedHeadSha: z.string().nullable(),
  shaMatches: z.boolean(),
  doneWhen: z.string().nullable(),
});

const decision = z.object({
  id: z.string(),
  revision: z.number(),
  status: z.enum(['open', 'answered', 'withdrawn', 'superseded']),
  author: z.enum(['captain', 'crew', 'host']),
  workKey: z.string().nullable(),
  prUrl: z.string().nullable(),
  title: z.string(),
  summary: z.string(),
  recommendation: z.string().nullable(),
  proof: z.string().nullable(),
  risks: z.string().nullable(),
  changeFacts: changeFacts.nullable(),
  options: z.array(decisionOption),
  answeredOptionId: z.string().nullable(),
  answeredNote: z.string().nullable(),
  answeredAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const relayedInteraction = z.object({
  interactionId: z.string(),
  threadId: z.string(),
  workKey: z.string(),
  workTitle: z.string(),
  kind: z.enum(['approval', 'question', 'plugin', 'other']),
  questionId: z.string().nullable(),
  title: z.string(),
  description: z.string().nullable(),
  options: z.array(z.object({ id: z.string(), label: z.string(), description: z.string().nullable() })),
  allowFreeText: z.boolean(),
  createdAt: z.number(),
});

const goal = z.object({
  id: z.string(),
  key: z.string(),
  kind: z.enum(['metric', 'outcome']),
  title: z.string(),
  baseline: z.number().nullable(),
  currentValue: z.number().nullable(),
  targetValue: z.number().nullable(),
  unit: z.string().nullable(),
  guardrailLabel: z.string().nullable(),
  guardrailMin: z.number().nullable(),
  guardrailMax: z.number().nullable(),
  guardrailValue: z.number().nullable(),
  guardrailBreached: z.boolean(),
  constraints: z.string().nullable(),
  doneWhen: z.string(),
  status: z.enum(['active', 'paused', 'achieved', 'closed']),
  updatedAt: z.number(),
});

const event = z.object({
  seq: z.number(),
  kind: z.string(),
  workKey: z.string().nullable(),
  urgent: z.boolean(),
  summary: z.string(),
  at: z.number(),
});

const effect = z.object({
  id: z.string(),
  decisionId: z.string().nullable(),
  workKey: z.string().nullable(),
  kind: z.string(),
  state: z.enum(['intended', 'executing', 'succeeded', 'failed', 'unknown']),
  error: z.string().nullable(),
  updatedAt: z.number(),
});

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
  goals: z.array(goal),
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
export type GoalView = z.infer<typeof goal>;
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
  answerInteraction: {
    input: z.object({
      captainId: z.string(),
      threadId: z.string(),
      interactionId: z.string(),
      kind: z.enum(['approval', 'question', 'plugin', 'other']).optional(),
      questionId: z.string().nullable().optional(),
      optionId: z.string().optional(),
      text: z.string().optional(),
      approve: z.boolean().optional(),
    }).strict(),
    output: outcome,
  },
  adoptThread: {
    input: z.object({ captainId: z.string(), threadId: z.string() }).strict(),
    output: outcome,
  },
  goalAction: {
    input: z.object({
      captainId: z.string(),
      op: z.enum(['create', 'measure', 'pause', 'resume', 'close']),
      goalKey: z.string(),
      goalKind: z.enum(['metric', 'outcome']).optional(),
      title: z.string().optional(),
      doneWhen: z.string().optional(),
      baseline: z.number().optional(),
      targetValue: z.number().optional(),
      currentValue: z.number().optional(),
      unit: z.string().optional(),
      constraints: z.string().optional(),
    }).strict(),
    output: outcome,
  },
  settleWork: {
    input: z.object({
      captainId: z.string(),
      workKey: z.string(),
      standing: z.enum(['ready', 'waiting', 'idle', 'resolved']),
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
