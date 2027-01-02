import { z } from 'zod';

export type CaptainId = string;
export type ThreadId = string;
export type WorkKey = string;
export type DecisionId = string;
export type EffectId = string;

export const MEMORY_MAX_CHARS = 12_000;
export const MEMORY_LINE_MAX_CHARS = 1_000;
export const RULES_MAX_CHARS = 16_000;
export const STATUS_LINE_MAX_CHARS = 48;
export const DEFAULT_MAX_CREW = 6;
export const DEFAULT_SETTLE_MS = 5_000;
export const DEFAULT_MAX_HOLD_MS = 30_000;
export const QUIET_THRESHOLD_MS = 10 * 60_000;
export const REVIEW_ROUND_CAP = 2;
export const PR_CI_WAKE_CAP = 5;
export const PR_REVIEW_WAKE_CAP = 20;

const WORK_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function parseWorkKey(raw: string): { ok: true; value: WorkKey } | { ok: false; error: string } {
  const trimmed = raw.trim().toLowerCase();
  if (!WORK_KEY_PATTERN.test(trimmed)) {
    return {
      ok: false,
      error: 'Work key must be 1-64 lowercase letters, digits, dots, underscores, or hyphens starting with a letter or digit.',
    };
  }
  return { ok: true, value: trimmed };
}

export function cleanStatusLine(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.length > STATUS_LINE_MAX_CHARS ? `${cleaned.slice(0, STATUS_LINE_MAX_CHARS - 1)}…` : cleaned;
}

function isDisallowedControlOrBidi(code: number): boolean {
  return (
    (code >= 0x0000 && code <= 0x0008)
    || code === 0x000b
    || code === 0x000c
    || (code >= 0x000e && code <= 0x001f)
    || code === 0x007f
    || (code >= 0x200b && code <= 0x200f)
    || (code >= 0x202a && code <= 0x202e)
    || (code >= 0x2066 && code <= 0x2069)
    || code === 0xfeff
  );
}

/** Strips invisible bidi/control characters from stored memory text (pi-roam defence). */
export function sanitisePlainText(raw: string): string {
  let out = '';
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    if (!isDisallowedControlOrBidi(code)) out += ch;
  }
  return out.trim();
}

/* ----------------------------- Orthogonal regions ----------------------------- */

export const threadRegionStateSchema = z.enum(['unspawned', 'spawning', 'active', 'idle', 'failed', 'gone']);
export const workRegionStateSchema = z.enum(['open', 'reported', 'settled', 'dropped']);
export const prRegionStateSchema = z.enum(['none', 'watching', 'merged', 'closed']);
export const declaredStandingSchema = z.enum(['ready', 'waiting', 'idle', 'resolved']);
export const workIsolationSchema = z.enum(['worktree', 'reuse', 'adopted']);
export const prChecksStatusSchema = z.enum(['unknown', 'pending', 'passing', 'failing']);
export const prMergeableSchema = z.enum(['unknown', 'mergeable', 'conflicting']);

export type ThreadRegionState = z.infer<typeof threadRegionStateSchema>;
export type WorkRegionState = z.infer<typeof workRegionStateSchema>;
export type PrRegionState = z.infer<typeof prRegionStateSchema>;
export type DeclaredStanding = z.infer<typeof declaredStandingSchema> | null;
export type WorkIsolation = z.infer<typeof workIsolationSchema>;

export const workItemSchema = z.object({
  captainId: z.string(),
  key: z.string(),
  title: z.string(),
  doneWhen: z.string(),
  brief: z.string(),
  isolation: workIsolationSchema,
  baseBranch: z.string().nullable(),
  providerId: z.string().nullable(),
  model: z.string().nullable(),

  // Region 1: BB thread runtime truth
  threadId: z.string().nullable(),
  threadState: threadRegionStateSchema,
  lastActiveAt: z.number().nullable(),
  lastError: z.string().nullable(),
  quietNotifiedAt: z.number().nullable(),

  // Region 2: Work lifecycle
  workState: workRegionStateSchema,
  declaredStanding: declaredStandingSchema.nullable(),
  lastSummary: z.string().nullable(),
  proof: z.string().nullable(),
  reviewRounds: z.number(),
  settledAt: z.number().nullable(),

  // Region 3: Pull request watch (independent of work settle)
  prState: prRegionStateSchema,
  prUrl: z.string().nullable(),
  prNumber: z.number().nullable(),
  prIsDraft: z.boolean(),
  prHeadSha: z.string().nullable(),
  prChecksStatus: prChecksStatusSchema,
  prMergeable: prMergeableSchema,
  prCiWakes: z.number(),
  prLastCommentAt: z.string().nullable(),
  prConsecutiveMisses: z.number(),

  createdAt: z.number(),
  updatedAt: z.number(),
});

