import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CaptainEvent, CaptainId, Decision, DecisionId, Goal, GoalId, WorkKey } from './domain.ts';
import { computeWakeDueAt, evaluateGoalNudges, planDecisionAnswer, planWakeFlush } from './engine.ts';

const capId = 'cap_aaaaaaaaaaaa' as CaptainId;

describe('wake coalescing and ordering', () => {
  it('holds routine completions when siblings are active up to ceiling, and flushes immediately on urgent', () => {
    const t0 = 100_000;
    const due1 = computeWakeDueAt({
      currentDueAt: null,
      earliestUndeliveredAt: t0,
      settleMs: 5_000,
      maxHoldMs: 30_000,
      urgent: false,
      hasActiveSiblings: true,
      now: t0,
    });
    assert.equal(due1, t0 + 5_000);

    const urgentDue = computeWakeDueAt({
      currentDueAt: due1,
      earliestUndeliveredAt: t0,
      settleMs: 5_000,
      maxHoldMs: 30_000,
      urgent: true,
      hasActiveSiblings: true,
      now: t0 + 2_000,
    });
    assert.equal(urgentDue, t0 + 2_000);
  });

  it('flushes ALL undelivered events in strict seq order when urgent arrives after routine completions', () => {
    const events: CaptainEvent[] = [
      { seq: 1, captainId: capId, kind: 'crew_idle', workKey: 'a' as WorkKey, urgent: false, summary: 'A done', payload: {}, at: 1000 },
      { seq: 2, captainId: capId, kind: 'crew_failed', workKey: 'b' as WorkKey, urgent: true, summary: 'B failed', payload: {}, at: 2000 },
    ];
    const plan = planWakeFlush({ demotedAt: null, wakeCursor: 0, wakeDueAt: 9999, wakeInFlightSeq: null }, events, 2000);
    assert.equal(plan.shouldFlush, true);
    assert.equal(plan.upToSeq, 2);
    assert.deepEqual(plan.events.map(e => e.seq), [1, 2]);
  });
});

describe('planDecisionAnswer CAS', () => {
  const decision: Decision = {
    id: 'dec_111111111111' as DecisionId,
    captainId: capId,
    revision: 2,
    status: 'open',
    author: 'captain',
    workKey: null,
    prUrl: null,
    title: 'Merge PR #42?',
    summary: 'All checks passed',
    recommendation: 'Merge now',
    proof: null,
    risks: null,
    options: [
      { id: 'merge', label: 'Merge', follows: 'Merges #42', recommended: true },
      { id: 'hold', label: 'Hold', follows: 'Keeps open', declines: true },
    ],
    answeredOptionId: null,
    answeredNote: null,
    answeredAt: null,
    createdAt: 1000,
    updatedAt: 2000,
  };

  it('rejects stale revision so human sees updated card before acting', () => {
    const res = planDecisionAnswer(decision, { expectedRevision: 1, optionId: 'merge' });
    assert.equal(res.ok, false);
    assert.equal(res.staleRevision, true);
  });

  it('treats duplicate identical answer as idempotent success', () => {
    const answered: Decision = { ...decision, status: 'answered', answeredOptionId: 'merge' };
    assert.equal(planDecisionAnswer(answered, { expectedRevision: 2, optionId: 'merge' }).ok, true);
    assert.equal(planDecisionAnswer(answered, { expectedRevision: 2, optionId: 'hold' }).ok, false);
  });
});

describe('evaluateGoalNudges', () => {
  const hour = 3_600_000;
  const baseGoal: Goal = {
    id: 'goal_111111111111' as GoalId,
    captainId: capId,
    key: 'latency',
    kind: 'metric',
    title: 'Cut p95 latency under 200ms',
    baseline: 400,
    currentValue: 260,
    targetValue: 200,
    unit: 'ms',
    guardrailLabel: 'Error rate',
    guardrailMin: null,
    guardrailMax: 1,
    guardrailValue: 0.2,
    constraints: null,
    doneWhen: 'p95 <= 200ms',
    status: 'active',
    silentNudges: 0,
    measuredNudges: 0,
    targetHeldSince: null,
    lastNudgeAt: null,
    lastMeasuredAt: null,
    createdAt: 0,
    updatedAt: 0,
  };

  it('suppresses nudges while open decisions exist', () => {
    const actions = evaluateGoalNudges({
      goals: [baseGoal],
      items: [],
      openDecisionsCount: 1,
      now: 30 * hour,
    });
    assert.equal(actions.length, 0);
  });

  it('auto-pauses silent goal on the 3rd unanswered nudge', () => {
    const g: Goal = { ...baseGoal, silentNudges: 2, lastNudgeAt: 24 * hour };
    const actions = evaluateGoalNudges({ goals: [g], items: [], openDecisionsCount: 0, now: 50 * hour });
    assert.equal(actions.length, 1);
    assert.equal(actions[0]!.kind, 'silent_nudge');
    if (actions[0]!.kind === 'silent_nudge') assert.equal(actions[0]!.pauseAfter, true);
  });

  it('fires Family B nudge when measured target held 24h without pausing, and stops after 3', () => {
    const held: Goal = {
      ...baseGoal,
      currentValue: 180,
      lastMeasuredAt: 60 * hour,
      targetHeldSince: 30 * hour,
      measuredNudges: 0,
    };
    const a1 = evaluateGoalNudges({ goals: [held], items: [], openDecisionsCount: 0, now: 62 * hour });
    assert.equal(a1.length, 1);
    assert.equal(a1[0]!.kind, 'measured_nudge');

    const capped: Goal = { ...held, lastMeasuredAt: 118 * hour, measuredNudges: 3 };
    const a2 = evaluateGoalNudges({ goals: [capped], items: [], openDecisionsCount: 0, now: 120 * hour });
    assert.equal(a2.length, 0);
  });
});
