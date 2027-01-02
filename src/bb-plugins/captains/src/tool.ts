import { z } from 'zod';

const crewDecisionOptionInput = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(80),
  follows: z.string().min(1).max(200),
  recommended: z.boolean().optional(),
  danger: z.boolean().optional(),
  declines: z.boolean().optional(),
  effect: z.object({ kind: z.literal('reply') }).optional(),
});

const decisionOptionInput = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(80),
  follows: z.string().min(1).max(200),
  recommended: z.boolean().optional(),
  danger: z.boolean().optional(),
  declines: z.boolean().optional(),
  effect: z
    .discriminatedUnion('kind', [
      z.object({ kind: z.literal('reply') }),
      z.object({
        kind: z.literal('settle_work'),
        workKey: z.string().min(1),
        standing: z.enum(['ready', 'waiting', 'idle', 'resolved']),
      }),
      z.object({ kind: z.literal('merge_pr'), workKey: z.string().min(1), prUrl: z.string().url() }),
      z.object({ kind: z.literal('stop_work'), workKey: z.string().min(1) }),
    ])
    .optional(),
});

/**
 * Single Captain tool schema (works immediately on mid-session promotion without waiting for session rebuild).
 * Intentionally omits any `wait` or `poll` parameter: Captains are non-blocking by construction.
 */
export const captainToolSchema = z.object({
  action: z.enum([
    'promote',
    'status',
    'dispatch',
    'send',
    'stop',
    'settle',
    'adopt',
    'release',
    'read',
    'decide',
    'withdraw_decision',
    'goal',
    'memory',
    'propose_rule',
    'demote',
  ]),
  title: z.string().max(160).optional().describe('promote/dispatch/decide/goal: short human-readable title.'),
  statusLine: z.string().max(64).optional().describe('status: short standalone status line (<=48 chars) shown on the bridge.'),
  workKey: z.string().max(64).optional().describe('dispatch/send/stop/settle/release/read/decide: unique lowercase work item key (idempotency key).'),
  doneWhen: z.string().max(500).optional().describe('dispatch/goal: concrete verifiable completion criteria.'),
  prompt: z.string().max(16_000).optional().describe('dispatch/send: clear brief or follow-up message for the crew thread.'),
  isolation: z.enum(['worktree', 'reuse']).optional().describe('dispatch: "worktree" (default for code edits) or "reuse" (read-only/shared checkout).'),
  baseBranch: z.string().max(120).optional().describe('dispatch: base branch name when isolation is "worktree".'),
  provider: z.string().max(64).optional().describe('dispatch: BB provider id (defaults to Captain provider).'),
  model: z.string().max(120).optional().describe('dispatch: model id for the chosen provider.'),
  standing: z.enum(['ready', 'waiting', 'idle', 'resolved']).optional().describe('settle: standing to record for the work item.'),
  threadId: z.string().max(80).optional().describe('adopt: existing BB thread id to bring under this Captain.'),
  decisionId: z.string().max(80).optional().describe('decide (revise)/withdraw_decision: existing decision id.'),
  summary: z.string().max(4000).optional().describe('decide/settle: concise summary or context.'),
  recommendation: z.string().max(400).optional().describe('decide: one-sentence recommended option and why.'),
  proof: z.string().max(4000).optional().describe('decide: concrete verification output, test results, or paths.'),
  risks: z.string().max(2000).optional().describe('decide: material risks or unknowns.'),
  prUrl: z.string().url().optional().describe('decide/settle: linked GitHub pull request URL.'),
  options: z.array(decisionOptionInput).min(1).max(6).optional().describe('decide: structured choices shown on the Decision Card.'),
  goalOp: z.enum(['create', 'measure', 'pause', 'resume', 'close']).optional().describe('goal: operation.'),
  goalKey: z.string().max(64).optional().describe('goal: unique lowercase key for the goal.'),
  goalKind: z.enum(['metric', 'outcome']).optional().describe('goal create: metric or outcome.'),
  baseline: z.number().optional().describe('goal create: starting metric number.'),
  targetValue: z.number().optional().describe('goal create: target metric number.'),
  currentValue: z.number().optional().describe('goal create/measure: latest observed metric number.'),
  unit: z.string().max(24).optional().describe('goal create: unit label such as "%" or "ms".'),
  guardrailLabel: z.string().max(80).optional().describe('goal create: name of secondary guardrail metric.'),
  guardrailMin: z.number().optional().describe('goal create: minimum allowed guardrail value.'),
  guardrailMax: z.number().optional().describe('goal create: maximum allowed guardrail value.'),
  guardrailValue: z.number().optional().describe('goal create/measure: current guardrail reading.'),
  constraints: z.string().max(512).optional().describe('goal create: hard constraints in <=512 chars.'),
  memoryOp: z.enum(['read', 'remember', 'edit']).optional().describe('memory: read, append line, or exact-once edit.'),
  line: z.string().max(1000).optional().describe('memory remember: single durable fact to append.'),
  oldText: z.string().max(2000).optional().describe('memory edit: exact unique substring to replace.'),
  newText: z.string().max(2000).optional().describe('memory edit: replacement text (empty deletes oldText).'),
  ruleTarget: z.enum(['captain', 'crew']).optional().describe('propose_rule: whether to update CAPTAIN.md or CREW.md.'),
  ruleContent: z.string().max(16_000).optional().describe('propose_rule: proposed full rules text (sent to user as a Decision Card).'),
});

export type CaptainToolInput = z.infer<typeof captainToolSchema>;

export const crewReportToolSchema = z.object({
  outcome: z.enum(['done', 'blocked', 'progress', 'pr_opened']),
  summary: z.string().min(1).max(4000).describe('Concise outcome, files changed, checks run, and any decisions taken.'),
  proof: z.string().max(4000).optional().describe('Concrete verification evidence (command results, test counts, artefact paths).'),
  prUrl: z.string().url().optional().describe('GitHub PR URL opened or updated by this thread (starts automatic injection-safe PR watching).'),
  needsDecision: z
    .object({
      title: z.string().min(1).max(160),
      summary: z.string().min(1).max(2000),
      recommendation: z.string().max(400).optional(),
      options: z.array(crewDecisionOptionInput).min(1).max(5),
    })
    .optional()
    .describe('Optional structured human decision request surfaced directly on the Captain Bridge.'),
});

export type CrewReportToolInput = z.infer<typeof crewReportToolSchema>;

export const crewMemoryToolSchema = z.object({
  op: z.enum(['read', 'remember', 'edit']),
  line: z.string().max(1000).optional(),
  oldText: z.string().max(2000).optional(),
  newText: z.string().max(2000).optional(),
});

export type CrewMemoryToolInput = z.infer<typeof crewMemoryToolSchema>;