export type WorkItem = z.infer<typeof workItemSchema>;

/** Internal 7-state taxonomy (pi-roam precedence + Capy separate needsYou flag). */
export const internalStandingSchema = z.enum(['needs', 'failed', 'working', 'waiting', 'ready', 'idle', 'resolved']);
export type InternalStanding = z.infer<typeof internalStandingSchema>;

/** Calm 3-bucket presentation for the Captain Bridge panel. */
export const bridgeBucketSchema = z.enum(['attention', 'in_progress', 'done']);
export type BridgeBucket = z.infer<typeof bridgeBucketSchema>;

export interface ProjectedStanding {
  readonly standing: InternalStanding;
  readonly bucket: BridgeBucket;
  readonly needsYou: boolean;
  readonly quietMs: number | null;
}

/**
 * Pure projection: runtime facts ALWAYS beat agent declarations.
 * Needs-you is preserved as a separate boolean flag so a thread can be working/waiting AND need you.
 */
export function projectStanding(
  item: WorkItem,
  opts: { readonly hasPendingInteraction: boolean; readonly hasOpenDecision: boolean; readonly now: number },
): ProjectedStanding {
  const needsYou = opts.hasPendingInteraction || opts.hasOpenDecision;
  const quietMs =
    item.threadState === 'active' && item.lastActiveAt !== null && opts.now - item.lastActiveAt >= QUIET_THRESHOLD_MS
      ? opts.now - item.lastActiveAt
      : null;

  let standing: InternalStanding;
  if (item.workState === 'dropped' || item.declaredStanding === 'resolved' || (item.threadState === 'gone' && item.workState === 'settled')) {
    standing = 'resolved';
  } else if (needsYou) {
    standing = 'needs';
  } else if (item.threadState === 'failed') {
    standing = 'failed';
  } else if (item.threadState === 'active' || item.threadState === 'spawning') {
    standing = 'working';
  } else if (item.declaredStanding === 'waiting') {
    standing = 'waiting';
  } else if (
    item.declaredStanding === 'ready' ||
    (item.prState === 'watching' && !item.prIsDraft && item.workState !== 'settled')
  ) {
    standing = 'ready';
  } else if (item.workState === 'settled') {
    standing = 'resolved';
  } else {
    standing = 'idle';
  }

  let bucket: BridgeBucket;
  if (needsYou || standing === 'failed') {
    bucket = 'attention';
  } else if (standing === 'working' || standing === 'waiting') {
    bucket = 'in_progress';
  } else {
    bucket = 'done';
  }

  return { standing, bucket, needsYou, quietMs };
}

/* --------------------------------- Decisions --------------------------------- */

export const decisionEffectSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('reply') }),
  z.object({ kind: z.literal('settle_work'), workKey: z.string(), standing: declaredStandingSchema }),
  z.object({ kind: z.literal('merge_pr'), workKey: z.string(), prUrl: z.string(), expectedHeadSha: z.string().optional() }),
  z.object({ kind: z.literal('apply_rule'), target: z.enum(['captain', 'crew']), content: z.string(), expectedRevision: z.number().optional() }),
  z.object({ kind: z.literal('stop_work'), workKey: z.string() }),
]);

export const decisionOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  follows: z.string(),
  recommended: z.boolean().optional(),
  danger: z.boolean().optional(),
  declines: z.boolean().optional(),
  effect: decisionEffectSchema.optional(),
});

export const decisionStatusSchema = z.enum(['open', 'answered', 'withdrawn', 'superseded']);
export const decisionAuthorSchema = z.enum(['captain', 'crew', 'host']);

