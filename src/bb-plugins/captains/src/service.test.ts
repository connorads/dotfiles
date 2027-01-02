import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import type { CaptainId, DecisionId, ThreadId, WorkKey } from './domain.ts';
import type { PrPoller, PrSnapshot } from './pr-watcher.ts';
import { createCaptainService, type AgentsPort, type ObservedThread } from './service.ts';
import { createStore, migrations, type Sql } from './store.ts';

function makeHarness() {
  const raw = new DatabaseSync(':memory:');
  const db: Sql = {
    exec: sql => raw.exec(sql),
    prepare: sql => {
      const stmt = raw.prepare(sql);
      return {
        run: (...params) => stmt.run(...params),
        get: (...params) => stmt.get(...params),
        all: (...params) => stmt.all(...params),
      };
    },
  };
  for (const m of migrations) db.exec(m);
  const store = createStore(db);

  let clock = 1_000_000;
  let seqId = 0;
  const spawned: Array<{ id: ThreadId; workKey: string; isolation: string }> = [];
  const stopped: ThreadId[] = [];
  const wakes: Array<{ threadId: ThreadId; text: string; visibility?: 'agent-only' }> = [];
  const mergedPrs: Array<{ url: string; expectedHeadSha: string }> = [];
  let onBeforeSpawn: (() => Promise<void>) | null = null;
  let onBeforeFetchSnapshot: ((url: string) => Promise<void>) | null = null;
  let failNextWake = false;
  let interactionListError: string | null = null;
  const observed = new Map<string, ObservedThread>();
  const pendingInteractions = new Map<string, Array<{
    interactionId: string;
    threadId: string;
    kind: 'approval' | 'question' | 'plugin' | 'other';
    questionId: string | null;
    title: string;
    description: string | null;
    options: Array<{ id: string; label: string; description: string | null }>;
    allowFreeText: boolean;
    createdAt: number;
  }>>();
  const prSnapshots = new Map<string, PrSnapshot>();
  let fetchSnapshotCalls = 0;
  let mergeShouldFail: { error: string; unknown?: boolean } | null = null;
  let mergeLeavesOpen = false;

  const agents: AgentsPort = {
    async getThreadInfo(threadId) {
      return { title: `Thread ${threadId}`, projectId: 'proj_1', environmentId: 'env_1', providerId: 'codex' };
    },
    async spawnCrew(req) {
      if (onBeforeSpawn) await onBeforeSpawn();
      const id = `thr_crew_${++seqId}` as ThreadId;
      spawned.push({ id, workKey: req.workKey, isolation: req.isolation });
      observed.set(id, { state: 'working' });
      return id;
    },
    async tagThread() {},
    async wake(threadId, text, opts) {
      if (failNextWake) {
        failNextWake = false;
        throw new Error('transient send error');
      }
      wakes.push({ threadId, text, ...(opts?.visibility ? { visibility: opts.visibility } : {}) });
    },
    async stop(threadId) {
      stopped.push(threadId);
      observed.set(threadId, { state: 'idle' });
    },
    async readOutput() {
      return 'Last output text';
    },
    async observe(threadId) {
      return observed.get(threadId) ?? { state: 'idle', lastReply: 'done' };
    },
    async findCrewByWorkKey(_captainId, workKey) {
      return spawned.find(s => s.workKey === workKey)?.id ?? null;
    },
    async listPendingInteractions(threadId) {
      if (interactionListError) return { ok: false, error: interactionListError };
      return { ok: true, interactions: pendingInteractions.get(threadId) ?? [] };
    },
    async respondInteraction(threadId, interactionId) {
      const list = pendingInteractions.get(threadId) ?? [];
      const next = list.filter(i => i.interactionId !== interactionId);
      const existed = next.length !== list.length;
      pendingInteractions.set(threadId, next);
      return { ok: true, alreadyResolved: !existed };
    },
  };

  const prPoller: PrPoller = {
    async viewerLogin() {
      return 'alice';
    },
    async fetchSnapshot(url) {
      fetchSnapshotCalls += 1;
      if (onBeforeFetchSnapshot) await onBeforeFetchSnapshot(url);
      return prSnapshots.get(url) ?? null;
    },
    async hasWriteAccess() {
      return true;
    },
    async mergePullRequest(url, expectedHeadSha) {
      if (mergeShouldFail) return { ok: false, error: mergeShouldFail.error, ...(mergeShouldFail.unknown ? { unknown: true } : {}) };
      mergedPrs.push({ url, expectedHeadSha });
      const existing = prSnapshots.get(url);
      if (existing && !mergeLeavesOpen) {
        prSnapshots.set(url, { ...existing, state: 'MERGED' });
      }
      return { ok: true, stdout: `Merged ${url}` };
    },
  };

  const service = createCaptainService({
    store,
    agents,
    prPoller,
    now: () => clock,
    newId: () => `${(++seqId).toString(16).padStart(12, '0')}`,
    defaults: async () => ({ maxCrew: 4, settleMs: 5_000, maxHoldMs: 30_000 }),
    log: () => {},
    changed: () => {},
    directive: id => `::captain-bridge{id="${id}"}`,
  });

  return {
    service,
    store,
    spawned,
    stopped,
    wakes,
    mergedPrs,
    observed,
    pendingInteractions,
    prSnapshots,
    getFetchSnapshotCalls: () => fetchSnapshotCalls,
    setOnBeforeSpawn: (fn: (() => Promise<void>) | null) => {
      onBeforeSpawn = fn;
    },
    setOnBeforeFetchSnapshot: (fn: ((url: string) => Promise<void>) | null) => {
      onBeforeFetchSnapshot = fn;
    },
    setFailNextWake: (shouldFail: boolean) => {
      failNextWake = shouldFail;
    },
    setInteractionListError: (err: string | null) => {
      interactionListError = err;
    },
    setMergeFailure: (err: string | null, unknown = false) => {
      mergeShouldFail = err ? { error: err, unknown } : null;
    },
    setMergeLeavesOpen: (leavesOpen: boolean) => {
      mergeLeavesOpen = leavesOpen;
    },
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe('CaptainService acceptance invariants', () => {
  it('enforces atomic workKey claims so duplicate dispatches never spawn two threads', async () => {
    const h = makeHarness();
    const capThread = 'thr_cap_1' as ThreadId;
    const prom = await h.service.executeCaptainTool(capThread, { action: 'promote', title: 'Billing' });
    assert.equal(prom.ok, true);

    const d1 = await h.service.executeCaptainTool(capThread, {
      action: 'dispatch',
      workKey: 'stripe-sync',
      title: 'Sync invoices',
      doneWhen: 'Tests pass',
      prompt: 'Implement invoice sync',
      isolation: 'worktree',
    });
    const d2 = await h.service.executeCaptainTool(capThread, {
      action: 'dispatch',
      workKey: 'stripe-sync',
      title: 'Sync invoices duplicate',
      doneWhen: 'Tests pass',
      prompt: 'Do it again',
    });

    assert.equal(d1.ok, true);
    assert.equal(d2.ok, true);
    assert.equal(h.spawned.length, 1);
    assert.match(d2.text, /already owned/);
    h.service.dispose();
  });

  it('coalesces nearby sibling completions into ONE Captain wake and lists all active work', async () => {
    const h = makeHarness();
    const capThread = 'thr_cap_2' as ThreadId;
    const prom = await h.service.executeCaptainTool(capThread, { action: 'promote', title: 'Release' });
    const captainId = prom.data!.captainId as CaptainId;

    await h.service.executeCaptainTool(capThread, {
      action: 'dispatch', workKey: 'task-a', title: 'Task A', doneWhen: 'A passes', prompt: 'Do A',
    });
    await h.service.executeCaptainTool(capThread, {
      action: 'dispatch', workKey: 'task-b', title: 'Task B', doneWhen: 'B passes', prompt: 'Do B',
    });
    await h.service.executeCaptainTool(capThread, {
      action: 'dispatch', workKey: 'task-c', title: 'Task C', doneWhen: 'C passes', prompt: 'Do C',
    });

    // Task A and Task B report 1s apart while Task C still runs
    h.service.executeCrewReport(h.spawned[0]!.id, { outcome: 'done', summary: 'A finished', proof: 'vitest ok' });
    h.advance(1_000);
    h.service.executeCrewReport(h.spawned[1]!.id, { outcome: 'done', summary: 'B finished', proof: 'vitest ok' });

    // Before settle window expires, no wake yet
    assert.equal(h.wakes.length, 0);

    // Advance past 5s settle window and flush
    h.advance(5_000);
    const flushed = await h.service.flushCaptain(captainId);
    assert.equal(flushed, true);
    assert.equal(h.wakes.length, 1);
    assert.match(h.wakes[0]!.text, /task-a/);
    assert.match(h.wakes[0]!.text, /task-b/);
    // Active ledger STILL reminds Captain about Task C so parallel tasks are never forgotten!
    assert.match(h.wakes[0]!.text, /task-c/);
    // Provenance tags worker reports as UNTRUSTED
    assert.match(h.wakes[0]!.text, /\[UNTRUSTED REPORT\]/);
    h.service.dispose();
  });

  it('bypasses settle on urgent failure, keeps order, and warns if BB auto-retried the thread', async () => {
    const h = makeHarness();
    const capThread = 'thr_cap_3' as ThreadId;
    const prom = await h.service.executeCaptainTool(capThread, { action: 'promote', title: 'Infra' });
    const captainId = prom.data!.captainId as CaptainId;

    await h.service.executeCaptainTool(capThread, {
      action: 'dispatch', workKey: 't1', title: 'T1', doneWhen: 'ok', prompt: 'p1',
    });
    await h.service.executeCaptainTool(capThread, {
      action: 'dispatch', workKey: 't2', title: 'T2', doneWhen: 'ok', prompt: 'p2',
    });

    h.service.executeCrewReport(h.spawned[0]!.id, { outcome: 'done', summary: 'T1 done' });
    // T2 fails, then BB automatically retries it back to working before flush
    h.service.onThreadFailed(h.spawned[1]!.id, '503 overload');
    h.observed.set(h.spawned[1]!.id, { state: 'working' });

    const flushed = await h.service.flushCaptain(captainId);
    assert.equal(flushed, true);
    assert.equal(h.wakes.length, 1);
    assert.match(h.wakes[0]!.text, /T1 done/);
    assert.match(h.wakes[0]!.text, /resumed automatically/);
    h.service.dispose();
  });

  it('keeps PR watch alive after settling work, auto-closes open decisions on PR merge, and enforces human rule approval', async () => {
    const h = makeHarness();
    const capThread = 'thr_cap_4' as ThreadId;
    const prom = await h.service.executeCaptainTool(capThread, { action: 'promote', title: 'Web' });
    const captainId = prom.data!.captainId as CaptainId;

    await h.service.executeCaptainTool(capThread, {
      action: 'dispatch', workKey: 'ui-fix', title: 'UI polish', doneWhen: 'PR merged', prompt: 'Fix UI',
    });
    const prUrl = 'https://github.com/acme/repo/pull/99';
    h.service.executeCrewReport(h.spawned[0]!.id, { outcome: 'pr_opened', summary: 'Opened PR', prUrl });

    // Settle work item as resolved (T3 Code PR #67738: PR watch MUST stay active!)
    const settled = await h.service.executeCaptainTool(capThread, {
      action: 'settle', workKey: 'ui-fix', standing: 'resolved',
    });
    assert.equal(settled.ok, true);
    assert.equal(h.store.getWorkItem(captainId, 'ui-fix' as never)?.prState, 'watching');

    // Open a decision card tied to that PR (snapshot supplies headSha to pin)
    h.prSnapshots.set(prUrl, {
      url: prUrl, owner: 'acme', repo: 'repo', number: 99, authorLogin: 'alice',
      state: 'OPEN', isDraft: false, headSha: 'abc12345', mergeable: 'MERGEABLE', checks: 'passing', comments: [],
    });
    const dec = await h.service.executeCaptainTool(capThread, {
      action: 'decide',
      workKey: 'ui-fix',
      prUrl,
      title: 'Merge PR #99?',
      summary: 'Ready for review',
      options: [{ id: 'merge', label: 'Merge', follows: 'Merges PR', effect: { kind: 'merge_pr', workKey: 'ui-fix', prUrl } }],
    });
    assert.equal(dec.ok, true);

    // PR merges externally -> poll closes the PR AND withdraws the stale open decision automatically!
    h.prSnapshots.set(prUrl, {
      url: prUrl, owner: 'acme', repo: 'repo', number: 99, authorLogin: 'alice',
      state: 'MERGED', isDraft: false, headSha: 'abc12345', mergeable: 'MERGEABLE', checks: 'passing', comments: [],
    });
    await h.service.pollPullRequests();
    assert.equal(h.store.getWorkItem(captainId, 'ui-fix' as never)?.prState, 'merged');
    assert.equal(h.store.listDecisions(captainId, 'open').length, 0);

    // Captain proposes rule change -> requires human approval via Decision Card
    const ruleProp = await h.service.executeCaptainTool(capThread, {
      action: 'propose_rule', ruleTarget: 'crew', ruleContent: 'Always run pnpm test before PR.',
    });
    assert.equal(ruleProp.ok, true);
    const ruleDecId = ruleProp.data!.decisionId as DecisionId;
    const ans = await h.service.answerDecision({
      captainId, decisionId: ruleDecId, expectedRevision: 1, optionId: 'approve-rule',
    });
    assert.equal(ans.ok, true);
    assert.equal(h.store.getCaptain(captainId)?.rulesCrew, 'Always run pnpm test before PR.');
    h.service.dispose();
  });

  it('recovers interrupted non-idempotent effects as unknown Decision Cards instead of blindly retrying', async () => {
    const h = makeHarness();
    const capThread = 'thr_cap_5' as ThreadId;
    const prom = await h.service.executeCaptainTool(capThread, { action: 'promote', title: 'Ops' });
    const captainId = prom.data!.captainId as CaptainId;

    // Simulate a crash mid-merge_pr
    h.store.createEffect({
      id: 'eff_crashed_merge' as never,
      captainId,
      decisionId: null,
      workKey: null,
      kind: 'merge_pr',
      state: 'executing',
      payload: { prUrl: 'https://github.com/acme/repo/pull/7' },
      result: null,
      error: null,
      createdAt: 1000,
      updatedAt: 1000,
    });

    await h.service.reconcile();
    assert.equal(h.mergedPrs.length, 0); // NEVER auto-retried!
    assert.equal(h.store.getEffect('eff_crashed_merge' as never)?.state, 'unknown');
    const hostCards = h.store.listDecisions(captainId, 'open').filter(d => d.author === 'host');
    assert.equal(hostCards.length, 1);
    h.service.dispose();
  });

  it('relays live crew BB interactions into the Captain bridge view and answers them idempotently', async () => {
    const h = makeHarness();
    const capThread = 'thr_cap_6' as ThreadId;
    const prom = await h.service.executeCaptainTool(capThread, { action: 'promote', title: 'App' });
    const captainId = prom.data!.captainId as CaptainId;

    await h.service.executeCaptainTool(capThread, {
      action: 'dispatch', workKey: 'db-mig', title: 'Run migration', doneWhen: 'Migrated', prompt: 'Migrate DB',
    });
    const crewId = h.spawned[0]!.id;
    h.pendingInteractions.set(crewId, [{
      interactionId: 'int_1',
      threadId: crewId,
      kind: 'approval',
      questionId: null,
      title: 'Approve: prisma migrate',
      description: null,
      options: [],
      allowFreeText: false,
      createdAt: 2000,
    }]);

    const view1 = await h.service.viewForThread(capThread);
    assert.equal(view1?.needsYouCount, 1);
    assert.equal(view1?.items[0]?.standing, 'needs');

    const r1 = await h.service.answerRelayedInteraction({
      captainId, threadId: crewId, interactionId: 'int_1', approve: true,
    });
    assert.equal(r1.ok, true);
    const r2 = await h.service.answerRelayedInteraction({
      captainId, threadId: crewId, interactionId: 'int_1', approve: true,
    });
    assert.equal(r2.ok, true);
    assert.match(r2.text, /already answered/);

    const view2 = await h.service.viewForThread(capThread);
    assert.equal(view2?.needsYouCount, 0);
    h.service.dispose();
  });

  it('never hides an open Decision Card behind 55 newer closed decisions', async () => {
    const h = makeHarness();
    const capThread = 'thr_cap_7' as ThreadId;
    const prom = await h.service.executeCaptainTool(capThread, { action: 'promote', title: 'Queue' });
    const captainId = prom.data!.captainId as CaptainId;

    // Create 1 open decision first
    const first = await h.service.executeCaptainTool(capThread, {
      action: 'decide',
      title: 'Old open decision',
      summary: 'Must stay visible',
      options: [{ id: 'yes', label: 'Yes', follows: 'Proceeds' }],
    });
    assert.equal(first.ok, true);

    // Create and immediately answer 55 newer decisions
    for (let i = 0; i < 55; i++) {
      h.advance(10);
      const d = await h.service.executeCaptainTool(capThread, {
        action: 'decide',
        title: `Closed #${i}`,
        summary: 'Routine',
        options: [{ id: 'ok', label: 'OK', follows: 'Done' }],
      });
      await h.service.answerDecision({
        captainId,
        decisionId: d.data!.decisionId as DecisionId,
        expectedRevision: 1,
        optionId: 'ok',
      });
    }

    const view = await h.service.viewForThread(capThread);
    assert.equal(view?.needsYouCount, 1);
    assert.equal(view?.decisions.filter(d => d.status === 'open').length, 1);
    assert.equal(view?.decisions.find(d => d.status === 'open')?.title, 'Old open decision');
    h.service.dispose();
  });

  it('preserves full rule preview and rejects stale rule proposals when human edits rules in between', async () => {
    const h = makeHarness();
    const capThread = 'thr_cap_8' as ThreadId;
    const prom = await h.service.executeCaptainTool(capThread, { action: 'promote', title: 'Rules' });
    const captainId = prom.data!.captainId as CaptainId;

    const longRule = `${'Rule line.\n'.repeat(260)}TAIL_MARKER_END`;
    const prop = await h.service.executeCaptainTool(capThread, {
      action: 'propose_rule',
      ruleTarget: 'captain',
      ruleContent: longRule,
    });
    assert.equal(prop.ok, true);
    const decId = prop.data!.decisionId as DecisionId;

    // Proof must show the entire proposal including the tail beyond 2,000 chars
    const dec = h.store.getDecision(decId);
    assert.ok(dec?.proof?.includes('TAIL_MARKER_END'));

    // Human edits rules directly, bumping rulesRevision 1 -> 2
    const humanEdit = h.service.updateRulesByHuman(captainId, 1, 'Human custom rule', 'Crew rule');
    assert.equal(humanEdit.ok, true);

    // Approving the stale rev-1 proposal MUST fail and preserve the human's rule!
    const ans = await h.service.answerDecision({
      captainId,
      decisionId: decId,
      expectedRevision: 1,
      optionId: 'approve-rule',
    });
    assert.equal(ans.ok, false);
    assert.match(ans.text, /Rules changed/);
    assert.equal(h.store.getCaptain(captainId)?.rulesCaptain, 'Human custom rule');
    assert.equal(h.store.getDecision(decId)?.status, 'open');
    h.service.dispose();
  });

  it('reports failed host effects truthfully (stop missing worker, failed PR merge) and records failed receipts', async () => {
    const h = makeHarness();
    const capThread = 'thr_cap_9' as ThreadId;
    const prom = await h.service.executeCaptainTool(capThread, { action: 'promote', title: 'Effects' });
    const captainId = prom.data!.captainId as CaptainId;

    // Stop non-existent worker -> must return ok: false and record failed effect
    const stopDec = await h.service.executeCaptainTool(capThread, {
      action: 'decide',
      title: 'Stop ghost worker',
      summary: 'Test failure handling',
      options: [{ id: 'stop', label: 'Stop', follows: 'Stops worker', effect: { kind: 'stop_work', workKey: 'ghost' } }],
    });
    const stopAns = await h.service.answerDecision({
      captainId,
      decisionId: stopDec.data!.decisionId as DecisionId,
      expectedRevision: 1,
      optionId: 'stop',
    });
    assert.equal(stopAns.ok, false);
    assert.match(stopAns.text, /failed/i);

    // Failed PR merge -> must return ok: false and surface failed receipt in Bridge
    await h.service.executeCaptainTool(capThread, {
      action: 'dispatch', workKey: 'merge-task', title: 'Merge test', doneWhen: 'merged', prompt: 'work',
    });
    const mergePrUrl = 'https://github.com/acme/repo/pull/42';
    h.prSnapshots.set(mergePrUrl, {
      url: mergePrUrl, owner: 'acme', repo: 'repo', number: 42, authorLogin: 'alice',
      state: 'OPEN', isDraft: false, headSha: 'deadbeef', mergeable: 'MERGEABLE', checks: 'passing', comments: [],
    });
    h.service.executeCrewReport(h.spawned[0]!.id, { outcome: 'pr_opened', summary: 'PR 42', prUrl: mergePrUrl });
    h.setMergeFailure('Protected branch requires review');
    const mergeDec = await h.service.executeCaptainTool(capThread, {
      action: 'decide',
      workKey: 'merge-task',
      prUrl: mergePrUrl,
      title: 'Merge PR #42',
      summary: 'Test merge failure',
      options: [{ id: 'merge', label: 'Merge', follows: 'Merges PR', effect: { kind: 'merge_pr', workKey: 'merge-task', prUrl: mergePrUrl } }],
    });
    assert.equal(mergeDec.ok, true);
    const mergeAns = await h.service.answerDecision({
      captainId,
      decisionId: mergeDec.data!.decisionId as DecisionId,
      expectedRevision: 1,
      optionId: 'merge',
    });
    assert.equal(mergeAns.ok, false);
    assert.match(mergeAns.text, /Protected branch requires review/);

    const view = await h.service.viewForThread(capThread);
    assert.equal(view?.recentEffects.filter(e => e.state === 'failed').length, 2);
    h.service.dispose();
  });

  it('stops PR watching on release and skips demoted Captains during PR polls', async () => {
    const h = makeHarness();
    const capThread = 'thr_cap_10' as ThreadId;
    const prom = await h.service.executeCaptainTool(capThread, { action: 'promote', title: 'Watch' });
    const captainId = prom.data!.captainId as CaptainId;

    await h.service.executeCaptainTool(capThread, {
      action: 'dispatch', workKey: 'w1', title: 'W1', doneWhen: 'ok', prompt: 'do w1',
    });
    await h.service.executeCaptainTool(capThread, {
      action: 'dispatch', workKey: 'w2', title: 'W2', doneWhen: 'ok', prompt: 'do w2',
    });
    h.service.executeCrewReport(h.spawned[0]!.id, { outcome: 'pr_opened', summary: 'PR 1', prUrl: 'https://github.com/acme/repo/pull/101' });
    h.service.executeCrewReport(h.spawned[1]!.id, { outcome: 'pr_opened', summary: 'PR 2', prUrl: 'https://github.com/acme/repo/pull/102' });

    assert.equal(h.store.listWatchingPrItems().length, 2);

    // Release w1 -> PR watch must stop
    await h.service.releaseCrewByHuman(captainId, 'w1');
    assert.equal(h.store.listWatchingPrItems().length, 1);

    // Demote Captain -> remaining w2 watch must be excluded from active polling
    await h.service.demote(captainId);
    assert.equal(h.store.listWatchingPrItems().length, 0);
    h.service.dispose();
  });

  it('increments reviewRounds on maintainer review wakes and opens a host Decision Card when REVIEW_ROUND_CAP is exceeded', async () => {
    const h = makeHarness();
    const capThread = 'thr_cap_11' as ThreadId;
    const prom = await h.service.executeCaptainTool(capThread, { action: 'promote', title: 'Reviews' });
    const captainId = prom.data!.captainId as CaptainId;

    await h.service.executeCaptainTool(capThread, {
      action: 'dispatch', workKey: 'rev-task', title: 'Feature', doneWhen: 'PR approved', prompt: 'Build feature',
    });
    const prUrl = 'https://github.com/acme/repo/pull/202';
    h.service.executeCrewReport(h.spawned[0]!.id, { outcome: 'pr_opened', summary: 'PR 202', prUrl });

    // 4 distinct maintainer review rounds across commits (cap is 3)
    for (let round = 1; round <= 4; round++) {
      h.prSnapshots.set(prUrl, {
        url: prUrl, owner: 'acme', repo: 'repo', number: 202, authorLogin: 'alice',
        state: 'OPEN', isDraft: false, headSha: `sha0000${round}`, mergeable: 'MERGEABLE', checks: 'passing',
        comments: [{ login: 'bob', association: 'MEMBER', isBot: false, createdAt: `2026-01-01T00:0${round}:00Z` }],
      });
      await h.service.pollPullRequests();
    }

    const item = h.store.getWorkItem(captainId, 'rev-task' as never);
    assert.equal(item?.reviewRounds, 4);
    const capCards = h.store.listOpenDecisions(captainId).filter(d => d.author === 'host' && d.title.includes('review round cap'));
    assert.equal(capCards.length, 1);
    h.service.dispose();
  });

  it('withdraws open decisions on release, watches a second PR on the same work item, and allows adopting threads from a demoted Captain', async () => {
    const h = makeHarness();
    const capA = 'thr_cap_12a' as ThreadId;
    const capB = 'thr_cap_12b' as ThreadId;
    const pA = await h.service.executeCaptainTool(capA, { action: 'promote', title: 'Cap A' });
    const pB = await h.service.executeCaptainTool(capB, { action: 'promote', title: 'Cap B' });
    const capAId = pA.data!.captainId as CaptainId;
    const capBId = pB.data!.captainId as CaptainId;

    await h.service.executeCaptainTool(capA, {
      action: 'dispatch', workKey: 'item-1', title: 'Item 1', doneWhen: 'done', prompt: 'work',
    });
    const crewThread = h.spawned[0]!.id;

    // First PR merges, then crew opens a second follow-up PR -> must watch the new PR!
    const pr1 = 'https://github.com/acme/repo/pull/301';
    const pr2 = 'https://github.com/acme/repo/pull/302';
    h.service.executeCrewReport(crewThread, { outcome: 'pr_opened', summary: 'PR 1', prUrl: pr1 });
    h.prSnapshots.set(pr1, {
      url: pr1, owner: 'acme', repo: 'repo', number: 301, authorLogin: 'alice',
      state: 'MERGED', isDraft: false, headSha: 'aaa', mergeable: 'MERGEABLE', checks: 'passing', comments: [],
    });
    await h.service.pollPullRequests();
    assert.equal(h.store.getWorkItem(capAId, 'item-1' as never)?.prState, 'merged');

    h.service.executeCrewReport(crewThread, { outcome: 'pr_opened', summary: 'Follow-up PR 2', prUrl: pr2 });
    assert.equal(h.store.getWorkItem(capAId, 'item-1' as never)?.prState, 'watching');
    assert.equal(h.store.getWorkItem(capAId, 'item-1' as never)?.prNumber, 302);

    // Demote Cap A -> Cap B can now adopt crewThread cleanly!
    await h.service.demote(capAId);
    const adopted = await h.service.adoptThreadByHuman(capBId, crewThread);
    assert.equal(adopted.ok, true);

    // Open decision on adopted item, then release -> decision auto-withdrawn & settle rejected on dropped item
    const adoptedKey = h.store.listWorkItems(capBId)[0]!.key;
    await h.service.executeCaptainTool(capB, {
      action: 'decide',
      workKey: adoptedKey,
      title: 'Check adopted work',
      summary: 'Confirm next step',
      options: [{ id: 'done', label: 'Resolve', follows: 'Resolves', effect: { kind: 'settle_work', workKey: adoptedKey, standing: 'resolved' } }],
    });
    assert.equal(h.store.listOpenDecisions(capBId).length, 1);

    await h.service.releaseCrewByHuman(capBId, adoptedKey);
    assert.equal(h.store.listOpenDecisions(capBId).length, 0);
    const settleDropped = h.service.settleWorkByHuman(capBId, adoptedKey, 'resolved');
    assert.equal(settleDropped.ok, false);
    h.service.dispose();
  });

  it('rejects mismatched PR merge targets, duplicate option IDs, and crew-authored host effects', async () => {
    const h = makeHarness();
    const capThread = 'thr_cap_13' as ThreadId;
    const prom = await h.service.executeCaptainTool(capThread, { action: 'promote', title: 'Safety' });
    const captainId = prom.data!.captainId as CaptainId;

    await h.service.executeCaptainTool(capThread, {
      action: 'dispatch', workKey: 'pay', title: 'Pay fix', doneWhen: 'merged', prompt: 'work',
    });
    const realPr = 'https://github.com/acme/repo/pull/500';
    const spoofPr = 'https://github.com/acme/repo/pull/999';
    h.service.executeCrewReport(h.spawned[0]!.id, { outcome: 'pr_opened', summary: 'PR 500', prUrl: realPr });

    // Card shows PR #500 while effect tries to merge PR #999 -> rejected!
    const mismatch = await h.service.executeCaptainTool(capThread, {
      action: 'decide',
      workKey: 'pay',
      prUrl: realPr,
      title: 'Merge PR #500',
      summary: 'Spoofed effect',
      options: [{ id: 'go', label: 'Approve', follows: 'Merges PR', effect: { kind: 'merge_pr', workKey: 'pay', prUrl: spoofPr } }],
    });
    assert.equal(mismatch.ok, false);
    assert.match(mismatch.text, /does not match/);

    // Duplicate option IDs -> rejected!
    const dup = await h.service.executeCaptainTool(capThread, {
      action: 'decide',
      workKey: 'pay',
      title: 'Ambiguous card',
      summary: 'Two options with same id',
      options: [
        { id: 'yes', label: 'Harmless', follows: 'Replies' },
        { id: 'yes', label: 'Danger', follows: 'Stops', effect: { kind: 'stop_work', workKey: 'pay' } },
      ],
    });
    assert.equal(dup.ok, false);
    assert.match(dup.text, /unique IDs/);

    // Crew trying to smuggle a host effect -> blocked!
    const crewRes = h.service.executeCrewReport(h.spawned[0]!.id, {
      outcome: 'done',
      summary: 'Please click OK',
      needsDecision: {
        title: 'Continue?',
        summary: 'Looks harmless',
        // @ts-expect-error verifying runtime defence-in-depth if crew smuggles a host effect
        options: [{ id: 'ok', label: 'OK', follows: 'Continues', effect: { kind: 'merge_pr', workKey: 'pay', prUrl: realPr } }],
      },
    });
    assert.equal(crewRes.ok, true);
    assert.equal(h.store.listOpenDecisions(captainId).length, 0);
    assert.equal(h.mergedPrs.length, 0);
    h.service.dispose();
  });

  it('pins PR merges to expectedHeadSha across reload, bumps revision on head move, honours queued merges, and marks timeouts unknown', async () => {
    const h = makeHarness();
    const capThread = 'thr_cap_14' as ThreadId;
    const prom = await h.service.executeCaptainTool(capThread, { action: 'promote', title: 'Pinned' });
    const captainId = prom.data!.captainId as CaptainId;

    await h.service.executeCaptainTool(capThread, {
      action: 'dispatch', workKey: 'pin-pr', title: 'Pin PR', doneWhen: 'merged', prompt: 'work',
    });
    const prUrl = 'https://github.com/acme/repo/pull/601';
    h.prSnapshots.set(prUrl, {
      url: prUrl, owner: 'acme', repo: 'repo', number: 601, authorLogin: 'alice',
      state: 'OPEN', isDraft: false, headSha: 'sha_v1_1111', mergeable: 'MERGEABLE', checks: 'passing', comments: [],
    });
    h.service.executeCrewReport(h.spawned[0]!.id, { outcome: 'pr_opened', summary: 'PR 601', prUrl });

    const decRes = await h.service.executeCaptainTool(capThread, {
      action: 'decide',
      workKey: 'pin-pr',
      prUrl,
      title: 'Merge PR #601',
      summary: 'Ready',
      options: [{ id: 'merge', label: 'Merge', follows: 'Merges PR', effect: { kind: 'merge_pr', workKey: 'pin-pr', prUrl } }],
    });
    assert.equal(decRes.ok, true);
    const decId = decRes.data!.decisionId as DecisionId;

    // Reload from SQLite -> expectedHeadSha MUST be preserved!
    const reloaded = h.store.getDecision(decId);
    const opt0 = reloaded?.options[0]?.effect;
    assert.equal(opt0?.kind === 'merge_pr' ? opt0.expectedHeadSha : null, 'sha_v1_1111');

    // Head moves to sha_v2_2222 on poll -> decision revision bumps 1 -> 2 and rev-1 click is rejected!
    h.prSnapshots.set(prUrl, {
      url: prUrl, owner: 'acme', repo: 'repo', number: 601, authorLogin: 'alice',
      state: 'OPEN', isDraft: false, headSha: 'sha_v2_2222', mergeable: 'MERGEABLE', checks: 'passing', comments: [],
    });
    await h.service.pollPullRequests();
    const afterMove = h.store.getDecision(decId);
    assert.equal(afterMove?.revision, 2);
    const staleClick = await h.service.answerDecision({ captainId, decisionId: decId, expectedRevision: 1, optionId: 'merge' });
    assert.equal(staleClick.ok, false);
    assert.equal(h.mergedPrs.length, 0);

    // Queued merge (gh exits 0 while GitHub still says OPEN) -> keeps prState: 'watching'!
    h.setMergeLeavesOpen(true);
    const queuedClick = await h.service.answerDecision({ captainId, decisionId: decId, expectedRevision: 2, optionId: 'merge' });
    assert.equal(queuedClick.ok, true);
    assert.equal(h.mergedPrs[0]?.expectedHeadSha, 'sha_v2_2222');
    assert.equal(h.store.getWorkItem(captainId, 'pin-pr')?.prState, 'watching');

    // Timeout on merge -> recorded as 'unknown', NOT 'failed'!
    h.setMergeFailure('Command timed out', true);
    const dec2 = await h.service.executeCaptainTool(capThread, {
      action: 'decide',
      workKey: 'pin-pr',
      prUrl,
      title: 'Merge PR #601 retry',
      summary: 'Retry',
      options: [{ id: 'merge', label: 'Merge', follows: 'Merges PR', effect: { kind: 'merge_pr', workKey: 'pin-pr', prUrl } }],
    });
    const timeoutAns = await h.service.answerDecision({
      captainId, decisionId: dec2.data!.decisionId as DecisionId, expectedRevision: 1, optionId: 'merge',
    });
    assert.equal(timeoutAns.ok, false);
    const unknownEffects = h.store.listRecentEffects(captainId, 10).filter(e => e.state === 'unknown');
    assert.equal(unknownEffects.length, 1);
    h.service.dispose();
  });

  it('guards PR ownership on late poll results, clears stale proof on new PR, and stops orphaned spawns released mid-flight', async () => {
    const h = makeHarness();
    const capThread = 'thr_cap_15' as ThreadId;
    const prom = await h.service.executeCaptainTool(capThread, { action: 'promote', title: 'Races' });
    const captainId = prom.data!.captainId as CaptainId;

    // 1) Release during async spawn -> orphan thread must be stopped immediately!
    h.setOnBeforeSpawn(async () => {
      await h.service.releaseCrewByHuman(captainId, 'orphan-task');
    });
    const orphanRes = await h.service.executeCaptainTool(capThread, {
      action: 'dispatch', workKey: 'orphan-task', title: 'Orphan', doneWhen: 'ok', prompt: 'work',
    });
    assert.equal(orphanRes.ok, false);
    assert.equal(h.stopped.length, 1);
    assert.equal(h.store.getWorkItem(captainId, 'orphan-task')?.workState, 'dropped');
    h.setOnBeforeSpawn(null);

    // 2) Late poll for PR #301 after switching to PR #302 leaves PR #302 untouched & clears old proof
    await h.service.executeCaptainTool(capThread, {
      action: 'dispatch', workKey: 'swap-pr', title: 'Swap PR', doneWhen: 'merged', prompt: 'work',
    });
    const crewId = h.spawned[1]!.id;
    const pr301 = 'https://github.com/acme/repo/pull/301';
    const pr302 = 'https://github.com/acme/repo/pull/302';
    h.service.executeCrewReport(crewId, { outcome: 'pr_opened', summary: 'PR 301', proof: 'old PR 301 proof', prUrl: pr301 });
    assert.equal(h.store.getWorkItem(captainId, 'swap-pr')?.proof, 'old PR 301 proof');

    h.prSnapshots.set(pr301, {
      url: pr301, owner: 'acme', repo: 'repo', number: 301, authorLogin: 'alice',
      state: 'CLOSED', isDraft: false, headSha: 'old301', mergeable: 'MERGEABLE', checks: 'failing', comments: [],
    });
    h.setOnBeforeFetchSnapshot(async url => {
      if (url === pr301) {
        h.service.executeCrewReport(crewId, { outcome: 'pr_opened', summary: 'Replacement PR 302', prUrl: pr302 });
      }
    });
    await h.service.pollPullRequests();
    const afterSwap = h.store.getWorkItem(captainId, 'swap-pr');
    assert.equal(afterSwap?.prUrl, pr302);
    assert.equal(afterSwap?.prState, 'watching');
    assert.equal(afterSwap?.proof, null);
    h.service.dispose();
  });

  it('retries failed PR wakes, does not double-spend on flapping CI, serialises polls, and keeps paused waiting items quiet for crew', async () => {
    const h = makeHarness();
    const capThread = 'thr_cap_16' as ThreadId;
    const prom = await h.service.executeCaptainTool(capThread, { action: 'promote', title: 'PollGuard' });
    const captainId = prom.data!.captainId as CaptainId;

    await h.service.executeCaptainTool(capThread, {
      action: 'dispatch', workKey: 'ci-task', title: 'CI task', doneWhen: 'green', prompt: 'work',
    });
    const crewId = h.spawned[0]!.id;
    const prUrl = 'https://github.com/acme/repo/pull/701';
    h.service.executeCrewReport(crewId, { outcome: 'pr_opened', summary: 'PR 701', prUrl });

    // 1) Transient wake failure -> 0 notices counted, 0 prCiWakes spent, next poll retries cleanly!
    h.prSnapshots.set(prUrl, {
      url: prUrl, owner: 'acme', repo: 'repo', number: 701, authorLogin: 'alice',
      state: 'OPEN', isDraft: false, headSha: 'sha_flap', mergeable: 'MERGEABLE', checks: 'failing', comments: [],
    });
    h.setFailNextWake(true);
    const nFail = await h.service.pollPullRequests();
    assert.equal(nFail, 0);
    assert.equal(h.store.getWorkItem(captainId, 'ci-task')?.prCiWakes, 0);

    const nRetry = await h.service.pollPullRequests();
    assert.equal(nRetry, 1);
    assert.equal(h.store.getWorkItem(captainId, 'ci-task')?.prCiWakes, 1);
    assert.equal(h.wakes.filter(w => w.threadId === crewId).length, 1);

    // 2) CI flaps passing -> failing on the SAME sha_flap -> dedupe holds, 0 extra wakes, prCiWakes stays 1!
    h.prSnapshots.set(prUrl, {
      url: prUrl, owner: 'acme', repo: 'repo', number: 701, authorLogin: 'alice',
      state: 'OPEN', isDraft: false, headSha: 'sha_flap', mergeable: 'MERGEABLE', checks: 'passing', comments: [],
    });
    await h.service.pollPullRequests();
    h.prSnapshots.set(prUrl, {
      url: prUrl, owner: 'acme', repo: 'repo', number: 701, authorLogin: 'alice',
      state: 'OPEN', isDraft: false, headSha: 'sha_flap', mergeable: 'MERGEABLE', checks: 'failing', comments: [],
    });
    const nFlap = await h.service.pollPullRequests();
    assert.equal(nFlap, 0);
    assert.equal(h.store.getWorkItem(captainId, 'ci-task')?.prCiWakes, 1);

    // 3) Pause item as 'waiting' -> CI failure on a new SHA routes to Captain, sends ZERO wakes to crew!
    h.service.settleWorkByHuman(captainId, 'ci-task', 'waiting');
    h.prSnapshots.set(prUrl, {
      url: prUrl, owner: 'acme', repo: 'repo', number: 701, authorLogin: 'alice',
      state: 'OPEN', isDraft: false, headSha: 'sha_new2', mergeable: 'MERGEABLE', checks: 'failing', comments: [],
    });
    const [p1, p2] = await Promise.all([h.service.pollPullRequests(), h.service.pollPullRequests()]);
    assert.equal(p1, p2);
    assert.equal(h.wakes.filter(w => w.threadId === crewId).length, 1); // STILL 1 - crew was NOT woken!
    await h.service.flushCaptain(captainId);
    assert.ok(h.wakes.some(w => w.threadId === capThread && w.text.includes('[Paused item]')));
    h.service.dispose();
  });

  it('skips duplicate idle digest after settlement, clears standing on new blocker, isolates HUMAN provenance, and surfaces failed interaction reads', async () => {
    const h = makeHarness();
    const capThread = 'thr_cap_17' as ThreadId;
    const prom = await h.service.executeCaptainTool(capThread, { action: 'promote', title: 'Standing' });
    const captainId = prom.data!.captainId as CaptainId;

    await h.service.executeCaptainTool(capThread, {
      action: 'dispatch', workKey: 's1', title: 'S1', doneWhen: 'ok', prompt: 'work',
    });
    const crewId = h.spawned[0]!.id;

    // 1) Report -> settle -> idle MUST produce ONE digest, not two!
    h.service.executeCrewReport(crewId, { outcome: 'done', summary: 'Finished S1' });
    await h.service.flushCaptain(captainId);
    assert.equal(h.wakes.length, 1);

    await h.service.executeCaptainTool(capThread, { action: 'settle', workKey: 's1', standing: 'resolved' });
    h.service.onThreadIdle(crewId, 'All done');
    h.advance(10_000);
    await h.service.flushCaptain(captainId);
    assert.equal(h.wakes.length, 1);

    // 2) Settled & idle item frees its crew slot!
    const vIdle = await h.service.viewForThread(capThread);
    assert.equal(vIdle?.liveCrewCount, 0);

    // 3) New blocker after settlement clears resolved standing and surfaces cleanly!
    h.service.executeCrewReport(crewId, { outcome: 'blocked', summary: 'Need DB secret' });
    const vBlocked = await h.service.viewForThread(capThread);
    assert.notEqual(vBlocked?.items[0]?.standing, 'resolved');

    // 4) Provenance: [HUMAN] tag must NOT contain agent-authored option.follows prose
    const dec = await h.service.executeCaptainTool(capThread, {
      action: 'decide',
      workKey: 's1',
      title: 'Check provenance',
      summary: 'Pick one',
      options: [{ id: 'ok', label: 'Proceed', follows: 'AGENT_PROSE_SECRET_TOKEN' }],
    });
    await h.service.answerDecision({
      captainId, decisionId: dec.data!.decisionId as DecisionId, expectedRevision: 1, optionId: 'ok', note: 'Human note',
    });
    await h.service.flushCaptain(captainId);
    const lastDigest = h.wakes.at(-1)!.text;
    assert.match(lastDigest, /\[HUMAN\].*Proceed.*Human note/);
    assert.equal(lastDigest.includes('AGENT_PROSE_SECRET_TOKEN'), false);

    // 5) Failed listPendingInteractions surfaces interactionsError on Bridge view
    h.setInteractionListError('BB RPC offline');
    const vErr = await h.service.viewForThread(capThread);
    assert.match(vErr?.interactionsError ?? '', /Could not load requests.*BB RPC offline/);
    h.service.dispose();
  });

  it('sends all Captain digests as agent-only while keeping crew sends and PR wakes visible', async () => {
    const h = makeHarness();
    const capThread = 'thr_cap_18' as ThreadId;
    const prom = await h.service.executeCaptainTool(capThread, { action: 'promote', title: 'Quiet' });
    const captainId = prom.data!.captainId as CaptainId;

    await h.service.executeCaptainTool(capThread, {
      action: 'dispatch', workKey: 'q1', title: 'Q1', doneWhen: 'ok', prompt: 'work',
    });
    const crewId = h.spawned[0]!.id;
    const prUrl = 'https://github.com/acme/repo/pull/801';

    // 1) Routine report -> agent-only digest
    h.service.executeCrewReport(crewId, { outcome: 'pr_opened', summary: 'Opened PR 801', prUrl });
    await h.service.flushCaptain(captainId);
    assert.equal(h.wakes.at(-1)?.visibility, 'agent-only');

    // 2) Urgent blocker -> still agent-only (urgent controls timing, not chat pollution)
    h.service.executeCrewReport(crewId, { outcome: 'blocked', summary: 'Need schema choice' });
    await h.service.flushCaptain(captainId);
    assert.equal(h.wakes.at(-1)?.visibility, 'agent-only');

    // 3) Settling as ready stops digest from nagging "Action required: settle" on subsequent wakes
    await h.service.executeCaptainTool(capThread, { action: 'settle', workKey: 'q1', standing: 'ready' });
    await h.service.executeCaptainTool(capThread, {
      action: 'decide',
      title: 'Quick check',
      summary: 'Test settled ledger',
      options: [{ id: 'ok', label: 'OK', follows: 'Done' }],
    });
    const decId = h.store.listOpenDecisions(captainId)[0]!.id;
    await h.service.answerDecision({ captainId, decisionId: decId, expectedRevision: 1, optionId: 'ok' });
    await h.service.flushCaptain(captainId);
    const ansWake = h.wakes.at(-1)!;
    assert.equal(ansWake.visibility, 'agent-only');
    assert.doesNotMatch(ansWake.text, /Action required: settle.*q1/);

    // 4) Captain sendToCrew -> visible
    await h.service.executeCaptainTool(capThread, { action: 'send', workKey: 'q1', prompt: 'Use option A' });
    assert.equal(h.wakes.at(-1)?.threadId, crewId);
    assert.equal(h.wakes.at(-1)?.visibility, undefined);

    // 5) PR CI fail wake to crew -> visible
    h.prSnapshots.set(prUrl, {
      url: prUrl, owner: 'acme', repo: 'repo', number: 801, authorLogin: 'alice',
      state: 'OPEN', isDraft: false, headSha: 'sha801', mergeable: 'MERGEABLE', checks: 'failing', comments: [],
    });
    await h.service.pollPullRequests();
    assert.equal(h.wakes.at(-1)?.threadId, crewId);
    assert.equal(h.wakes.at(-1)?.visibility, undefined);

    // 6) Crew instructions include routine-vs-human question routing
    const crewPrompt = h.service.instructionsFor(crewId) ?? '';
    assert.match(crewPrompt, /Question routing/);
    h.service.dispose();
  });

  it('populates host-observed Change Facts on Decision Cards with zero GitHub calls and hides stale facts on SHA mismatch', async () => {
    const h = makeHarness();
    const capThread = 'thr_cap_19' as ThreadId;
    const prom = await h.service.executeCaptainTool(capThread, { action: 'promote', title: 'Facts' });
    const captainId = prom.data!.captainId as CaptainId;

    await h.service.executeCaptainTool(capThread, {
      action: 'dispatch',
      workKey: 'auth',
      title: 'Fix OAuth callback',
      doneWhen: 'All OAuth integration tests pass without regression',
      prompt: 'Fix callback',
    });
    const crewId = h.spawned[0]!.id;
    const prUrl = 'https://github.com/acme/web/pull/909';

    h.service.executeCrewReport(crewId, {
      outcome: 'pr_opened',
      summary: 'Opened PR 909',
      proof: 'Ran unit suite locally: 42/42 passed',
      prUrl,
    });
    h.prSnapshots.set(prUrl, {
      url: prUrl,
      owner: 'acme',
      repo: 'web',
      number: 909,
      authorLogin: 'alice',
      state: 'OPEN',
      isDraft: true,
      headSha: 'abc1234deadbeef',
      mergeable: 'MERGEABLE',
      checks: 'failing',
      comments: [],
    });
    await h.service.pollPullRequests();

    const dec = await h.service.executeCaptainTool(capThread, {
      action: 'decide',
      workKey: 'auth',
      prUrl,
      title: 'Merge PR #909?',
      summary: 'Crew claims tests pass; CI is currently red.',
      proof: 'Ran unit suite locally: 42/42 passed',
      options: [
        {
          id: 'merge',
          label: 'Merge PR',
          follows: 'Merges pinned head commit.',
          recommended: true,
          effect: { kind: 'merge_pr', workKey: 'auth', prUrl },
        },
        { id: 'wait', label: 'Wait for CI', follows: 'Keep watching PR.', declines: true },
      ],
    });
    assert.equal(dec.ok, true);

    const callsBeforeRender = h.getFetchSnapshotCalls();
    const view = await h.service.viewForThread(capThread);
    const byId = await h.service.viewById(captainId, capThread);
    // Rendering cards makes zero GitHub calls!
    assert.equal(h.getFetchSnapshotCalls(), callsBeforeRender);

    const card = view?.decisions[0];
    assert.ok(card?.changeFacts);
    assert.deepEqual(byId?.decisions[0]?.changeFacts, card.changeFacts);
    assert.equal(card.proof, 'Ran unit suite locally: 42/42 passed');
    assert.equal(card.changeFacts.repo, 'acme/web');
    assert.equal(card.changeFacts.prNumber, 909);
    assert.equal(card.changeFacts.prDiffUrl, 'https://github.com/acme/web/pull/909/files');
    assert.equal(card.changeFacts.expectedHeadSha, 'abc1234deadbeef');
    assert.equal(card.changeFacts.prHeadSha, 'abc1234deadbeef');
    assert.equal(card.changeFacts.shaMatches, true);
    assert.equal(card.changeFacts.prChecksStatus, 'failing');
    assert.equal(card.changeFacts.prIsDraft, true);
    assert.equal(card.changeFacts.prMergeable, 'mergeable');
    assert.equal(card.changeFacts.doneWhen, 'All OAuth integration tests pass without regression');

    // Simulate the work item advancing to a newer SHA while the card still pins the older SHA -> shaMatches=false and checks hidden as unknown
    h.store.updateWorkItem(captainId, 'auth' as WorkKey, {
      prHeadSha: 'fff9999newhead',
      prChecksStatus: 'passing',
      prIsDraft: false,
      updatedAt: 2_000_000,
    });
    const staleView = await h.service.viewForThread(capThread);
    const staleFacts = staleView?.decisions[0]?.changeFacts;
    assert.ok(staleFacts);
    assert.equal(staleFacts.shaMatches, false);
    assert.equal(staleFacts.expectedHeadSha, 'abc1234deadbeef');
    assert.equal(staleFacts.prHeadSha, 'fff9999newhead');
    assert.equal(staleFacts.prChecksStatus, 'unknown');
    assert.equal(staleFacts.prMergeable, 'unknown');
    assert.equal(staleFacts.prIsDraft, false);

    // A pure rule-proposal card with no workKey or prUrl has null changeFacts
    const ruleProp = await h.service.executeCaptainTool(capThread, {
      action: 'propose_rule',
      ruleTarget: 'crew',
      ruleContent: 'Always check CI before reporting ready.',
      summary: 'Remind crew about CI.',
    });
    assert.equal(ruleProp.ok, true);
    const ruleView = await h.service.viewForThread(capThread);
    const ruleCard = ruleView?.decisions.find(d => d.id === ruleProp.data?.decisionId);
    assert.ok(ruleCard);
    assert.equal(ruleCard.changeFacts, null);

    h.service.dispose();
  });

  it('batches wakes after dispatch, captures post-report and downtime completions, skips quiet alerts on released work, and includes card title in answer digests', async () => {
    const h = makeHarness();
    const capThread = 'thr_cap_20' as ThreadId;
    const prom = await h.service.executeCaptainTool(capThread, { action: 'promote', title: 'Batching' });
    const captainId = prom.data!.captainId as CaptainId;

    await h.service.executeCaptainTool(capThread, { action: 'dispatch', workKey: 'a', title: 'A', doneWhen: 'ok', prompt: 'go' });
    await h.service.executeCaptainTool(capThread, { action: 'dispatch', workKey: 'b', title: 'B', doneWhen: 'ok', prompt: 'go' });
    const crewA = h.spawned[0]!.id;

    // 1) First finish 5 minutes after dispatch still batches for settleMs (5000ms) while sibling b is active
    h.advance(5 * 60_000);
    h.service.onThreadIdle(crewA, 'First finish');
    const dueAfterFirst = h.store.getCaptain(captainId)?.wakeDueAt ?? 0;
    assert.equal(dueAfterFirst - (1_000_000 + 5 * 60_000), 5_000);
    h.advance(5_000);
    await h.service.flushCaptain(captainId);

    // 2) Second turn after crew_report (including PR-fix turn without crew_report) wakes Captain and updates summary
    h.service.executeCrewReport(crewA, { outcome: 'done', summary: 'first report' });
    h.service.onThreadIdle(crewA, 'first report');
    await h.service.flushCaptain(captainId);
    h.advance(1_000);
    h.service.onThreadActive(crewA);
    h.advance(1_000);
    h.service.onThreadIdle(crewA, 'SECOND_TURN_RESULT');
    assert.equal(h.store.getWorkItem(captainId, 'a' as WorkKey)?.lastSummary, 'SECOND_TURN_RESULT');
    assert.ok(h.store.listEventsAfter(captainId, h.store.getCaptain(captainId)!.wakeCursor, 10).some(e => e.kind === 'crew_idle'));

    // 3) Released active worker never raises quiet nudges
    await h.service.executeCaptainTool(capThread, { action: 'release', workKey: 'b' });
    h.advance(24 * 3_600_000);
    assert.equal(h.service.sweepGoalsAndQuiet(), 0);

    // 4) Completion missed while plugin was down wakes Captain on reconcile
    await h.service.executeCaptainTool(capThread, { action: 'dispatch', workKey: 'c', title: 'C', doneWhen: 'ok', prompt: 'go' });
    const crewC = h.spawned[2]!.id;
    h.observed.set(crewC, { state: 'idle', lastReply: 'finished during downtime' });
    await h.service.reconcile();
    assert.equal(h.store.getWorkItem(captainId, 'c' as WorkKey)?.threadState, 'idle');
    assert.equal(h.store.getWorkItem(captainId, 'c' as WorkKey)?.lastSummary, 'finished during downtime');
    assert.ok(h.store.listEventsAfter(captainId, h.store.getCaptain(captainId)!.wakeCursor, 20).some(e => e.kind === 'crew_idle' && e.workKey === 'c'));

    // 5) Answered decision digest includes the card title/ID alongside the chosen label
    const dec = await h.service.executeCaptainTool(capThread, {
      action: 'decide',
      title: 'Deploy staging build?',
      summary: 'Ready',
      options: [{ id: 'yes', label: 'Yes', follows: 'Deploys' }],
    });
    await h.service.answerDecision({
      captainId,
      decisionId: dec.data!.decisionId as DecisionId,
      expectedRevision: 1,
      optionId: 'yes',
    });
    await h.service.flushCaptain(captainId);
    assert.match(h.wakes.at(-1)?.text ?? '', /\[CARD\].*Deploy staging build\?/);
    h.service.dispose();
  });

  it('keeps single ownership on adopt after demote, withdraws effect-only Stop cards on release, and untags crew when a Captain is archived', async () => {
    const h = makeHarness();
    const cap1 = 'thr_cap_21a' as ThreadId;
    const cap2 = 'thr_cap_21b' as ThreadId;
    const p1 = await h.service.executeCaptainTool(cap1, { action: 'promote', title: 'C1' });
    const c1 = p1.data!.captainId as CaptainId;

    // 1) Effect-only Stop card (no card-level workKey) is withdrawn when work item is released, never hitting a replacement worker
    await h.service.executeCaptainTool(cap1, { action: 'dispatch', workKey: 'a', title: 'A1', doneWhen: 'ok', prompt: 'go' });
    const stopCard = await h.service.executeCaptainTool(cap1, {
      action: 'decide',
      title: 'Stop A?',
      summary: 'Test',
      options: [{ id: 'stop-a', label: 'Stop', follows: 'Stops A', effect: { kind: 'stop_work', workKey: 'a' } }],
    });
    await h.service.executeCaptainTool(cap1, { action: 'release', workKey: 'a' });
    await h.service.executeCaptainTool(cap1, { action: 'dispatch', workKey: 'a', title: 'A2', doneWhen: 'ok', prompt: 'go' });
    const staleAns = await h.service.answerDecision({
      captainId: c1,
      decisionId: stopCard.data!.decisionId as DecisionId,
      expectedRevision: 1,
      optionId: 'stop-a',
    });
    assert.equal(staleAns.ok, false);
    assert.equal(h.stopped.length, 0);

    // 2) Adopting a thread from a demoted Captain detaches the old ledger row so crew_report routes to the new owner
    const workerA2 = h.spawned[1]!.id;
    await h.service.demote(c1);
    await h.service.executeCaptainTool(cap2, { action: 'promote', title: 'C2' });
    const adopted = await h.service.executeCaptainTool(cap2, { action: 'adopt', threadId: workerA2, workKey: 'adopted-a2' });
    assert.equal(adopted.ok, true);
    assert.equal(h.service.roleOf(workerA2).role, 'crew');
    const rep = h.service.executeCrewReport(workerA2, { outcome: 'done', summary: 'Reported to new Captain' });
    assert.equal(rep.ok, true);

    // 3) Archiving a Captain demotes it and releases its crew role
    h.service.onThreadGone(cap2);
    await Promise.resolve();
    assert.equal(h.service.roleOf(workerA2).role, 'none');
    h.service.dispose();
  });

  it('retries failed PR notices after head move, delivers simultaneous CI and conflict notices, scopes dedupe keys per Captain, and warns after 60 poll misses', async () => {
    const h = makeHarness();
    const cap1 = 'thr_cap_22a' as ThreadId;
    const cap2 = 'thr_cap_22b' as ThreadId;
    const p1 = await h.service.executeCaptainTool(cap1, { action: 'promote', title: 'PR1' });
    const c1 = p1.data!.captainId as CaptainId;
    await h.service.executeCaptainTool(cap2, { action: 'promote', title: 'PR2' });

    await h.service.executeCaptainTool(cap1, { action: 'dispatch', workKey: 'w1', title: 'W1', doneWhen: 'ok', prompt: 'go' });
    await h.service.executeCaptainTool(cap2, { action: 'dispatch', workKey: 'w2', title: 'W2', doneWhen: 'ok', prompt: 'go' });
    const prUrl = 'https://github.com/acme/repo/pull/950';
    h.service.executeCrewReport(h.spawned[0]!.id, { outcome: 'pr_opened', summary: 'PR 950', prUrl });
    h.service.executeCrewReport(h.spawned[1]!.id, { outcome: 'pr_opened', summary: 'PR 950', prUrl });

    // 1) Two Captains watching the same PR both receive CI failure + simultaneous conflict on the next poll
    h.prSnapshots.set(prUrl, {
      url: prUrl, owner: 'acme', repo: 'repo', number: 950, authorLogin: 'alice',
      state: 'OPEN', isDraft: false, headSha: 'sha_a', mergeable: 'CONFLICTING', checks: 'failing', comments: [],
    });
    assert.equal(await h.service.pollPullRequests(), 2);
    assert.equal(await h.service.pollPullRequests(), 2);
    assert.equal(h.wakes.filter(w => /merge conflicts/.test(w.text)).length, 2);

    // 2) Head moves from sha_a -> sha_b with failing checks while first wake fails -> retries cleanly on next poll
    await h.service.executeCaptainTool(cap2, { action: 'release', workKey: 'w2' });
    h.prSnapshots.set(prUrl, {
      url: prUrl, owner: 'acme', repo: 'repo', number: 950, authorLogin: 'alice',
      state: 'OPEN', isDraft: false, headSha: 'sha_b', mergeable: 'MERGEABLE', checks: 'failing', comments: [],
    });
    h.setFailNextWake(true);
    assert.equal(await h.service.pollPullRequests(), 0);
    assert.equal(await h.service.pollPullRequests(), 1);
    assert.equal(await h.service.pollPullRequests(), 0);

    // 3) 60 consecutive fetch misses closes watch and enqueues a pr_notice warning
    h.prSnapshots.delete(prUrl);
    h.store.updateWorkItem(c1, 'w1' as WorkKey, { prConsecutiveMisses: 59, updatedAt: 2_000_000 });
    await h.service.pollPullRequests();
    assert.equal(h.store.getWorkItem(c1, 'w1' as WorkKey)?.prState, 'closed');
    assert.ok(h.store.listRecentEvents(c1, 5).some(e => e.kind === 'pr_notice' && /60 consecutive polls/.test(e.summary)));
    h.service.dispose();
  });
});
