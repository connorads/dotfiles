import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  appendMemoryLine,
  editMemoryExact,
  isGuardrailBreached,
  isMetricTargetMet,
  MEMORY_MAX_CHARS,
  parseWorkKey,
  projectStanding,
  QUIET_THRESHOLD_MS,
  type CaptainId,
  type ThreadId,
  type WorkItem,
  type WorkKey,
} from './domain.ts';

function makeItem(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    captainId: 'cap_111111111111' as CaptainId,
    key: 'auth-fix' as WorkKey,
    title: 'Fix auth timeout',
    doneWhen: 'Auth tests pass',
    brief: 'Fix it',
    isolation: 'worktree',
    baseBranch: null,
    providerId: 'codex',
    model: 'gpt-6.3-astra',
    threadId: 'thr_crew1' as ThreadId,
    threadState: 'active',
    lastActiveAt: 1000,
    lastError: null,
    quietNotifiedAt: null,
    workState: 'open',
    declaredStanding: null,
    lastSummary: null,
    proof: null,
    reviewRounds: 0,
    settledAt: null,
    prState: 'none',
    prUrl: null,
    prNumber: null,
    prIsDraft: false,
    prHeadSha: null,
    prChecksStatus: 'unknown',
    prMergeable: 'unknown',
    prCiWakes: 0,
    prReviewWakes: 0,
    prLastCommentAt: null,
    prConsecutiveMisses: 0,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

describe('parseWorkKey', () => {
  it('accepts valid lowercase slugs and rejects unsafe keys', () => {
    assert.deepEqual(parseWorkKey('  Auth-Fix_1.2  '), { ok: true, value: 'auth-fix_1.2' });
    assert.equal(parseWorkKey('').ok, false);
    assert.equal(parseWorkKey('-leading-dash').ok, false);
    assert.equal(parseWorkKey('has spaces').ok, false);
    assert.equal(parseWorkKey('../escape').ok, false);
  });
});

describe('projectStanding', () => {
  it('lets runtime facts beat agent declarations and keeps needsYou orthogonal', () => {
    const working = makeItem({ threadState: 'active', declaredStanding: 'waiting', lastActiveAt: 0 });
    const proj = projectStanding(working, {
      hasPendingInteraction: true,
      hasOpenDecision: false,
      now: QUIET_THRESHOLD_MS + 1000,
    });
    assert.equal(proj.needsYou, true);
    assert.equal(proj.standing, 'needs');
    assert.equal(proj.bucket, 'attention');
    assert.equal(proj.quietMs, QUIET_THRESHOLD_MS + 1000);
  });

  it('surfaces failures even when agent declared ready', () => {
    const failed = makeItem({ threadState: 'failed', declaredStanding: 'ready' });
    const proj = projectStanding(failed, { hasPendingInteraction: false, hasOpenDecision: false, now: 5000 });
    assert.equal(proj.standing, 'failed');
    assert.equal(proj.bucket, 'attention');
  });

  it('treats unsettled open non-draft PR as ready, but draft PR as idle', () => {
    const openPr = makeItem({ threadState: 'idle', prState: 'watching', prIsDraft: false, workState: 'reported' });
    assert.equal(
      projectStanding(openPr, { hasPendingInteraction: false, hasOpenDecision: false, now: 5000 }).standing,
      'ready',
    );
    const draftPr = makeItem({ threadState: 'idle', prState: 'watching', prIsDraft: true, workState: 'reported' });
    assert.equal(
      projectStanding(draftPr, { hasPendingInteraction: false, hasOpenDecision: false, now: 5000 }).standing,
      'idle',
    );
  });
});

describe('memory helpers', () => {
  it('strips bidi/control characters and enforces 12k char cap', () => {
    const clean = appendMemoryLine('', 'Use pnpm\u202Enever npm');
    assert.equal(clean.ok, true);
    if (clean.ok) assert.equal(clean.next, '- Use pnpmnever npm');

    const nearFull = 'a'.repeat(MEMORY_MAX_CHARS - 5);
    const over = appendMemoryLine(nearFull, 'too long line');
    assert.equal(over.ok, false);
  });

  it('requires exact-once match for editMemoryExact and supports deletion', () => {
    const mem = '- keep this\n- old rule\n- old rule';
    assert.equal(editMemoryExact(mem, 'old rule', 'new rule').ok, false);
    const edited = editMemoryExact('- alpha\n- beta', '- beta', '');
    assert.equal(edited.ok, true);
    if (edited.ok) assert.equal(edited.next, '- alpha');
  });
});

describe('goals helpers', () => {
  it('supports both ascending and descending metric targets and guardrail bounds', () => {
    assert.equal(isMetricTargetMet({ kind: 'metric', baseline: 50, currentValue: 95, targetValue: 90 }), true);
    assert.equal(isMetricTargetMet({ kind: 'metric', baseline: 500, currentValue: 180, targetValue: 200 }), true);
    assert.equal(isMetricTargetMet({ kind: 'metric', baseline: 500, currentValue: 250, targetValue: 200 }), false);
    assert.equal(isGuardrailBreached({ guardrailValue: 94, guardrailMin: 97, guardrailMax: null }), true);
    assert.equal(isGuardrailBreached({ guardrailValue: 98, guardrailMin: 97, guardrailMax: 100 }), false);
  });
});
