import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PR_CI_WAKE_CAP, type CaptainId, type ThreadId, type WorkItem, type WorkKey } from './domain.ts';
import { evaluatePrSnapshot, parseGitHubPrUrl, type PrSnapshot } from './pr-watcher.ts';

function makeWorkItem(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    captainId: 'cap_111111111111' as CaptainId,
    key: 'pr-task' as WorkKey,
    title: 'Add feature',
    doneWhen: 'Tests pass',
    brief: 'Build it',
    isolation: 'worktree',
    baseBranch: null,
    providerId: 'codex',
    model: null,
    threadId: 'thr_worker' as ThreadId,
    threadState: 'idle',
    lastActiveAt: 1000,
    lastError: null,
    quietNotifiedAt: null,
    workState: 'reported',
    declaredStanding: 'ready',
    lastSummary: null,
    proof: null,
    reviewRounds: 0,
    settledAt: null,
    prState: 'watching',
    prUrl: 'https://github.com/acme/repo/pull/42',
    prNumber: 42,
    prIsDraft: false,
    prHeadSha: 'sha-1',
    prChecksStatus: 'pending',
    prMergeable: 'mergeable',
    prCiWakes: 0,
    prReviewWakes: 0,
    prLastCommentAt: null,
    prConsecutiveMisses: 0,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<PrSnapshot> = {}): PrSnapshot {
  return {
    url: 'https://github.com/acme/repo/pull/42',
    owner: 'acme',
    repo: 'repo',
    number: 42,
    authorLogin: 'alice',
    state: 'OPEN',
    isDraft: false,
    headSha: 'sha-1',
    mergeable: 'MERGEABLE',
    checks: 'passing',
    comments: [],
    ...overrides,
  };
}

describe('parseGitHubPrUrl', () => {
  it('normalises valid GitHub PR URLs and rejects invalid ones', () => {
    assert.deepEqual(parseGitHubPrUrl('https://github.com/acme/repo/pull/42/files'), {
      owner: 'acme',
      repo: 'repo',
      number: 42,
      canonicalUrl: 'https://github.com/acme/repo/pull/42',
    });
    assert.equal(parseGitHubPrUrl('https://gitlab.com/acme/repo/-/merge_requests/1'), null);
  });
});

describe('evaluatePrSnapshot prompt-injection defences and caps', () => {
  it('ignores PRs not authored by the authenticated gh user', () => {
    const res = evaluatePrSnapshot({
      item: makeWorkItem(),
      snapshot: makeSnapshot({ authorLogin: 'stranger', checks: 'failing' }),
      viewerLogin: 'alice',
      writersWithAccess: new Set(['bob']),
    });
    assert.equal(res.notice, null);
  });

  it('ignores bots, PR author, non-collaborators, and users without live write access, and emits bodyless notices', () => {
    const res = evaluatePrSnapshot({
      item: makeWorkItem(),
      snapshot: makeSnapshot({
        comments: [
          { login: 'alice', association: 'OWNER', createdAt: '2027-01-02T01:00:00Z', isBot: false },
          { login: 'dependabot[bot]', association: 'NONE', createdAt: '2027-01-02T01:01:00Z', isBot: true },
          { login: 'driveby', association: 'NONE', createdAt: '2027-01-02T01:02:00Z', isBot: false },
          { login: 'ex-member', association: 'COLLABORATOR', createdAt: '2027-01-02T01:03:00Z', isBot: false },
        ],
      }),
      viewerLogin: 'alice',
      writersWithAccess: new Set(['bob']), // ex-member does NOT have live write access
    });
    assert.equal(res.notice, null);

    const allowed = evaluatePrSnapshot({
      item: makeWorkItem(),
      snapshot: makeSnapshot({
        comments: [{ login: 'bob', association: 'MEMBER', createdAt: '2027-01-02T01:05:00Z', isBot: false }],
      }),
      viewerLogin: 'alice',
      writersWithAccess: new Set(['bob']),
    });
    assert.ok(allowed.notice);
    assert.equal(allowed.notice.kind, 'maintainer_review');
    assert.match(allowed.notice.text, /@bob/);
    assert.match(allowed.notice.text, /untrusted external data/);
    assert.equal(allowed.nextReviewWakes, 1);
  });

  it('enforces 5-wake cap on CI/conflict wakes and routes to Captain if crew thread is gone', () => {
    const finalWake = evaluatePrSnapshot({
      item: makeWorkItem({ prCiWakes: PR_CI_WAKE_CAP - 1, threadState: 'gone' }),
      snapshot: makeSnapshot({ checks: 'failing', headSha: 'sha-5' }),
      viewerLogin: 'alice',
      writersWithAccess: new Set(),
    });
    assert.ok(finalWake.notice);
    assert.equal(finalWake.notice.capReached, true);
    assert.equal(finalWake.notice.routeToCaptain, true);
    assert.match(finalWake.notice.text, /final automated CI\/conflict wake/);

    const cappedOut = evaluatePrSnapshot({
      item: makeWorkItem({ prCiWakes: PR_CI_WAKE_CAP }),
      snapshot: makeSnapshot({ checks: 'failing', headSha: 'sha-6' }),
      viewerLogin: 'alice',
      writersWithAccess: new Set(),
    });
    assert.equal(cappedOut.notice, null);
  });
});