export const decisionSchema = z.object({
  id: z.string(),
  captainId: z.string(),
  revision: z.number(),
  status: decisionStatusSchema,
  author: decisionAuthorSchema,
  workKey: z.string().nullable(),
  prUrl: z.string().nullable(),
  title: z.string(),
  summary: z.string(),
  recommendation: z.string().nullable(),
  proof: z.string().nullable(),
  risks: z.string().nullable(),
  options: z.array(decisionOptionSchema),
  answeredOptionId: z.string().nullable(),
  answeredNote: z.string().nullable(),
  answeredAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export type DecisionEffect = z.infer<typeof decisionEffectSchema>;
export type DecisionOption = z.infer<typeof decisionOptionSchema>;
export type DecisionStatus = z.infer<typeof decisionStatusSchema>;
export type DecisionAuthor = z.infer<typeof decisionAuthorSchema>;
export type Decision = z.infer<typeof decisionSchema>;

/* ----------------------------- Events & Effects ------------------------------ */

export const eventKindSchema = z.enum([
  'promoted',
  'demoted',
  'work_dispatched',
  'work_adopted',
  'work_released',
  'crew_reported',
  'crew_idle',
  'crew_failed',
  'crew_quiet',
  'crew_interaction',
  'crew_human_message',
  'pr_notice',
  'pr_closed',
  'decision_opened',
  'decision_answered',
  'decision_withdrawn',
  'goal_nudge',
  'effect_unknown',
]);

export const eventSchema = z.object({
  seq: z.number(),
  captainId: z.string(),
  kind: eventKindSchema,
  workKey: z.string().nullable(),
  urgent: z.boolean(),
  summary: z.string(),
  payload: z.record(z.string(), z.unknown()),
  at: z.number(),
});

export const effectStateSchema = z.enum(['intended', 'executing', 'succeeded', 'failed', 'unknown']);

export const effectSchema = z.object({
  id: z.string(),
  captainId: z.string(),
  decisionId: z.string().nullable(),
  workKey: z.string().nullable(),
  kind: z.string(),
  state: effectStateSchema,
  payload: z.record(z.string(), z.unknown()),
  result: z.record(z.string(), z.unknown()).nullable(),
  error: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export type CaptainEventKind = z.infer<typeof eventKindSchema>;
export type CaptainEvent = z.infer<typeof eventSchema>;
export type EffectState = z.infer<typeof effectStateSchema>;
export type EffectRecord = z.infer<typeof effectSchema>;

/* ---------------------------------- Captain ---------------------------------- */

export const captainSchema = z.object({
  id: z.string(),
  threadId: z.string(),
  title: z.string(),
  statusLine: z.string().nullable(),
  wakeCursor: z.number(),
  wakeDueAt: z.number().nullable(),
  maxCrew: z.number(),
  settleMs: z.number(),
  maxHoldMs: z.number(),
  rulesCaptain: z.string(),
  rulesCrew: z.string(),
  rulesRevision: z.number(),
  memory: z.string(),
  memoryRevision: z.number(),
  createdAt: z.number(),
  updatedAt: z.number(),
  demotedAt: z.number().nullable(),
});

export type Captain = z.infer<typeof captainSchema>;

/* ------------------------------ Memory helpers ------------------------------- */

export type MemoryEditOutcome =
  | { readonly ok: true; readonly next: string }
  | { readonly ok: false; readonly error: string };

export function appendMemoryLine(current: string, rawLine: string): MemoryEditOutcome {
  const line = sanitisePlainText(rawLine).replace(/\r?\n/g, ' ');
  if (!line) return { ok: false, error: 'Memory line cannot be empty.' };
  if (line.length > MEMORY_LINE_MAX_CHARS) {
    return { ok: false, error: `Memory line exceeds ${MEMORY_LINE_MAX_CHARS} characters (${line.length}).` };
  }
  const formatted = `- ${line}`;
  const next = current.trim() ? `${current.trimEnd()}\n${formatted}` : formatted;
  if (next.length > MEMORY_MAX_CHARS) {
    return {
      ok: false,
      error: `Memory is at its ${MEMORY_MAX_CHARS}-character cap (${current.length} used). Prune obsolete entries with edit_memory first.`,
    };
  }
  return { ok: true, next };
}

/** Exact-once replacement (pi-roam rule). Empty replacement deletes the matched text. */
export function editMemoryExact(current: string, oldText: string, newText: string): MemoryEditOutcome {
  if (!oldText) return { ok: false, error: 'oldText cannot be empty.' };
  const first = current.indexOf(oldText);
  if (first === -1) return { ok: false, error: 'oldText was not found in memory.' };
  if (current.indexOf(oldText, first + oldText.length) !== -1) {
    return { ok: false, error: 'oldText matches more than once; provide a more specific snippet.' };
  }
  const replacement = newText ? sanitisePlainText(newText) : '';
  const rawNext = current.slice(0, first) + replacement + current.slice(first + oldText.length);
  const next = rawNext.replace(/\n{3,}/g, '\n\n').trim();
  if (next.length > MEMORY_MAX_CHARS) {
    return { ok: false, error: `Updated memory exceeds ${MEMORY_MAX_CHARS} characters (${next.length}).` };
  }
  return { ok: true, next };
}
