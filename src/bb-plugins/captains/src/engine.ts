import {
  isGuardrailBreached,
  isMetricTargetMet,
  QUIET_THRESHOLD_MS,
  type Captain,
  type CaptainEvent,
  type Decision,
  type DecisionOption,
  type Goal,
  type WorkItem,
} from './domain.ts';

const HOUR_MS = 3_600_000;
const METRIC_SILENT_CADENCE_MS = 24 * HOUR_MS;
const OUTCOME_SILENT_CADENCE_MS = 72 * HOUR_MS;
const TARGET_HELD_MS = 24 * HOUR_MS;
const MEASURED_STALL_MS = 48 * HOUR_MS;
const MEASURED_NUDGE_COOLDOWN_MS = 48 * HOUR_MS;
const MAX_GOAL_NUDGES = 3;

/**
 * Computes the next persisted wake deadline when an event is appended.
 * - Urgent events set wakeDueAt = now so the entire backlog up to the latest seq flushes in order.
 * - Routine events defer by settleMs, capped at earliestUndeliveredAt + maxHoldMs so siblings coalesce.
 */
export function computeWakeDueAt(params: {
  readonly currentDueAt: number | null;
  readonly earliestUndeliveredAt: number;
  readonly settleMs: number;
  readonly maxHoldMs: number;
  readonly urgent: boolean;
  readonly hasActiveSiblings: boolean;
  readonly now: number;
}): number {
  if (params.urgent || !params.hasActiveSiblings) {
    return params.now;
  }
  const ceiling = params.earliestUndeliveredAt + params.maxHoldMs;
  const candidate = Math.min(params.now + params.settleMs, ceiling);
  if (params.currentDueAt === null) return candidate;
  return Math.min(params.currentDueAt, ceiling);
}

export interface WakeFlushPlan {
  readonly shouldFlush: boolean;
  readonly upToSeq: number | null;
  readonly events: readonly CaptainEvent[];
}

/**
 * Selects the contiguous batch of undelivered events to deliver to a Captain.
 * Never skips earlier events when an urgent event arrives - everything up to the latest seq delivers in order.
 */
export function planWakeFlush(
  captain: Pick<Captain, 'demotedAt' | 'wakeCursor' | 'wakeDueAt' | 'wakeInFlightSeq'>,
  undelivered: readonly CaptainEvent[],
  now: number,
): WakeFlushPlan {
  if (captain.demotedAt !== null) return { shouldFlush: false, upToSeq: null, events: [] };
  if (captain.wakeInFlightSeq !== null) return { shouldFlush: false, upToSeq: null, events: [] };
  const pending = undelivered.filter(e => e.seq > captain.wakeCursor);
  if (pending.length === 0) return { shouldFlush: false, upToSeq: null, events: [] };
  const hasUrgent = pending.some(e => e.urgent);
  const due = captain.wakeDueAt !== null && now >= captain.wakeDueAt;
  if (!hasUrgent && !due) return { shouldFlush: false, upToSeq: null, events: [] };
  const upToSeq = pending[pending.length - 1]!.seq;
  return { shouldFlush: true, upToSeq, events: pending };
}

export interface DecisionAnswerPlan {
  readonly ok: boolean;
  readonly alreadyAnswered?: boolean;
  readonly staleRevision?: boolean;
  readonly error?: string;
  readonly option?: DecisionOption;
}

export function hasDuplicateOptionIds(options: readonly Pick<DecisionOption, 'id'>[]): boolean {
  const seen = new Set<string>();
  for (const opt of options) {
    if (seen.has(opt.id)) return true;
    seen.add(opt.id);
  }
  return false;
}

/** Pure CAS check before answering a Decision Card. */
export function planDecisionAnswer(
  decision: Decision,
  input: { readonly expectedRevision: number; readonly optionId: string },
): DecisionAnswerPlan {
  if (decision.status === 'answered') {
    if (decision.answeredOptionId === input.optionId) {
      return { ok: true, alreadyAnswered: true };
    }
    return { ok: false, alreadyAnswered: true, error: `Decision was already answered with "${decision.answeredOptionId}".` };
  }
  if (decision.status !== 'open') {
    return { ok: false, error: `Decision is ${decision.status} and can no longer be answered.` };
  }
  if (decision.revision !== input.expectedRevision) {
    return {
      ok: false,
      staleRevision: true,
      error: `Decision changed while you were reading (expected rev ${input.expectedRevision}, current rev ${decision.revision}). Review the updated card and pick again.`,
    };
  }
  if (hasDuplicateOptionIds(decision.options)) {
    return { ok: false, error: 'Decision has duplicate option IDs and cannot be safely answered; withdraw and recreate it.' };
  }
  const matches = decision.options.filter(o => o.id === input.optionId);
  if (matches.length !== 1) {
    return { ok: false, error: `Unknown option "${input.optionId}".` };
  }
  return { ok: true, option: matches[0] };
}

