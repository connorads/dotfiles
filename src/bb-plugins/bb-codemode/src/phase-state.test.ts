import { describe, expect, it } from 'vitest';
import type { CallStatus, CallView, RunStatus, RunView } from '../contracts.ts';
import {
  callToSegmentState,
  formatRunCallCount,
  groupCallsByPhase,
  phaseStateFor,
  progressSegmentsFor,
  shouldAutoExpandPhase,
  summarizeCallCounts,
} from './phase-state.ts';

function makeCall(overrides: Partial<CallView> & { seq: number; status: CallStatus }): CallView {
  return {
    id: `call_${overrides.seq}`,
    kind: 'agent',
    durability: 'agent',
    label: `call-${overrides.seq}`,
    phase: null,
    providerId: null,
    model: null,
    reasoningLevel: null,
    threadId: null,
    worktreeBranch: null,
    clampedFull: false,
    breakerTripped: false,
    startedAt: 1000 + overrides.seq,
    finishedAt: overrides.status === 'running' || overrides.status === 'retrying' ? null : 2000 + overrides.seq,
    error: overrides.status === 'failed' ? 'boom' : null,
    ...overrides,
  };
}

function makeRun(overrides: Partial<RunView> & { status: RunStatus }): RunView {
  return {
    id: 'cm_test',
    originThreadId: 'thr_1',
    projectId: 'proj_1',
    environmentId: 'env_1',
    label: 'Test run',
    phase: null,
    backgrounded: false,
    startedAt: 1000,
    updatedAt: 5000,
    finishedAt: overrides.status === 'running' ? null : 5000,
    returnBytes: null,
    spilledPath: null,
    error: overrides.status === 'failed' ? 'Script failed' : null,
    logs: [],
    calls: [],
    ...overrides,
  };
}

