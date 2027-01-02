import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CaptainEvent, CaptainId, Decision, DecisionId, WorkKey } from './domain.ts';
import { computeWakeDueAt, planDecisionAnswer, planWakeFlush } from './engine.ts';

const capId = 'cap_aaaaaaaaaaaa' as CaptainId;

describe('wake coalescing and ordering', () => {
  it('holds routine completions when siblings are active up to ceiling, and flushes immediately on urgent', () => {
    const t0 = 100_000;
    const due1 = computeWakeDueAt({
      currentDueAt: null,
      settleMs: 5_000,
      maxHoldMs: 30_000,
      urgent: false,
      hasActiveSiblings: true,
      now: t0,
    });
    assert.equal(due1, t0 + 5_000);

    const urgentDue = computeWakeDueAt({
      currentDueAt: due1,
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
    const plan = planWakeFlush({ demotedAt: null, wakeCursor: 0, wakeDueAt: 9999 }, events, 2000);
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
