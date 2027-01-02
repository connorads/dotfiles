export type CaptainId = string;
export type ThreadId = string;
export type WorkKey = string;
export type DecisionId = string;
export type GoalId = string;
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

export type ThreadRegionState = 'unspawned' | 'spawning' | 'active' | 'idle' | 'failed' | 'gone';
export type WorkRegionState = 'open' | 'reported' | 'settled' | 'dropped';
export type PrRegionState = 'none' | 'watching' | 'merged' | 'closed';
export type DeclaredStanding = 'ready' | 'waiting' | 'idle' | 'resolved' | null;
export type WorkIsolation = 'worktree' | 'reuse' | 'adopted';

export interface WorkItem {
  readonly captainId: CaptainId;
  readonly key: WorkKey;
  readonly title: string;
  readonly doneWhen: string;
  readonly brief: string;
  readonly isolation: WorkIsolation;
  readonly baseBranch: string | null;
  readonly providerId: string | null;
  readonly model: string | null;

  // Region 1: BB thread runtime truth
  readonly threadId: ThreadId | null;
  readonly threadState: ThreadRegionState;
  readonly lastActiveAt: number | null;
  readonly lastError: string | null;
  readonly quietNotifiedAt: number | null;

  // Region 2: Work lifecycle
  readonly workState: WorkRegionState;
  readonly declaredStanding: DeclaredStanding;
  readonly lastSummary: string | null;
  readonly proof: string | null;
  readonly reviewRounds: number;
  readonly settledAt: number | null;

  // Region 3: Pull request watch (independent of work settle)
  readonly prState: PrRegionState;
  readonly prUrl: string | null;
  readonly prNumber: number | null;
  readonly prIsDraft: boolean;
  readonly prHeadSha: string | null;
  readonly prChecksStatus: 'unknown' | 'pending' | 'passing' | 'failing';
  readonly prMergeable: 'unknown' | 'mergeable' | 'conflicting';
  readonly prCiWakes: number;
  readonly prReviewWakes: number;
  readonly prLastCommentAt: string | null;
  readonly prConsecutiveMisses: number;

  readonly createdAt: number;
  readonly updatedAt: number;
}

/** Internal 7-state taxonomy (pi-roam precedence + Capy separate needsYou flag). */
export type InternalStanding = 'needs' | 'failed' | 'working' | 'waiting' | 'ready' | 'idle' | 'resolved';

/** Calm 3-bucket presentation for the Captain Bridge panel. */
export type BridgeBucket = 'attention' | 'in_progress' | 'done';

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

export type DecisionEffect =
  | { readonly kind: 'reply' }
  | { readonly kind: 'settle_work'; readonly workKey: WorkKey; readonly standing: 'ready' | 'waiting' | 'idle' | 'resolved' }
  | { readonly kind: 'merge_pr'; readonly workKey: WorkKey; readonly prUrl: string; readonly expectedHeadSha?: string }
  | { readonly kind: 'apply_rule'; readonly target: 'captain' | 'crew'; readonly content: string; readonly expectedRevision?: number }
  | { readonly kind: 'stop_work'; readonly workKey: WorkKey };

export interface DecisionOption {
  readonly id: string;
  readonly label: string;
  readonly follows: string;
  readonly recommended?: boolean;
  readonly danger?: boolean;
  readonly declines?: boolean;
  readonly effect?: DecisionEffect;
}

export type DecisionStatus = 'open' | 'answered' | 'withdrawn' | 'superseded';
export type DecisionAuthor = 'captain' | 'crew' | 'host';

