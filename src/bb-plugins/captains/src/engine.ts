import {
  QUIET_THRESHOLD_MS,
  type Captain,
  type CaptainEvent,
  type Decision,
  type DecisionOption,
  type WorkItem,
} from './domain.ts';

/**
 * Computes the next persisted wake deadline when an event is appended.
 * - Urgent events set wakeDueAt = now so the entire backlog up to the latest seq flushes in order.
 * - The first routine event opens a window of settleMs, capped at maxHoldMs; later siblings join it.
 */
export function computeWakeDueAt(params: {
  readonly currentDueAt: number | null;
  readonly settleMs: number;
  readonly maxHoldMs: number;
  readonly urgent: boolean;
  readonly hasActiveSiblings: boolean;
  readonly now: number;
}): number {
  if (params.urgent || !params.hasActiveSiblings) {
    return params.now;
  }
  return params.currentDueAt ?? params.now + Math.min(params.settleMs, params.maxHoldMs);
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
  captain: Pick<Captain, 'demotedAt' | 'wakeCursor' | 'wakeDueAt'>,
  undelivered: readonly CaptainEvent[],
  now: number,
): WakeFlushPlan {
  if (captain.demotedAt !== null) return { shouldFlush: false, upToSeq: null, events: [] };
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

/** Finds active crew threads that have been quiet past QUIET_THRESHOLD_MS without a recent quiet notice. */
export function findNewlyQuietCrew(items: readonly WorkItem[], now: number): readonly WorkItem[] {
  return items.filter(item => {
    if (item.workState === 'dropped' || item.threadState !== 'active' || item.lastActiveAt === null) return false;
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
