import type { CallStatus, CallView, RunStatus, RunView } from '../contracts.ts';

export type PhaseState =
  | 'done'
  | 'active'
  | 'active-warn'
  | 'partial'
  | 'failed'
  | 'unknown'
  | 'cancelled'
  | 'upcoming';

export interface CallCounts {
  readonly total: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly active: number;
  readonly unknown: number;
  readonly cancelled: number;
}

export interface PhaseGroup {
  readonly key: string;
  readonly title: string | null;
  readonly calls: ReadonlyArray<CallView>;
  readonly state: PhaseState;
  readonly counts: CallCounts;
  readonly isFailingPhase: boolean;
}

export interface ProgressSegment {
  readonly key: string;
  readonly state: PhaseState;
}

export const MAX_PROGRESS_SEGMENTS = 16;

export function summarizeCallCounts(calls: ReadonlyArray<CallView>): CallCounts {
  let succeeded = 0;
  let failed = 0;
  let active = 0;
  let unknown = 0;
  let cancelled = 0;

  for (const call of calls) {
    switch (call.status) {
      case 'succeeded':
        succeeded += 1;
        break;
      case 'failed':
        failed += 1;
        break;
      case 'running':
      case 'retrying':
        active += 1;
        break;
      case 'unknown':
        unknown += 1;
        break;
      case 'cancelled':
        cancelled += 1;
        break;
    }
  }

  return {
    total: calls.length,
    succeeded,
    failed,
    active,
    unknown,
    cancelled,
  };
}

/**
 * Pure, heuristic-free phase state precedence.
 * Live phases stay active (pulsing amber when non-fatal errors occurred) rather than freezing red.
 * Settled phases with non-fatal failures show amber `partial`; red `failed` is reserved for failed runs.
 */
export function phaseStateFor(
  calls: ReadonlyArray<CallView>,
  isActivePhase: boolean,
  runStatus: RunStatus,
  isFailingPhase = runStatus === 'failed',
): PhaseState {
  const runSettled = runStatus !== 'running';
  const hasFailed = calls.some((c) => c.status === 'failed');
  const hasUnknown = calls.some((c) => c.status === 'unknown');
  const hasLive = calls.some((c) => c.status === 'running' || c.status === 'retrying');

  if (!runSettled && (hasLive || isActivePhase)) {
    return hasFailed || hasUnknown ? 'active-warn' : 'active';
  }
  if (hasUnknown) {
    return 'unknown';
  }
  if (hasFailed) {
    return runStatus === 'failed' && isFailingPhase ? 'failed' : 'partial';
  }
  if (calls.some((c) => c.status === 'cancelled')) {
    return 'cancelled';
  }
  if (calls.length > 0 && calls.every((c) => c.status === 'succeeded')) {
    return 'done';
  }
  if (runSettled) {
    if (runStatus === 'succeeded') return calls.length === 0 ? 'done' : 'cancelled';
    if (runStatus === 'failed') return isFailingPhase ? 'failed' : calls.length === 0 ? 'done' : 'cancelled';
    if (runStatus === 'stopped' || runStatus === 'interrupted') return 'cancelled';
  }
  return 'upcoming';
}

export function groupCallsByPhase(run: RunView): ReadonlyArray<PhaseGroup> {
  const sorted = [...run.calls].sort((a, b) => a.seq - b.seq);
  const order: Array<string | null> = [];
  const buckets = new Map<string | null, CallView[]>();

  for (const call of sorted) {
    const key = call.phase && call.phase.trim().length > 0 ? call.phase.trim() : null;
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
      order.push(key);
    }
    list.push(call);
  }

  const activeName = run.phase && run.phase.trim().length > 0 ? run.phase.trim() : null;
  if (activeName !== null && !buckets.has(activeName)) {
    buckets.set(activeName, []);
    order.push(activeName);
  }

  const hasNamedPhase = order.some((key) => key !== null);
  const hasActivePhaseMatch = activeName !== null && buckets.has(activeName);

  return order.map((key, idx) => {
    const calls = buckets.get(key) ?? [];
    const isActivePhase = key !== null && activeName === key;
    const isFailingPhase =
      run.status === 'failed' && (isActivePhase || (!hasActivePhaseMatch && idx === order.length - 1));
    return {
      key: key ?? `__unphased_${idx}`,
      title: key ?? (hasNamedPhase ? 'Other' : null),
      calls,
      state: phaseStateFor(calls, isActivePhase, run.status, isFailingPhase),
      counts: summarizeCallCounts(calls),
      isFailingPhase,
    };
  });
}

export function callToSegmentState(status: CallStatus, runStatus: RunStatus): PhaseState {
  const runSettled = runStatus !== 'running';
  if (status === 'failed') return runStatus === 'failed' ? 'failed' : 'partial';
  if (status === 'unknown') return 'unknown';
  if (status === 'cancelled') return 'cancelled';
  if (status === 'succeeded') return 'done';
  return runSettled ? 'cancelled' : 'active';
}

export function progressSegmentsFor(
  run: RunView,
  groups: ReadonlyArray<PhaseGroup>,
): ReadonlyArray<ProgressSegment> {
  if (groups.length > 1 || (groups.length === 1 && groups[0]!.title !== null)) {
    return groups.map((group) => ({ key: group.key, state: group.state }));
  }
  const calls = groups[0]?.calls ?? [];
  if (calls.length === 0) {
    const state: PhaseState =
      run.status === 'failed'
        ? 'failed'
        : run.status === 'running'
          ? 'active'
          : run.status === 'succeeded'
            ? 'done'
            : 'cancelled';
    return [{ key: 'run', state }];
  }
  if (calls.length <= MAX_PROGRESS_SEGMENTS) {
    return calls.map((call) => ({ key: call.id, state: callToSegmentState(call.status, run.status) }));
  }
  // Bucket large unphased call lists evenly so late calls are never dropped.
  const segments: Array<ProgressSegment> = [];
  for (let i = 0; i < MAX_PROGRESS_SEGMENTS; i += 1) {
    const start = Math.floor((i * calls.length) / MAX_PROGRESS_SEGMENTS);
    const end = Math.floor(((i + 1) * calls.length) / MAX_PROGRESS_SEGMENTS);
    const slice = calls.slice(start, Math.max(start + 1, end));
    segments.push({
      key: `bucket_${i}`,
      state: phaseStateFor(slice, false, run.status, run.status === 'failed'),
    });
  }
  return segments;
}

export function shouldAutoExpandPhase(state: PhaseState): boolean {
  return (
    state === 'active' ||
    state === 'active-warn' ||
    state === 'failed' ||
    state === 'partial' ||
    state === 'unknown'
  );
}

export function formatRunCallCount(counts: CallCounts, isRunning: boolean): string {
  if (counts.total === 0) return '';
  if (isRunning || counts.failed > 0) {
    return `${counts.succeeded}/${counts.total} ${counts.total === 1 ? 'call' : 'calls'}`;
  }
  return `${counts.total} ${counts.total === 1 ? 'call' : 'calls'}`;
}