export interface Decision {
  readonly id: DecisionId;
  readonly captainId: CaptainId;
  readonly revision: number;
  readonly status: DecisionStatus;
  readonly author: DecisionAuthor;
  readonly workKey: WorkKey | null;
  readonly prUrl: string | null;
  readonly title: string;
  readonly summary: string;
  readonly recommendation: string | null;
  readonly proof: string | null;
  readonly risks: string | null;
  readonly options: readonly DecisionOption[];
  readonly answeredOptionId: string | null;
  readonly answeredNote: string | null;
  readonly answeredAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/* ----------------------------------- Goals ----------------------------------- */

export type GoalKind = 'metric' | 'outcome';
export type GoalStatus = 'active' | 'paused' | 'achieved' | 'closed';

export interface Goal {
  readonly id: GoalId;
  readonly captainId: CaptainId;
  readonly key: string;
  readonly kind: GoalKind;
  readonly title: string;
  readonly baseline: number | null;
  readonly currentValue: number | null;
  readonly targetValue: number | null;
  readonly unit: string | null;
  readonly guardrailLabel: string | null;
  readonly guardrailMin: number | null;
  readonly guardrailMax: number | null;
  readonly guardrailValue: number | null;
  readonly constraints: string | null;
  readonly doneWhen: string;
  readonly status: GoalStatus;
  readonly silentNudges: number;
  readonly measuredNudges: number;
  readonly targetHeldSince: number | null;
  readonly lastNudgeAt: number | null;
  readonly lastMeasuredAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export function isGuardrailBreached(goal: Pick<Goal, 'guardrailValue' | 'guardrailMin' | 'guardrailMax'>): boolean {
  if (goal.guardrailValue === null) return false;
  if (goal.guardrailMin !== null && goal.guardrailValue < goal.guardrailMin) return true;
  if (goal.guardrailMax !== null && goal.guardrailValue > goal.guardrailMax) return true;
  return false;
}

export function isMetricTargetMet(goal: Pick<Goal, 'kind' | 'baseline' | 'currentValue' | 'targetValue'>): boolean {
  if (goal.kind !== 'metric' || goal.currentValue === null || goal.targetValue === null) return false;
  if (goal.baseline !== null && goal.targetValue < goal.baseline) {
    return goal.currentValue <= goal.targetValue;
  }
  return goal.currentValue >= goal.targetValue;
}

/* ----------------------------- Events & Effects ------------------------------ */

export type CaptainEventKind =
  | 'promoted'
  | 'demoted'
  | 'work_dispatched'
  | 'work_adopted'
  | 'work_released'
  | 'crew_reported'
  | 'crew_idle'
  | 'crew_failed'
  | 'crew_quiet'
  | 'crew_interaction'
  | 'crew_human_message'
  | 'pr_notice'
  | 'pr_closed'
  | 'decision_opened'
  | 'decision_answered'
  | 'decision_withdrawn'
  | 'goal_nudge'
  | 'effect_unknown';

export interface CaptainEvent {
  readonly seq: number;
  readonly captainId: CaptainId;
  readonly kind: CaptainEventKind;
  readonly workKey: WorkKey | null;
  readonly urgent: boolean;
  readonly summary: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly at: number;
}

export type EffectState = 'intended' | 'executing' | 'succeeded' | 'failed' | 'unknown';

export interface EffectRecord {
  readonly id: EffectId;
  readonly captainId: CaptainId;
  readonly decisionId: DecisionId | null;
  readonly workKey: WorkKey | null;
  readonly kind: string;
  readonly state: EffectState;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly result: Readonly<Record<string, unknown>> | null;
  readonly error: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/* ---------------------------------- Captain ---------------------------------- */

export interface Captain {
  readonly id: CaptainId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly statusLine: string | null;
  readonly settledAt: number | null;
  readonly wakeCursor: number;
  readonly wakeDueAt: number | null;
  readonly wakeInFlightSeq: number | null;
  readonly maxCrew: number;
  readonly settleMs: number;
  readonly maxHoldMs: number;
  readonly rulesCaptain: string;
  readonly rulesCrew: string;
  readonly rulesRevision: number;
  readonly memory: string;
  readonly memoryRevision: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly demotedAt: number | null;
}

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