export type GoalNudgeAction =
  | { readonly kind: 'silent_nudge'; readonly goal: Goal; readonly reason: string; readonly pauseAfter: boolean }
  | { readonly kind: 'measured_nudge'; readonly goal: Goal; readonly reason: string };

/**
 * Evaluates Capy's two goal nudge families:
 * A) Silent goal (no active crew / open decisions): 24h metric or 72h outcome cadence; auto-pause after 3 unanswered.
 * B) Still-measured metric goal: target held 24h OR short of target with crew idle 48h; max once per 48h, stop after 3 (no pause).
 */
export function evaluateGoalNudges(params: {
  readonly goals: readonly Goal[];
  readonly items: readonly WorkItem[];
  readonly openDecisionsCount: number;
  readonly now: number;
}): readonly GoalNudgeAction[] {
  const hasActiveCrew = params.items.some(i => i.threadState === 'active' || i.threadState === 'spawning');
  if (hasActiveCrew || params.openDecisionsCount > 0) return [];

  const lastCrewActivity = params.items.reduce<number>(
    (acc, item) => Math.max(acc, item.lastActiveAt ?? 0, item.updatedAt),
    0,
  );
  const actions: GoalNudgeAction[] = [];

  for (const goal of params.goals) {
    if (goal.status !== 'active') continue;

    // Family B: metric goal still receiving measurements
    const measuredRecently = goal.lastMeasuredAt !== null && params.now - goal.lastMeasuredAt < METRIC_SILENT_CADENCE_MS;
    if (goal.kind === 'metric' && measuredRecently) {
      if (goal.measuredNudges >= MAX_GOAL_NUDGES) continue;
      if (goal.lastNudgeAt !== null && params.now - goal.lastNudgeAt < MEASURED_NUDGE_COOLDOWN_MS) continue;

      if (isGuardrailBreached(goal)) {
        actions.push({
          kind: 'measured_nudge',
          goal,
          reason: `Guardrail "${goal.guardrailLabel ?? 'guardrail'}" is breached (${goal.guardrailValue}).`,
        });
        continue;
      }
      if (isMetricTargetMet(goal) && goal.targetHeldSince !== null && params.now - goal.targetHeldSince >= TARGET_HELD_MS) {
        actions.push({
          kind: 'measured_nudge',
          goal,
          reason: `Metric target (${goal.targetValue}${goal.unit ?? ''}) has held for 24h; close the goal or raise the target.`,
        });
        continue;
      }
      if (!isMetricTargetMet(goal) && params.now - Math.max(lastCrewActivity, goal.createdAt) >= MEASURED_STALL_MS) {
        actions.push({
          kind: 'measured_nudge',
          goal,
          reason: `Metric goal "${goal.title}" is still short of target (${goal.currentValue} vs ${goal.targetValue}) with no crew activity for 48h.`,
        });
        continue;
      }
      continue;
    }

    // Family A: silent goal
    const cadence = goal.kind === 'metric' ? METRIC_SILENT_CADENCE_MS : OUTCOME_SILENT_CADENCE_MS;
    const reference = Math.max(goal.lastNudgeAt ?? 0, goal.lastMeasuredAt ?? 0, lastCrewActivity, goal.createdAt);
    if (params.now - reference < cadence) continue;
    const nextCount = goal.silentNudges + 1;
    const pauseAfter = nextCount >= MAX_GOAL_NUDGES;
    const reason = isGuardrailBreached(goal)
      ? `Guardrail breached on silent goal "${goal.title}".`
      : isMetricTargetMet(goal)
        ? `Target reached on silent goal "${goal.title}"; confirm closure.`
        : `No crew activity on goal "${goal.title}" for ${Math.round(cadence / HOUR_MS)}h.`;
    actions.push({ kind: 'silent_nudge', goal, reason, pauseAfter });
  }

  return actions;
}

/** Finds active crew threads that have been quiet past QUIET_THRESHOLD_MS without a recent quiet notice. */
export function findNewlyQuietCrew(items: readonly WorkItem[], now: number): readonly WorkItem[] {
  return items.filter(item => {
    if (item.threadState !== 'active' || item.lastActiveAt === null) return false;
    if (now - item.lastActiveAt < QUIET_THRESHOLD_MS) return false;
    if (item.quietNotifiedAt !== null && item.quietNotifiedAt >= item.lastActiveAt) return false;
    return true;
  });
}

/** Counts live crew slots against maxCrew; settled items free their slot once idle. */
export function countLiveCrew(items: readonly WorkItem[]): number {
  return items.filter(i => {
    if (i.workState === 'dropped' || i.threadState === 'gone') return false;
    if (i.workState === 'settled') return i.threadState === 'active' || i.threadState === 'spawning';
    return true;
  }).length;
}