describe('phaseStateFor', () => {
  it('keeps an actively running phase active-warn instead of red failed when non-fatal errors occur', () => {
    const calls = [
      makeCall({ seq: 1, status: 'failed', phase: 'wave-1' }),
      makeCall({ seq: 2, status: 'running', phase: 'wave-1' }),
      makeCall({ seq: 3, status: 'succeeded', phase: 'wave-1' }),
    ];
    expect(phaseStateFor(calls, true, 'running', false)).toBe('active-warn');
    expect(phaseStateFor([makeCall({ seq: 1, status: 'running' })], true, 'running', false)).toBe('active');
  });

  it('marks settled phases with handled errors partial in running, succeeded, and stopped runs', () => {
    const calls = [
      makeCall({ seq: 1, status: 'failed', phase: 'wave-1' }),
      makeCall({ seq: 2, status: 'succeeded', phase: 'wave-1' }),
    ];
    expect(phaseStateFor(calls, false, 'running', false)).toBe('partial');
    expect(phaseStateFor(calls, false, 'succeeded', false)).toBe('partial');
    expect(phaseStateFor(calls, false, 'stopped', false)).toBe('partial');
  });

  it('marks only the failing phase red failed when the run itself failed', () => {
    const run = makeRun({
      status: 'failed',
      phase: 'wave-2',
      calls: [
        makeCall({ seq: 1, status: 'failed', phase: 'wave-1', label: 'caught-branch' }),
        makeCall({ seq: 2, status: 'succeeded', phase: 'wave-1' }),
        makeCall({ seq: 3, status: 'failed', phase: 'wave-2', label: 'fatal-branch' }),
      ],
    });
    const groups = groupCallsByPhase(run);
    expect(groups.map((g) => [g.title, g.state])).toEqual([
      ['wave-1', 'partial'],
      ['wave-2', 'failed'],
    ]);
    expect(progressSegmentsFor(run, groups).map((s) => s.state)).toEqual(['partial', 'failed']);
  });

  it('marks an empty failing phase red when the script throws before dispatching calls in that phase', () => {
    const run = makeRun({
      status: 'failed',
      phase: 'synthesise',
      calls: [makeCall({ seq: 1, status: 'succeeded', phase: 'fan-out' })],
    });
    const groups = groupCallsByPhase(run);
    expect(groups.map((g) => [g.title, g.state])).toEqual([
      ['fan-out', 'done'],
      ['synthesise', 'failed'],
    ]);
  });

  it('renders a succeeded run with parallel({ settle: true }) partial failures as partial rather than failed', () => {
    const run = makeRun({
      status: 'succeeded',
      phase: 'fan-out',
      calls: [
        makeCall({ seq: 1, status: 'succeeded', phase: 'fan-out' }),
        makeCall({ seq: 2, status: 'failed', phase: 'fan-out', error: 'BreakerOpen' }),
        makeCall({ seq: 3, status: 'succeeded', phase: 'fan-out' }),
      ],
    });
    const groups = groupCallsByPhase(run);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.state).toBe('partial');
    expect(groups[0]?.counts).toEqual({
      total: 3,
      succeeded: 2,
      failed: 1,
      active: 0,
      unknown: 0,
      cancelled: 0,
    });
    expect(progressSegmentsFor(run, groups)).toEqual([{ key: 'fan-out', state: 'partial' }]);
  });

  it('renders unphased succeeded runs with caught failures using partial segments, and failed runs using failed segments', () => {
    expect(callToSegmentState('failed', 'succeeded')).toBe('partial');
    expect(callToSegmentState('failed', 'running')).toBe('partial');
    expect(callToSegmentState('failed', 'failed')).toBe('failed');

    const unphasedOk = makeRun({
      status: 'succeeded',
      calls: [makeCall({ seq: 1, status: 'failed' }), makeCall({ seq: 2, status: 'succeeded' })],
    });
    const okGroups = groupCallsByPhase(unphasedOk);
    expect(progressSegmentsFor(unphasedOk, okGroups).map((s) => s.state)).toEqual(['partial', 'done']);

    const unphasedFailed = makeRun({
      status: 'failed',
      calls: [makeCall({ seq: 1, status: 'succeeded' }), makeCall({ seq: 2, status: 'failed' })],
    });
    const failGroups = groupCallsByPhase(unphasedFailed);
    expect(progressSegmentsFor(unphasedFailed, failGroups).map((s) => s.state)).toEqual(['done', 'failed']);
  });

  it('buckets large unphased runs into 16 segments preserving partial vs failed distinction', () => {
    const calls = Array.from({ length: 32 }, (_, idx) =>
      makeCall({ seq: idx + 1, status: idx === 0 ? 'failed' : 'succeeded' }),
    );
    const run = makeRun({ status: 'succeeded', calls });
    const segments = progressSegmentsFor(run, groupCallsByPhase(run));
    expect(segments).toHaveLength(16);
    expect(segments[0]?.state).toBe('partial');
    expect(segments.slice(1).every((s) => s.state === 'done')).toBe(true);
  });

  it('formats unified call counts and auto-expand rules consistently', () => {
    const healthy = summarizeCallCounts([makeCall({ seq: 1, status: 'succeeded' }), makeCall({ seq: 2, status: 'succeeded' })]);
    expect(formatRunCallCount(healthy, false)).toBe('2 calls');
    expect(formatRunCallCount(healthy, true)).toBe('2/2 calls');

    const partial = summarizeCallCounts([makeCall({ seq: 1, status: 'succeeded' }), makeCall({ seq: 2, status: 'failed' })]);
    expect(formatRunCallCount(partial, false)).toBe('1/2 calls');

    expect(shouldAutoExpandPhase('active')).toBe(true);
    expect(shouldAutoExpandPhase('active-warn')).toBe(true);
    expect(shouldAutoExpandPhase('partial')).toBe(true);
    expect(shouldAutoExpandPhase('failed')).toBe(true);
    expect(shouldAutoExpandPhase('unknown')).toBe(true);
    expect(shouldAutoExpandPhase('done')).toBe(false);
    expect(shouldAutoExpandPhase('cancelled')).toBe(false);
    expect(shouldAutoExpandPhase('upcoming')).toBe(false);
  });
});
