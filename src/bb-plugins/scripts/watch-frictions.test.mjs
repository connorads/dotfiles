import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildTriagePrompt,
  computeFrictionSignals,
  extractTrackedIssues,
} from './watch-frictions.mjs';

const DAY_MS = 86_400_000;

function baseSnapshot(overrides = {}) {
  return {
    bbVersion: '0.52.0',
    issues: {
      '10899': {
        state: 'OPEN',
        title: 'regenerateThreadTitle race',
        labels: ['threads', 'confirmed-repro'],
        commentCount: 1,
        latestCommentAt: '2027-01-02T17:10:00Z',
        latestCommentAuthor: 'bb-slop-cop',
        latestCommentExcerpt: 'Reproduced both outcomes',
      },
    },
    issueTitlesByNumber: {
      '10899': ['Title regeneration overwrites a manual rename'],
    },
    unfiledHighImpact: ['Events API limits'],
    staleEntries: [],
    staleDays: 30,
    ...overrides,
  };
}

function baseState(overrides = {}) {
  return {
    threadId: null,
    bbVersion: '0.52.0',
    issues: baseSnapshot().issues,
    unfiledHighImpactTitles: ['Events API limits'],
    lastCheckedAt: 1_000_000,
    lastStaleNotifiedAt: null,
    ...overrides,
  };
}

test('extractTrackedIssues deduplicates and maps issue numbers to entry titles', () => {
  const { numbers, byNumber } = extractTrackedIssues([
    {
      title: 'Gap A',
      upstream: 'exact [#10899](https://github.com/get-bb/bb/issues/10899)',
    },
    {
      title: 'Gap B',
      upstream: 'partial [#8749](https://github.com/get-bb/bb/issues/8749) and [#10899](https://github.com/get-bb/bb/issues/10899)',
    },
    {
      title: 'Gap C',
      upstream: 'none',
    },
  ]);

  assert.deepEqual(numbers, [8749, 10899]);
  assert.deepEqual(byNumber.get(10899), ['Gap A', 'Gap B']);
  assert.deepEqual(byNumber.get(8749), ['Gap B']);
});

test('emits zero signals on an unchanged quiet week', () => {
  const { signals } = computeFrictionSignals(baseState(), baseSnapshot(), {
    nowMs: 2_000_000,
  });
  assert.deepEqual(signals, []);
});

test('detects newly closed issues, partial-repro labels, and non-self comments', () => {
  const prev = baseState({
    issues: {
      '10899': {
        state: 'OPEN',
        title: 'regenerateThreadTitle race',
        labels: ['threads'],
        commentCount: 1,
        latestCommentAt: '2027-01-02T17:10:00Z',
        latestCommentAuthor: 'bb-slop-cop',
        latestCommentExcerpt: 'Reproduced',
      },
      '10898': {
        state: 'OPEN',
        title: 'queued composer setSelection',
        labels: ['plugins'],
        commentCount: 0,
        latestCommentAt: null,
        latestCommentAuthor: null,
        latestCommentExcerpt: null,
      },
    },
  });

  const snap = baseSnapshot({
    issues: {
      '10899': {
        state: 'CLOSED',
        title: 'regenerateThreadTitle race',
        labels: ['threads'],
        commentCount: 2,
        latestCommentAt: '2027-01-03T10:00:00Z',
        latestCommentAuthor: 'maintainer',
        latestCommentExcerpt: 'Fixed in #10901',
      },
      '10898': {
        state: 'OPEN',
        title: 'queued composer setSelection',
        labels: ['partial-repro', 'plugins'],
        commentCount: 1,
        latestCommentAt: '2027-01-03T11:00:00Z',
        latestCommentAuthor: 'bb-slop-cop',
        latestCommentExcerpt: 'Partially reproduced',
      },
    },
    issueTitlesByNumber: {
      '10899': ['Title regeneration race'],
      '10898': ['Queued composer setSelection'],
    },
  });

  const { signals } = computeFrictionSignals(prev, snap, { nowMs: 2_000_000 });
  assert.deepEqual(
    signals.map((s) => s.kind),
    ['closed-issues', 'partial-repro', 'issue-comments'],
  );
  assert.equal(signals[0].items[0].number, 10899);
  assert.equal(signals[1].items[0].number, 10898);
  assert.equal(signals[2].items[0].author, 'bb-slop-cop');
});

test('ignores comments authored by self', () => {
  const snap = baseSnapshot({
    issues: {
      '10899': {
        ...baseSnapshot().issues['10899'],
        commentCount: 2,
        latestCommentAt: '2027-01-03T12:00:00Z',
        latestCommentAuthor: 'connorads',
        latestCommentExcerpt: 'Thanks!',
      },
    },
  });
  const { signals } = computeFrictionSignals(baseState(), snap, {
    nowMs: 2_000_000,
  });
  assert.deepEqual(signals, []);
});

test('detects BB version upgrades and new unfiled daily/weekly entries', () => {
  const snap = baseSnapshot({
    bbVersion: '0.53.0',
    unfiledHighImpact: ['Events API limits', 'New daily blocker'],
  });
  const { signals, nextState } = computeFrictionSignals(baseState(), snap, {
    nowMs: 2_000_000,
  });
  assert.deepEqual(
    signals.map((s) => s.kind),
    ['bb-upgraded', 'new-unfiled-high-impact'],
  );
  assert.equal(nextState.bbVersion, '0.53.0');
  assert.deepEqual(nextState.unfiledHighImpactTitles, [
    'Events API limits',
    'New daily blocker',
  ]);
});

test('respects stale-entry cooldown window', () => {
  const t0 = 100 * DAY_MS;
  const snap = baseSnapshot({ staleEntries: ['Old friction'] });

  const first = computeFrictionSignals(baseState(), snap, {
    nowMs: t0,
    staleCooldownDays: 14,
  });
  assert.deepEqual(
    first.signals.map((s) => s.kind),
    ['stale-entries'],
  );
  assert.equal(first.nextState.lastStaleNotifiedAt, t0);

  const withinCooldown = computeFrictionSignals(first.nextState, snap, {
    nowMs: t0 + 7 * DAY_MS,
    staleCooldownDays: 14,
  });
  assert.deepEqual(withinCooldown.signals, []);

  const afterCooldown = computeFrictionSignals(withinCooldown.nextState, snap, {
    nowMs: t0 + 15 * DAY_MS,
    staleCooldownDays: 14,
  });
  assert.deepEqual(
    afterCooldown.signals.map((s) => s.kind),
    ['stale-entries'],
  );
});

test('buildTriagePrompt names personal/bb-friction-triage and forbids unapproved GitHub writes', () => {
  const prompt = buildTriagePrompt(
    [
      {
        kind: 'closed-issues',
        summary: '1 tracked get-bb/bb issue(s) closed',
        items: [{ number: 10899, title: 'Race', entryTitles: ['Title race'] }],
      },
    ],
    '/Users/me',
  );
  assert.match(prompt, /personal\/bb-friction-triage/);
  assert.match(prompt, /explicit sign-off/);
  assert.match(prompt, /get-bb\/bb#10899/);
});
