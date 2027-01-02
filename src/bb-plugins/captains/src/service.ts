import {
  appendMemoryLine,
  cleanStatusLine,
  DEFAULT_MAX_CREW,
  DEFAULT_MAX_HOLD_MS,
  DEFAULT_SETTLE_MS,
  editMemoryExact,
  isGuardrailBreached,
  isMetricTargetMet,
  MEMORY_MAX_CHARS,
  parseWorkKey,
  projectStanding,
  REVIEW_ROUND_CAP,
  RULES_MAX_CHARS,
  type Captain,
  type CaptainEventKind,
  type CaptainId,
  type Decision,
  type DecisionId,
  type DecisionOption,
  type DeclaredStanding,
  type Goal,
  type ThreadId,
  type WorkItem,
  type WorkKey,
} from './domain.ts';
import {
  computeWakeDueAt,
  countLiveCrew,
  evaluateGoalNudges,
  findNewlyQuietCrew,
  hasDuplicateOptionIds,
  planDecisionAnswer,
  planWakeFlush,
} from './engine.ts';
import type {
  CaptainBridgeView,
  ChangeFactsView,
  DecisionView,
  EffectView,
  GoalView,
  RelayedInteractionView,
  WorkItemView,
} from './format.ts';
import { resolveSharedModel } from './format.ts';
import { evaluatePrSnapshot, parseGitHubPrUrl, prEvaluationToPatch, type PrPoller } from './pr-watcher.ts';
import { buildCaptainInstructions, buildCrewInstructions, DEFAULT_CAPTAIN_RULES, DEFAULT_CREW_RULES, renderWakeDigest } from './prompts.ts';
import type { CaptainStore } from './store.ts';
import type { CaptainToolInput, CrewMemoryToolInput, CrewReportToolInput } from './tool.ts';

export interface Outcome {
  readonly ok: boolean;
  readonly text: string;
  readonly data?: Readonly<Record<string, unknown>>;
}

export interface SpawnCrewRequest {
  readonly captainId: CaptainId;
  readonly captainThreadId: ThreadId;
  readonly workKey: WorkKey;
  readonly title: string;
  readonly prompt: string;
  readonly isolation: 'worktree' | 'reuse';
  readonly baseBranch: string | null;
  readonly providerId: string | null;
  readonly model: string | null;
}

export interface ObservedThread {
  readonly state: 'working' | 'idle' | 'failed' | 'gone';
  readonly title?: string;
  readonly lastReply?: string | null;
  readonly error?: string | null;
}

export interface AgentsPort {
  getThreadInfo(threadId: ThreadId): Promise<{ title: string; projectId: string; environmentId: string | null; providerId: string } | null>;
  spawnCrew(req: SpawnCrewRequest): Promise<ThreadId>;
  tagThread(threadId: ThreadId, metadata: Record<string, unknown>): Promise<void>;
  wake(
    threadId: ThreadId,
    text: string,
    opts?: { readonly senderThreadId?: ThreadId; readonly visibility?: 'agent-only' },
  ): Promise<void>;
  stop(threadId: ThreadId): Promise<void>;
  readOutput(threadId: ThreadId): Promise<string | null>;
  observe(threadId: ThreadId): Promise<ObservedThread>;
  findCrewByWorkKey(captainId: CaptainId, workKey: WorkKey): Promise<ThreadId | null>;
  listPendingInteractions(threadId: ThreadId): Promise<
    | { readonly ok: true; readonly interactions: readonly Omit<RelayedInteractionView, 'workKey' | 'workTitle'>[] }
    | { readonly ok: false; readonly error: string }
  >;
  respondInteraction(
    threadId: ThreadId,
    interactionId: string,
    payload: {
      readonly kind?: RelayedInteractionView['kind'];
      readonly questionId?: string | null;
      readonly optionId?: string;
      readonly text?: string;
      readonly approve?: boolean;
    },
  ): Promise<{ ok: true; alreadyResolved?: boolean } | { ok: false; error: string }>;
}

export interface ServiceDeps {
  readonly store: CaptainStore;
  readonly agents: AgentsPort;
  readonly prPoller: PrPoller;
  readonly now: () => number;
  readonly newId: () => string;
  readonly defaults: () => Promise<{ maxCrew: number; settleMs: number; maxHoldMs: number }>;
  readonly log: (msg: string) => void;
  readonly changed: (captainId: CaptainId) => void;
  readonly directive: (captainId: CaptainId) => string;
}

const MAX_OUTPUT_PREVIEW = 3500;

function buildChangeFacts(d: Decision, item: WorkItem | null): ChangeFactsView | null {
  const mergeOpt = d.options.find(o => o.effect?.kind === 'merge_pr');
  const expectedHeadSha = mergeOpt?.effect?.kind === 'merge_pr' ? (mergeOpt.effect.expectedHeadSha ?? null) : null;
  const rawPrUrl = d.prUrl ?? item?.prUrl ?? null;
  if (!item && !rawPrUrl) return null;

  const parsed = rawPrUrl ? parseGitHubPrUrl(rawPrUrl) : null;
  const itemParsed = item?.prUrl ? parseGitHubPrUrl(item.prUrl) : null;
  const prMatchesItem = Boolean(item && parsed && itemParsed && parsed.canonicalUrl === itemParsed.canonicalUrl);
  const prHeadSha = prMatchesItem && item ? item.prHeadSha : null;
  const shaMatches = expectedHeadSha ? Boolean(prHeadSha && prHeadSha === expectedHeadSha) : true;
  const exposeObservedPr = prMatchesItem && shaMatches && item !== null;

  return {
    repo: parsed ? `${parsed.owner}/${parsed.repo}` : null,
    prNumber: parsed?.number ?? (prMatchesItem && item ? item.prNumber : null),
    prUrl: parsed?.canonicalUrl ?? rawPrUrl,
    prDiffUrl: parsed ? `${parsed.canonicalUrl}/files` : null,
    prState: prMatchesItem && item ? item.prState : 'none',
    prIsDraft: exposeObservedPr ? item.prIsDraft : false,
    prChecksStatus: exposeObservedPr ? item.prChecksStatus : 'unknown',
    prMergeable: exposeObservedPr ? item.prMergeable : 'unknown',
    prHeadSha,
    expectedHeadSha,
    shaMatches,
    doneWhen: item?.doneWhen ?? null,
  };
}

export function createCaptainService(deps: ServiceDeps) {
  const { store, agents, prPoller, now, newId, defaults, log, changed } = deps;
  const timers = new Map<CaptainId, ReturnType<typeof setTimeout>>();
  const flushing = new Set<CaptainId>();
  let activePrPoll: Promise<number> | null = null;

  function clearTimer(captainId: CaptainId) {
    const t = timers.get(captainId);
    if (t !== undefined) {
      clearTimeout(t);
      timers.delete(captainId);
    }
  }

  function scheduleFlush(captainId: CaptainId) {
    clearTimer(captainId);
    const captain = store.getCaptain(captainId);
    if (!captain || captain.demotedAt !== null || captain.wakeDueAt === null) return;
    const delay = Math.max(0, captain.wakeDueAt - now());
    const timer = setTimeout(() => {
      timers.delete(captainId);
      void flushCaptain(captainId);
    }, delay);
    if (typeof timer === 'object' && 'unref' in timer && typeof timer.unref === 'function') {
      timer.unref();
    }
    timers.set(captainId, timer);
  }

  function enqueueCaptainEvent(input: {
    readonly captainId: CaptainId;
    readonly kind: CaptainEventKind;
    readonly workKey: WorkKey | null;
    readonly urgent: boolean;
    readonly summary: string;
    readonly payload?: Readonly<Record<string, unknown>>;
    readonly skipWake?: boolean;
  }) {
    const ts = now();
    const captain = store.getCaptain(input.captainId);
    if (!captain || captain.demotedAt !== null) return;
    store.transaction(() => {
      store.appendEvent({
        captainId: input.captainId,
        kind: input.kind,
        workKey: input.workKey,
        urgent: input.urgent,
        summary: input.summary,
        payload: input.payload ?? {},
        at: ts,
      });
      if (!input.skipWake) {
        const items = store.listWorkItems(input.captainId);
        const hasActiveSiblings = items.some(
          i => i.key !== input.workKey && i.workState !== 'dropped' && (i.threadState === 'active' || i.threadState === 'spawning'),
        );
        const wakeDueAt = computeWakeDueAt({
          currentDueAt: captain.wakeDueAt,
          settleMs: captain.settleMs,
          maxHoldMs: captain.maxHoldMs,
          urgent: input.urgent,
          hasActiveSiblings,
          now: ts,
        });
        store.updateCaptain(input.captainId, { wakeDueAt, updatedAt: ts });
      }
    });
    changed(input.captainId);
    if (!input.skipWake) scheduleFlush(input.captainId);
  }

  async function flushCaptain(captainId: CaptainId): Promise<boolean> {
    if (flushing.has(captainId)) return false;
    const captain = store.getCaptain(captainId);
    if (!captain || captain.demotedAt !== null) return false;
    const undelivered = store.listEventsAfter(captainId, captain.wakeCursor, 100);
    const plan = planWakeFlush(captain, undelivered, now());
    if (!plan.shouldFlush || plan.upToSeq === null) {
      if (captain.wakeDueAt !== null && captain.wakeDueAt > now()) scheduleFlush(captainId);
      return false;
    }

    flushing.add(captainId);

    try {
      // Re-verify failure events before waking so BB auto-retries don't trigger duplicate replacement threads
      const items = store.listWorkItems(captainId);
      const liveCheckedEvents = await Promise.all(
        plan.events.map(async ev => {
          if (ev.kind !== 'crew_failed' || !ev.workKey) return ev;
          const item = items.find(i => i.key === ev.workKey);
          if (!item?.threadId) return ev;
          const obs = await agents.observe(item.threadId).catch(() => null);
          if (obs && obs.state === 'working') {
            store.updateWorkItem(captainId, item.key, { threadState: 'active', lastError: null, updatedAt: now() });
            return { ...ev, summary: `${ev.summary} (note: thread resumed automatically and is currently working; do not spawn a duplicate).` };
          }
          return ev;
        }),
      );

      const refreshedItems = store.listWorkItems(captainId);
      const openDecisions = store.listDecisions(captainId, 'open');
      const activeGoals = store.listGoals(captainId).filter(g => g.status === 'active');
      const digest = renderWakeDigest({
        captain,
        events: liveCheckedEvents,
        items: refreshedItems,
        openDecisions,
        activeGoals,
      });

      await agents.wake(captain.threadId, digest, { visibility: 'agent-only' });
      const latestAfter = store.listEventsAfter(captainId, plan.upToSeq, 1);
      store.updateCaptain(captainId, {
        wakeCursor: plan.upToSeq,
        wakeDueAt: latestAfter.length > 0 ? now() + captain.settleMs : null,
        updatedAt: now(),
      });
      changed(captainId);
      if (latestAfter.length > 0) scheduleFlush(captainId);
      return true;
    } catch (err) {
      log(`captains: wake delivery failed for ${captainId}: ${String(err)}`);
      store.updateCaptain(captainId, {
        wakeDueAt: now() + 15_000,
        updatedAt: now(),
      });
      scheduleFlush(captainId);
      return false;
    } finally {
      flushing.delete(captainId);
    }
  }

  /* ------------------------------ Role & Config ------------------------------ */

  function roleOf(threadId: ThreadId): { role: 'captain'; captain: Captain } | { role: 'crew'; captain: Captain; item: WorkItem } | { role: 'none' } {
    const captain = store.getCaptainByThread(threadId);
    if (captain && captain.demotedAt === null) {
      return { role: 'captain', captain };
    }
    const item = store.findWorkItemByThread(threadId);
    if (item && item.workState !== 'dropped') {
      const owner = store.getCaptain(item.captainId);
      if (owner && owner.demotedAt === null) {
        return { role: 'crew', captain: owner, item };
      }
    }
    return { role: 'none' };
  }

  function instructionsFor(threadId: ThreadId): string | null {
    const r = roleOf(threadId);
    if (r.role === 'captain') return buildCaptainInstructions(r.captain);
    if (r.role === 'crew') return buildCrewInstructions(r.captain, r.item.key);
    return null;
  }

  /* --------------------------- Captain Lifecycle --------------------------- */

  async function promote(threadId: ThreadId, titleOverride?: string): Promise<Outcome> {
    const existingRole = roleOf(threadId);
    if (existingRole.role === 'crew') {
      return { ok: false, text: `This thread is a crew worker (${existingRole.item.key}) under Captain "${existingRole.captain.title}". Release it first before promoting.` };
    }
    const existing = store.getCaptainByThread(threadId);
    const ts = now();
    if (existing) {
      if (existing.demotedAt === null) {
        return {
          ok: true,
          text: `Already active as Captain "${existing.title}" (${existing.id}).`,
          data: { captainId: existing.id, directive: deps.directive(existing.id) },
        };
      }
      store.updateCaptain(existing.id, {
        title: titleOverride?.trim() || existing.title,
        demotedAt: null,
        updatedAt: ts,
      });
      await agents.tagThread(threadId, { captainId: existing.id, captainRole: 'captain' }).catch(() => {});
      enqueueCaptainEvent({ captainId: existing.id, kind: 'promoted', workKey: null, urgent: false, summary: 'Re-promoted thread to Captain.', skipWake: true });
      return {
        ok: true,
        text: `Re-promoted to Captain "${titleOverride?.trim() || existing.title}" (${existing.id}).\n\n${buildCaptainInstructions(store.getCaptain(existing.id)!)}`,
        data: { captainId: existing.id, directive: deps.directive(existing.id) },
      };
    }

    const info = await agents.getThreadInfo(threadId);
    const cfg = await defaults();
    const id = `cap_${newId().replace(/-/g, '').slice(0, 12)}`;
    const title = titleOverride?.trim() || info?.title?.trim() || 'Captain';
    const captain: Captain = {
      id,
      threadId,
      title,
      statusLine: 'Ready for work',
      settledAt: null,
      wakeCursor: 0,
      wakeDueAt: null,
      maxCrew: cfg.maxCrew || DEFAULT_MAX_CREW,
      settleMs: cfg.settleMs || DEFAULT_SETTLE_MS,
      maxHoldMs: cfg.maxHoldMs || DEFAULT_MAX_HOLD_MS,
      rulesCaptain: DEFAULT_CAPTAIN_RULES,
      rulesCrew: DEFAULT_CREW_RULES,
      rulesRevision: 1,
      memory: '',
      memoryRevision: 1,
      createdAt: ts,
      updatedAt: ts,
      demotedAt: null,
    };
    store.createCaptain(captain);
    await agents.tagThread(threadId, { captainId: id, captainRole: 'captain' }).catch(() => {});
    enqueueCaptainEvent({ captainId: id, kind: 'promoted', workKey: null, urgent: false, summary: `Promoted thread as Captain "${title}".`, skipWake: true });
    return {
      ok: true,
      text: [
        `Promoted thread to Captain "${title}" (${id}).`,
        `Optional bridge card directive: ${deps.directive(id)}`,
        '',
        'Operating protocol (active immediately):',
        buildCaptainInstructions(captain),
      ].join('\n'),
      data: { captainId: id, directive: deps.directive(id) },
    };
  }

  async function demote(captainId: CaptainId): Promise<Outcome> {
    const captain = store.getCaptain(captainId);
    if (!captain) return { ok: false, text: `Captain ${captainId} not found.` };
    if (captain.demotedAt !== null) return { ok: true, text: `Captain "${captain.title}" is already demoted.` };
    clearTimer(captainId);
    const ts = now();
    store.updateCaptain(captainId, { demotedAt: ts, wakeDueAt: null, updatedAt: ts });
    store.appendEvent({ captainId, kind: 'demoted', workKey: null, urgent: false, summary: 'Demoted Captain back to ordinary thread.', payload: {}, at: ts });
    await agents.tagThread(captain.threadId, { captainId: null, captainRole: null }).catch(() => {});
    // Untag crew threads so they regain normal BB tools instead of being stranded with rejected crew-only tools.
    for (const item of store.listWorkItems(captainId)) {
      if (item.threadId && item.workState !== 'dropped') {
        await agents.tagThread(item.threadId, { captainId: null, captainRole: null, captainWorkKey: null }).catch(() => {});
      }
    }
    changed(captainId);
    return { ok: true, text: `Demoted Captain "${captain.title}". Existing crew threads remain intact in BB.` };
  }

  /* --------------------------- Crew & Work Ledger --------------------------- */

  function makeWorkItem(
    overrides: Pick<WorkItem, 'captainId' | 'key' | 'title' | 'doneWhen' | 'isolation' | 'threadState'>
      & Partial<WorkItem>,
    ts: number,
  ): WorkItem {
    return {
      brief: '',
      baseBranch: null,
      providerId: null,
      model: null,
      threadId: null,
      lastActiveAt: ts,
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
      createdAt: ts,
      updatedAt: ts,
      ...overrides,
    };
  }

  function finishEffect(input: {
    readonly effectId: string;
    readonly state: 'succeeded' | 'failed' | 'unknown';
    readonly note: string;
    readonly result?: Record<string, unknown>;
    readonly error?: string;
  }): { effectNote: string; effectFailure: string | null } {
    store.updateEffect(input.effectId, {
      state: input.state,
      ...(input.result ? { result: input.result } : {}),
      ...(input.error ? { error: input.error } : {}),
      updatedAt: now(),
    });
    return {
      effectNote: input.note,
      effectFailure: input.state === 'succeeded' ? null : (input.error ?? input.note.trim()),
    };
  }

  async function dispatchCrew(captain: Captain, input: {
    readonly workKey: string;
    readonly title: string;
    readonly doneWhen: string;
    readonly prompt: string;
    readonly isolation: 'worktree' | 'reuse';
    readonly baseBranch: string | null;
    readonly providerId: string | null;
    readonly model: string | null;
  }): Promise<Outcome> {
    const parsedKey = parseWorkKey(input.workKey);
    if (!parsedKey.ok) return { ok: false, text: parsedKey.error };
    const workKey = parsedKey.value;
    const ts = now();

    const items = store.listWorkItems(captain.id);
    const existing = items.find(i => i.key === workKey);
    const failedWithoutThread = existing && existing.threadState === 'failed' && existing.threadId === null;
    if (existing && existing.workState !== 'dropped' && !failedWithoutThread) {
      return {
        ok: true,
        text: `Work item \`${workKey}\` is already owned by thread ${existing.threadId ?? '(spawning)'} [${existing.threadState}/${existing.workState}]. Use action="send" to follow up instead of duplicating.`,
        data: { duplicate: true, workKey, threadId: existing.threadId },
      };
    }

    const liveCount = countLiveCrew(items);
    if (liveCount >= captain.maxCrew) {
      return {
        ok: false,
        text: `Crew concurrency cap reached (${liveCount}/${captain.maxCrew} live items). Settle or stop a finished item before dispatching more.`,
      };
    }

    const newItem = makeWorkItem(
      {
        captainId: captain.id,
        key: workKey,
        title: input.title.trim(),
        doneWhen: input.doneWhen.trim(),
        brief: input.prompt.trim(),
        isolation: input.isolation,
        baseBranch: input.baseBranch,
        providerId: input.providerId,
        model: input.model,
        threadState: 'spawning',
      },
      ts,
    );

    const claim = existing
      ? (() => {
          store.updateWorkItem(captain.id, workKey, newItem);
          return { claimed: true as const, item: newItem };
        })()
      : store.claimWorkItem(newItem);

    if (!claim.claimed) {
      return {
        ok: true,
        text: `Work item \`${workKey}\` was already claimed by ${claim.existing.threadId ?? '(spawning)'}.`,
        data: { duplicate: true, workKey, threadId: claim.existing.threadId },
      };
    }

    const effectId = `eff_${newId().replace(/-/g, '').slice(0, 12)}`;
    store.createEffect({
      id: effectId,
      captainId: captain.id,
      decisionId: null,
      workKey,
      kind: 'spawn_crew',
      state: 'intended',
      payload: { title: newItem.title, isolation: newItem.isolation },
      result: null,
      error: null,
      createdAt: ts,
      updatedAt: ts,
    });

    const crewBrief = [
      `Work key: \`${workKey}\``,
      `Goal: ${newItem.title}`,
      `Acceptance criteria (doneWhen): ${newItem.doneWhen}`,
      '',
      newItem.brief,
    ].join('\n');

    store.updateEffect(effectId, { state: 'executing', updatedAt: now() });
    try {
      const crewThreadId = await agents.spawnCrew({
        captainId: captain.id,
        captainThreadId: captain.threadId,
        workKey,
        title: `${captain.title}: ${newItem.title}`,
        prompt: crewBrief,
        isolation: input.isolation,
        baseBranch: newItem.baseBranch,
        providerId: newItem.providerId,
        model: newItem.model,
      });
      const doneAt = now();
      // Re-check ownership after async spawn so releasing/demoting mid-spawn stops the orphan immediately.
      const latestCaptain = store.getCaptain(captain.id);
      const latestItem = store.getWorkItem(captain.id, workKey);
      if (!latestCaptain || latestCaptain.demotedAt !== null || !latestItem || latestItem.workState === 'dropped') {
        await agents.stop(crewThreadId).catch(() => {});
        await agents.tagThread(crewThreadId, { captainId: null, captainRole: null, captainWorkKey: null }).catch(() => {});
        const err = `Work item \`${workKey}\` was released or Captain demoted during spawn; stopped orphaned thread ${crewThreadId}.`;
        store.updateEffect(effectId, { state: 'failed', error: err, updatedAt: doneAt });
        changed(captain.id);
        return { ok: false, text: err };
      }
      store.updateWorkItem(captain.id, workKey, {
        threadId: crewThreadId,
        threadState: 'active',
        lastActiveAt: doneAt,
        updatedAt: doneAt,
      });
      store.updateEffect(effectId, { state: 'succeeded', result: { threadId: crewThreadId }, updatedAt: doneAt });
      store.appendEvent({
        captainId: captain.id,
        kind: 'work_dispatched',
        workKey,
        urgent: false,
        summary: `Dispatched "${newItem.title}" (${newItem.isolation}) to thread ${crewThreadId}.`,
        payload: { threadId: crewThreadId, isolation: newItem.isolation },
        at: doneAt,
      });
      changed(captain.id);
      return {
        ok: true,
        text: `Dispatched \`${workKey}\` ("${newItem.title}") in ${newItem.isolation} thread ${crewThreadId}. End your turn after launching remaining independent tasks; you will wake when results arrive.`,
        data: { workKey, threadId: crewThreadId },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const failAt = now();
      store.updateWorkItem(captain.id, workKey, { threadState: 'failed', lastError: msg, updatedAt: failAt });
      store.updateEffect(effectId, { state: 'failed', error: msg, updatedAt: failAt });
      changed(captain.id);
      return { ok: false, text: `Failed to spawn crew thread for \`${workKey}\`: ${msg}` };
    }
  }

  async function sendToCrew(captain: Captain, rawKey: string, text: string): Promise<Outcome> {
    const parsedKey = parseWorkKey(rawKey);
    if (!parsedKey.ok) return { ok: false, text: parsedKey.error };
    const item = store.getWorkItem(captain.id, parsedKey.value);
    if (!item || !item.threadId) return { ok: false, text: `Work item \`${parsedKey.value}\` has no active thread.` };
    if (item.threadState === 'gone') return { ok: false, text: `Crew thread for \`${item.key}\` is archived or deleted.` };
    const ts = now();
    await agents.wake(item.threadId, text, { senderThreadId: captain.threadId });
    // New work clears stale declarations (pi-roam rule)
    store.updateWorkItem(captain.id, item.key, {
      threadState: 'active',
      workState: 'open',
      declaredStanding: null,
      lastActiveAt: ts,
      lastError: null,
      updatedAt: ts,
    });
    changed(captain.id);
    return { ok: true, text: `Sent follow-up to \`${item.key}\` (${item.threadId}). End your turn without waiting.` };
  }

  async function stopCrew(captain: Captain, rawKey: string): Promise<Outcome> {
    const parsedKey = parseWorkKey(rawKey);
    if (!parsedKey.ok) return { ok: false, text: parsedKey.error };
    const item = store.getWorkItem(captain.id, parsedKey.value);
    if (!item || !item.threadId) return { ok: false, text: `Work item \`${parsedKey.value}\` not found.` };
    await agents.stop(item.threadId);
    store.updateWorkItem(captain.id, item.key, { threadState: 'idle', updatedAt: now() });
    changed(captain.id);
    return { ok: true, text: `Stopped crew thread for \`${item.key}\` (${item.threadId}).` };
  }

  function settleWork(input: {
    readonly captain: Captain;
    readonly rawKey: string;
    readonly standing: DeclaredStanding;
    readonly summary?: string;
    readonly prUrl?: string;
  }): Outcome {
    const { captain, rawKey, standing, summary, prUrl } = input;
    const parsedKey = parseWorkKey(rawKey);
    if (!parsedKey.ok) return { ok: false, text: parsedKey.error };
    const item = store.getWorkItem(captain.id, parsedKey.value);
    if (!item || item.workState === 'dropped') return { ok: false, text: `Work item \`${parsedKey.value}\` not found or already released.` };
    const ts = now();
    const prPatch = prUrl ? buildPrWatchPatch(item, prUrl) : {};
    // Settling work NEVER stops an active PR watch (T3 Code PR #67738 lesson!)
    store.updateWorkItem(captain.id, item.key, {
      workState: standing === 'resolved' ? 'settled' : 'open',
      declaredStanding: standing,
      ...(summary ? { lastSummary: summary } : {}),
      settledAt: standing === 'resolved' ? ts : null,
      ...prPatch,
      updatedAt: ts,
    });
    changed(captain.id);
    return { ok: true, text: `Settled \`${item.key}\` as ${standing ?? 'open'}.${item.prState === 'watching' ? ' PR watch remains active.' : ''}` };
  }

  async function adoptThread(captain: Captain, threadId: ThreadId, rawKey?: string, titleOverride?: string): Promise<Outcome> {
    if (threadId === captain.threadId) return { ok: false, text: 'A Captain cannot adopt itself.' };
    const existingOwner = store.findWorkItemByThread(threadId);
    if (existingOwner && existingOwner.workState !== 'dropped') {
      const ownerCaptain = store.getCaptain(existingOwner.captainId);
      if (ownerCaptain && ownerCaptain.demotedAt === null) {
        if (existingOwner.captainId === captain.id) {
          return { ok: true, text: `Thread ${threadId} is already in this crew as \`${existingOwner.key}\`.` };
        }
        return { ok: false, text: `Thread ${threadId} already belongs to another Captain (${existingOwner.captainId}).` };
      }
    }
    const targetCaptain = store.getCaptainByThread(threadId);
    if (targetCaptain && targetCaptain.demotedAt === null) {
      return { ok: false, text: 'Cannot adopt another active Captain thread.' };
    }
    const info = await agents.getThreadInfo(threadId);
    if (!info) return { ok: false, text: `Thread ${threadId} not found.` };
    // A demoted Captain keeps its ledger row; detach it so the adopted thread has a single active owner.
    if (existingOwner) {
      store.updateWorkItem(existingOwner.captainId, existingOwner.key, {
        threadId: null,
        workState: 'dropped',
        updatedAt: now(),
      });
    }
    const obs = await agents.observe(threadId);
    const derivedKey = rawKey ?? `adopted-${threadId.replace(/[^a-z0-9]/gi, '').slice(-10).toLowerCase()}`;
    const parsedKey = parseWorkKey(derivedKey);
    if (!parsedKey.ok) return { ok: false, text: parsedKey.error };

    const ts = now();
    const item = makeWorkItem(
      {
        captainId: captain.id,
        key: parsedKey.value,
        title: titleOverride?.trim() || info.title || parsedKey.value,
        doneWhen: 'Adopted existing thread - review current status and decide next step.',
        isolation: 'adopted',
        providerId: info.providerId,
        threadId,
        threadState: obs.state === 'working' ? 'active' : obs.state === 'failed' ? 'failed' : obs.state === 'gone' ? 'gone' : 'idle',
        lastError: obs.error ?? null,
        lastSummary: obs.lastReply ? obs.lastReply.slice(0, 600) : null,
      },
      ts,
    );

    const prev = store.getWorkItem(captain.id, parsedKey.value);
    if (prev) {
      store.updateWorkItem(captain.id, parsedKey.value, item);
    } else {
      store.claimWorkItem(item);
    }
    await agents.tagThread(threadId, { captainId: captain.id, captainRole: 'crew', captainWorkKey: parsedKey.value }).catch(() => {});
    enqueueCaptainEvent({
      captainId: captain.id,
      kind: 'work_adopted',
      workKey: parsedKey.value,
      urgent: false,
      summary: `User adopted thread "${item.title}" (${threadId}) into crew as \`${item.key}\` (state: ${item.threadState}).`,
      payload: { threadId },
    });
    return { ok: true, text: `Adopted thread "${item.title}" (${threadId}) as \`${item.key}\`.` };
  }

  async function releaseCrew(captain: Captain, rawKey: string): Promise<Outcome> {
    const parsedKey = parseWorkKey(rawKey);
    if (!parsedKey.ok) return { ok: false, text: parsedKey.error };
    const item = store.getWorkItem(captain.id, parsedKey.value);
    if (!item || item.workState === 'dropped') return { ok: false, text: `Work item \`${parsedKey.value}\` not found or already released.` };
    const ts = now();
    store.updateWorkItem(captain.id, item.key, {
      workState: 'dropped',
      declaredStanding: 'resolved',
      threadId: null,
      prState: item.prState === 'watching' ? 'closed' : item.prState,
      updatedAt: ts,
    });
    // Withdraw any open decisions tied to the released work item (by card workKey or any option effect) so answering them cannot hit a replacement worker.
    for (const openDec of store.listOpenDecisions(captain.id)) {
      const targetsReleased =
        openDec.workKey === item.key
        || openDec.options.some(o => o.effect && 'workKey' in o.effect && o.effect.workKey === item.key);
      if (targetsReleased) {
        store.updateDecision(openDec.id, {
          status: 'withdrawn',
          answeredNote: `Withdrawn automatically when work item \`${item.key}\` was released.`,
          updatedAt: ts,
        });
      }
    }
    if (item.threadId) {
      await agents.tagThread(item.threadId, { captainId: null, captainRole: null, captainWorkKey: null }).catch(() => {});
    }
    enqueueCaptainEvent({
      captainId: captain.id,
      kind: 'work_released',
      workKey: item.key,
      urgent: false,
      summary: `Released "${item.title}" back to user threads; stop managing it.`,
      skipWake: false,
    });
    return { ok: true, text: `Released \`${item.key}\` back to ordinary threads.` };
  }

  async function readCrew(captain: Captain, rawKey: string): Promise<Outcome> {
    const parsedKey = parseWorkKey(rawKey);
    if (!parsedKey.ok) return { ok: false, text: parsedKey.error };
    const item = store.getWorkItem(captain.id, parsedKey.value);
    if (!item || !item.threadId) return { ok: false, text: `Work item \`${parsedKey.value}\` has no thread.` };
    const output = await agents.readOutput(item.threadId);
    const trimmed = output ? output.slice(-MAX_OUTPUT_PREVIEW) : '(no assistant output yet)';
    return {
      ok: true,
      text: `Latest output from \`${item.key}\` (${item.threadState}/${item.workState}):\n\n${trimmed}`,
    };
  }

  /* ------------------------------- Decisions ------------------------------- */

  function describeHostEffect(effect: DecisionOption['effect']): string | null {
    if (!effect || effect.kind === 'reply') return null;
    if (effect.kind === 'merge_pr') {
      const parsed = parseGitHubPrUrl(effect.prUrl);
      const prLabel = parsed ? `${parsed.owner}/${parsed.repo} #${parsed.number}` : effect.prUrl;
      const shaTag = effect.expectedHeadSha ? ` at ${effect.expectedHeadSha.slice(0, 7)}` : ' (unpinned commit - cannot merge)';
      return `Merges ${prLabel}${shaTag}`;
    }
    if (effect.kind === 'stop_work') return `Stops ${effect.workKey} immediately`;
    if (effect.kind === 'settle_work') {
      return effect.standing === 'waiting'
        ? `Pauses ${effect.workKey} for manual handling`
        : `Marks ${effect.workKey} ${effect.standing}`;
    }
    const target = effect.target === 'captain' ? 'Captain instructions' : 'crew instructions';
    return `Updates ${target}`;
  }

  function validateDecisionOptions(
    captain: Captain,
    author: Decision['author'],
    input: {
      readonly workKey?: string | null;
      readonly prUrl?: string | null;
      readonly options: readonly DecisionOption[];
    },
  ): { ok: true; workKey: WorkKey | null; prUrl: string | null; options: readonly DecisionOption[] } | { ok: false; error: string } {
    if (hasDuplicateOptionIds(input.options)) {
      return { ok: false, error: 'Decision options must have unique IDs.' };
    }
    let resolvedWorkKey = input.workKey ?? null;
    let resolvedPrUrl = input.prUrl ? (parseGitHubPrUrl(input.prUrl)?.canonicalUrl ?? input.prUrl) : null;
    const normalisedOptions: DecisionOption[] = [];

    for (const opt of input.options) {
      const eff = opt.effect;
      if (!eff || eff.kind === 'reply') {
        normalisedOptions.push(opt);
        continue;
      }
      if (author === 'crew') {
        return { ok: false, error: `Crew decisions cannot attach host effect "${eff.kind}". Report the PR or blocker and let the Captain raise host actions.` };
      }
      if (eff.kind === 'merge_pr') {
        if (resolvedWorkKey && resolvedWorkKey !== eff.workKey) {
          return { ok: false, error: `Decision workKey (${resolvedWorkKey}) does not match merge_pr target (${eff.workKey}).` };
        }
        const item = store.getWorkItem(captain.id, eff.workKey);
        if (!item || item.workState === 'dropped' || !item.prUrl) {
          return { ok: false, error: `Work item \`${eff.workKey}\` has no tracked PR URL to merge.` };
        }
        const effectPr = parseGitHubPrUrl(eff.prUrl)?.canonicalUrl;
        if (!effectPr || effectPr !== item.prUrl) {
          return { ok: false, error: `Merge target (${eff.prUrl}) does not match work item \`${eff.workKey}\` PR (${item.prUrl}).` };
        }
        if (resolvedPrUrl && resolvedPrUrl !== item.prUrl) {
          return { ok: false, error: `Card PR URL (${resolvedPrUrl}) does not match work item \`${eff.workKey}\` PR (${item.prUrl}).` };
        }
        const pinnedSha = item.prHeadSha ?? eff.expectedHeadSha;
        if (!pinnedSha) {
          return { ok: false, error: `Cannot open merge card for \`${eff.workKey}\`: head commit SHA is unknown. Poll PRs or wait for GitHub metadata first.` };
        }
        resolvedWorkKey = item.key;
        resolvedPrUrl = item.prUrl;
        normalisedOptions.push({ ...opt, effect: { ...eff, prUrl: item.prUrl, expectedHeadSha: pinnedSha } });
        continue;
      }
      if ((eff.kind === 'settle_work' || eff.kind === 'stop_work') && resolvedWorkKey && resolvedWorkKey !== eff.workKey) {
        return { ok: false, error: `Decision workKey (${resolvedWorkKey}) does not match ${eff.kind} target (${eff.workKey}).` };
      }
      normalisedOptions.push(opt);
    }

    return { ok: true, workKey: resolvedWorkKey, prUrl: resolvedPrUrl, options: normalisedOptions };
  }

  function upsertDecision(captain: Captain, author: Decision['author'], input: {
    readonly decisionId?: string;
    readonly workKey?: string | null;
    readonly prUrl?: string | null;
    readonly title: string;
    readonly summary: string;
    readonly recommendation?: string | null;
    readonly proof?: string | null;
    readonly risks?: string | null;
    readonly options: readonly DecisionOption[];
  }): Outcome {
    const validated = validateDecisionOptions(captain, author, input);
    if (!validated.ok) return { ok: false, text: validated.error };
    const ts = now();
    if (input.decisionId) {
      const existing = store.getDecision(input.decisionId);
      if (!existing || existing.captainId !== captain.id) {
        return { ok: false, text: `Decision ${input.decisionId} not found on this Captain.` };
      }
      if (existing.status !== 'open') {
        return { ok: false, text: `Decision ${existing.id} is already ${existing.status}.` };
      }
      const nextRev = existing.revision + 1;
      store.updateDecision(existing.id, {
        revision: nextRev,
        title: input.title.trim(),
        summary: input.summary.trim(),
        recommendation: input.recommendation?.trim() ?? null,
        proof: input.proof?.trim() ?? null,
        risks: input.risks?.trim() ?? null,
        options: validated.options,
        updatedAt: ts,
      });
      changed(captain.id);
      return { ok: true, text: `Updated decision ${existing.id} to rev ${nextRev}.`, data: { decisionId: existing.id, revision: nextRev } };
    }

    const id = `dec_${newId().replace(/-/g, '').slice(0, 12)}`;
    const decision: Decision = {
      id,
      captainId: captain.id,
      revision: 1,
      status: 'open',
      author,
      workKey: validated.workKey,
      prUrl: validated.prUrl,
      title: input.title.trim(),
      summary: input.summary.trim(),
      recommendation: input.recommendation?.trim() ?? null,
      proof: input.proof?.trim() ?? null,
      risks: input.risks?.trim() ?? null,
      options: validated.options,
      answeredOptionId: null,
      answeredNote: null,
      answeredAt: null,
      createdAt: ts,
      updatedAt: ts,
    };
    store.createDecision(decision);
    store.appendEvent({
      captainId: captain.id,
      kind: 'decision_opened',
      workKey: decision.workKey,
      urgent: false,
      summary: `Opened decision ${id}: ${decision.title}`,
      payload: { decisionId: id },
      at: ts,
    });
    changed(captain.id);
    return { ok: true, text: `Opened Decision Card \`${id}\`: "${decision.title}". It now appears in Needs You.`, data: { decisionId: id, revision: 1 } };
  }

  function withdrawDecision(captain: Captain, decisionId: string, reason?: string): Outcome {
    const existing = store.getDecision(decisionId);
    if (!existing || existing.captainId !== captain.id) return { ok: false, text: `Decision ${decisionId} not found.` };
    if (existing.status !== 'open') return { ok: true, text: `Decision ${decisionId} is already ${existing.status}.` };
    const ts = now();
    store.updateDecision(existing.id, { status: 'withdrawn', answeredNote: reason ?? 'Withdrawn by Captain', updatedAt: ts });
    store.appendEvent({
      captainId: captain.id,
      kind: 'decision_withdrawn',
      workKey: existing.workKey,
      urgent: false,
      summary: `Withdrew decision ${existing.id}: ${reason ?? 'no longer needed'}`,
      payload: { decisionId: existing.id },
      at: ts,
    });
    changed(captain.id);
    return { ok: true, text: `Withdrew decision ${existing.id}.` };
  }

  async function executeHostEffect(input: {
    readonly captain: Captain;
    readonly decision: Decision;
    readonly option: DecisionOption;
    readonly ts: number;
  }): Promise<{ effectNote: string; effectFailure: string | null }> {
    const { captain, decision, option, ts } = input;
    const effect = option.effect;
    if (!effect || effect.kind === 'reply') return { effectNote: '', effectFailure: null };

    const effectId = `eff_${newId().replace(/-/g, '').slice(0, 12)}`;
    store.createEffect({
      id: effectId,
      captainId: captain.id,
      decisionId: decision.id,
      workKey: decision.workKey,
      kind: effect.kind,
      state: 'intended',
      payload: { ...effect },
      result: null,
      error: null,
      createdAt: ts,
      updatedAt: ts,
    });
    store.updateEffect(effectId, { state: 'executing', updatedAt: now() });

    try {
      if (effect.kind === 'settle_work') {
        const res = settleWork({
          captain,
          rawKey: effect.workKey,
          standing: effect.standing,
          summary: `Human chose "${option.label}"`,
        });
        return res.ok
          ? finishEffect({
              effectId,
              state: 'succeeded',
              result: { standing: effect.standing },
              note: ` Applied host effect: settled \`${effect.workKey}\` as ${effect.standing}.`,
            })
          : finishEffect({ effectId, state: 'failed', error: res.text, note: ` Host settle failed: ${res.text}` });
      }

      if (effect.kind === 'stop_work') {
        const res = await stopCrew(captain, effect.workKey);
        return res.ok
          ? finishEffect({
              effectId,
              state: 'succeeded',
              result: { stopped: true },
              note: ` Applied host effect: stopped \`${effect.workKey}\`.`,
            })
          : finishEffect({ effectId, state: 'failed', error: res.text, note: ` Host stop failed: ${res.text}` });
      }

      if (effect.kind === 'apply_rule') {
        const fresh = store.getCaptain(captain.id)!;
        const expected = effect.expectedRevision;
        if (expected === undefined) {
          const err = 'Missing expected rules revision.';
          return finishEffect({ effectId, state: 'failed', error: err, note: ` Host rule update failed: ${err}` });
        }
        const nextCap = effect.target === 'captain' ? effect.content : fresh.rulesCaptain;
        const nextCrew = effect.target === 'crew' ? effect.content : fresh.rulesCrew;
        const saved = store.updateRulesCas({
          id: captain.id,
          expectedRevision: expected,
          rulesCaptain: nextCap,
          rulesCrew: nextCrew,
          now: now(),
        });
        if (saved.ok) {
          return finishEffect({
            effectId,
            state: 'succeeded',
            result: { target: effect.target, revision: saved.revision },
            note: ` Applied host effect: updated ${effect.target === 'captain' ? 'CAPTAIN.md' : 'CREW.md'} (rev ${saved.revision}).`,
          });
        }
        const err = `Rules changed concurrently (current rev ${saved.currentRevision}).`;
        return finishEffect({ effectId, state: 'failed', error: err, note: ` Host rule update failed: ${err}` });
      }

      const item = store.getWorkItem(captain.id, effect.workKey);
      const effectPr = parseGitHubPrUrl(effect.prUrl)?.canonicalUrl;
      if (!item || item.workState === 'dropped' || !item.prUrl || !effectPr || item.prUrl !== effectPr || (decision.prUrl && decision.prUrl !== effectPr)) {
        const err = `Refused merge: work item \`${effect.workKey}\` PR (${item?.prUrl ?? 'none'}) does not match card/effect PR (${effect.prUrl}).`;
        return finishEffect({ effectId, state: 'failed', error: err, note: ` Host PR merge refused: ${err}` });
      }
      if (!effect.expectedHeadSha) {
        const err = 'Refused merge: decision has no pinned head commit SHA. Ask the Captain to open a fresh merge card.';
        return finishEffect({ effectId, state: 'failed', error: err, note: ` Host PR merge refused: ${err}` });
      }
      if (item.prHeadSha && item.prHeadSha !== effect.expectedHeadSha) {
        const err = `Refused merge: PR head moved from ${effect.expectedHeadSha.slice(0, 7)} to ${item.prHeadSha.slice(0, 7)}. Review the updated card before merging.`;
        return finishEffect({ effectId, state: 'failed', error: err, note: ` Host PR merge refused: ${err}` });
      }
      const merged = await prPoller.mergePullRequest(item.prUrl, effect.expectedHeadSha);
      if (!merged.ok) {
        return finishEffect({
          effectId,
          state: merged.unknown ? 'unknown' : 'failed',
          error: merged.error,
          note: merged.unknown
            ? ` Host PR merge state is UNKNOWN (${merged.error}); verify on GitHub before retrying.`
            : ` Host PR merge failed: ${merged.error}`,
        });
      }
      const verified = await prPoller.fetchSnapshot(item.prUrl).catch(() => null);
      if (!verified) {
        const err = 'gh pr merge succeeded but follow-up GitHub verification failed; check PR state before retrying.';
        return finishEffect({ effectId, state: 'unknown', error: err, note: ` ${err}` });
      }
      if (verified.state === 'MERGED') {
        const latestAfterMerge = store.getWorkItem(captain.id, effect.workKey);
        if (latestAfterMerge && latestAfterMerge.prUrl === item.prUrl) {
          store.updateWorkItem(captain.id, effect.workKey, { prState: 'merged', prHeadSha: verified.headSha, updatedAt: now() });
        }
        store.closeOpenDecisionsForPr(captain.id, item.prUrl, now());
        return finishEffect({
          effectId,
          state: 'succeeded',
          result: { stdout: merged.stdout, prState: 'MERGED', headSha: verified.headSha },
          note: ` Host merged PR: ${merged.stdout}`,
        });
      }
      return finishEffect({
        effectId,
        state: 'succeeded',
        result: { stdout: merged.stdout, prState: verified.state },
        note: ` Merge accepted by GitHub (PR is still ${verified.state}, e.g. queued/auto-merge); PR watch remains active.`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const failure = `Host effect state is UNKNOWN (${msg}); inspect before retrying.`;
      return finishEffect({ effectId, state: 'unknown', error: msg, note: ` ${failure}` });
    }
  }

  async function answerDecision(input: {
    readonly captainId: CaptainId;
    readonly decisionId: DecisionId;
    readonly expectedRevision: number;
    readonly optionId: string;
    readonly note?: string;
  }): Promise<Outcome> {
    const captain = store.getCaptain(input.captainId);
    if (!captain) return { ok: false, text: 'Captain not found.' };
    const decision = store.getDecision(input.decisionId);
    if (!decision || decision.captainId !== captain.id) return { ok: false, text: 'Decision not found.' };

    const plan = planDecisionAnswer(decision, { expectedRevision: input.expectedRevision, optionId: input.optionId });
    if (!plan.ok) return { ok: false, text: plan.error ?? 'Could not answer decision.' };
    if (plan.alreadyAnswered) return { ok: true, text: 'Decision already recorded.' };

    const option = plan.option!;
    const ts = now();
    const note = input.note?.trim() || null;

    // Pre-check optimistic CAS on rule proposals before marking the decision answered so stale approvals never silently overwrite human edits.
    if (option.effect?.kind === 'apply_rule') {
      const fresh = store.getCaptain(captain.id)!;
      const expected = option.effect.expectedRevision;
      if (expected === undefined || fresh.rulesRevision !== expected) {
        const effectId = `eff_${newId().replace(/-/g, '').slice(0, 12)}`;
        const msg =
          expected === undefined
            ? 'Rule proposal is missing its expected revision; re-propose via action="propose_rule".'
            : `Rules changed since this proposal was created (expected rev ${expected}, current rev ${fresh.rulesRevision}). Review current rules before applying or withdraw this proposal.`;
        store.createEffect({
          id: effectId,
          captainId: captain.id,
          decisionId: decision.id,
          workKey: decision.workKey,
          kind: 'apply_rule',
          state: 'failed',
          payload: { ...option.effect },
          result: null,
          error: msg,
          createdAt: ts,
          updatedAt: ts,
        });
        changed(captain.id);
        return { ok: false, text: msg };
      }
    }

    store.updateDecision(decision.id, {
      status: 'answered',
      answeredOptionId: option.id,
      answeredNote: note,
      answeredAt: ts,
      updatedAt: ts,
    });

    const { effectNote, effectFailure } = await executeHostEffect({ captain, decision, option, ts });

    enqueueCaptainEvent({
      captainId: captain.id,
      kind: 'decision_answered',
      workKey: decision.workKey,
      urgent: true,
      summary: `User answered "${decision.title}" -> "${option.label}"${note ? ` · note: ${note}` : ''}`,
      payload: {
        decisionId: decision.id,
        optionId: option.id,
        choiceLabel: option.label,
        note,
        effectNote: effectNote.trim() || null,
        effectFailure,
      },
    });

    if (effectFailure) {
      return { ok: false, text: `Recorded choice "${option.label}", but host action failed: ${effectFailure}` };
    }
    return { ok: true, text: `Recorded choice "${option.label}".${effectNote}` };
  }

  /* ---------------------------------- Goals ---------------------------------- */

  function handleGoal(captain: Captain, input: CaptainToolInput): Outcome {
    const op = input.goalOp;
    const key = input.goalKey?.trim().toLowerCase();
    if (!op || !key) return { ok: false, text: 'goal requires goalOp and goalKey.' };
    const ts = now();

    if (op === 'create') {
      const kind = input.goalKind ?? 'outcome';
      const title = input.title?.trim();
      const doneWhen = input.doneWhen?.trim();
      if (!title || !doneWhen) return { ok: false, text: 'goal create requires title and doneWhen.' };
      const probe = {
        guardrailValue: input.guardrailValue ?? null,
        guardrailMin: input.guardrailMin ?? null,
        guardrailMax: input.guardrailMax ?? null,
      };
      // Capy safety rule: refuse a guardrail that starts already breached!
      if (isGuardrailBreached(probe)) {
        return {
          ok: false,
          text: `Refused goal "${title}": guardrail (${probe.guardrailValue}) already breaches bounds [${probe.guardrailMin ?? '-∞'}, ${probe.guardrailMax ?? '+∞'}].`,
        };
      }
      const id = `goal_${newId().replace(/-/g, '').slice(0, 12)}`;
      const goal: Goal = {
        id,
        captainId: captain.id,
        key,
        kind,
        title,
        baseline: input.baseline ?? null,
        currentValue: input.currentValue ?? input.baseline ?? null,
        targetValue: input.targetValue ?? null,
        unit: input.unit ?? null,
        guardrailLabel: input.guardrailLabel ?? null,
        guardrailMin: input.guardrailMin ?? null,
        guardrailMax: input.guardrailMax ?? null,
        guardrailValue: input.guardrailValue ?? null,
        constraints: input.constraints?.slice(0, 512) ?? null,
        doneWhen,
        status: 'active',
        silentNudges: 0,
        measuredNudges: 0,
        targetHeldSince: null,
        lastNudgeAt: null,
        lastMeasuredAt: input.currentValue !== undefined ? ts : null,
        createdAt: ts,
        updatedAt: ts,
      };
      store.upsertGoal(goal);
      changed(captain.id);
      return { ok: true, text: `Saved ${kind} goal \`${key}\`: "${title}".` };
    }

    const existing = store.getGoal(captain.id, key);
    if (!existing) return { ok: false, text: `Goal \`${key}\` not found.` };

    if (op === 'measure') {
      if (input.currentValue === undefined) return { ok: false, text: 'goal measure requires currentValue.' };
      const next: Goal = {
        ...existing,
        currentValue: input.currentValue,
        guardrailValue: input.guardrailValue ?? existing.guardrailValue,
      };
      const met = isMetricTargetMet(next);
      const targetHeldSince = met ? (existing.targetHeldSince ?? ts) : null;
      store.updateGoal(existing.id, {
        currentValue: next.currentValue,
        guardrailValue: next.guardrailValue,
        targetHeldSince,
        lastMeasuredAt: ts,
        silentNudges: 0,
        updatedAt: ts,
      });
      changed(captain.id);
      const breachNote = isGuardrailBreached(next) ? ' WARNING: guardrail breached!' : '';
      return { ok: true, text: `Recorded \`${key}\` = ${next.currentValue}${existing.unit ?? ''}.${breachNote}` };
    }

    const statusMap = { pause: 'paused', resume: 'active', close: 'closed' } as const;
    store.updateGoal(existing.id, {
      status: statusMap[op],
      ...(op === 'resume' ? { silentNudges: 0, measuredNudges: 0 } : {}),
      updatedAt: ts,
    });
    changed(captain.id);
    return { ok: true, text: `Goal \`${key}\` set to ${statusMap[op]}.` };
  }

  /* ----------------------------- Memory & Rules ----------------------------- */

  function handleMemory(input: {
    readonly captain: Captain;
    readonly op: 'read' | 'remember' | 'edit';
    readonly line?: string;
    readonly oldText?: string;
    readonly newText?: string;
  }): Outcome {
    const { captain, op, line, oldText, newText } = input;
    if (op === 'read') {
      return {
        ok: true,
        text: `Shared memory (rev ${captain.memoryRevision}, ${captain.memory.length}/${MEMORY_MAX_CHARS} chars):\n\n${captain.memory || '(empty)'}`,
      };
    }
    const ts = now();
    const res =
      op === 'remember'
        ? appendMemoryLine(captain.memory, line ?? '')
        : editMemoryExact(captain.memory, oldText ?? '', newText ?? '');
    if (!res.ok) return { ok: false, text: res.error };
    const saved = store.updateMemoryCas(captain.id, captain.memoryRevision, res.next, ts);
    if (!saved.ok) return { ok: false, text: `Memory changed concurrently (rev ${saved.currentRevision}); read and retry.` };
    changed(captain.id);
    return { ok: true, text: `Saved shared memory (rev ${saved.revision}, ${res.next.length}/${MEMORY_MAX_CHARS} chars).` };
  }

  function updateRulesByHuman(captainId: CaptainId, expectedRevision: number, rulesCaptain: string, rulesCrew: string): Outcome {
    if (rulesCaptain.length > RULES_MAX_CHARS || rulesCrew.length > RULES_MAX_CHARS) {
      return { ok: false, text: `Rules exceed ${RULES_MAX_CHARS} characters.` };
    }
    const saved = store.updateRulesCas({ id: captainId, expectedRevision, rulesCaptain, rulesCrew, now: now() });
    if (!saved.ok) return { ok: false, text: `Rules changed concurrently (current rev ${saved.currentRevision}). Reload and save again.` };
    changed(captainId);
    return { ok: true, text: `Saved rules (rev ${saved.revision}).`, data: { revision: saved.revision } };
  }

  function updateMemoryByHuman(captainId: CaptainId, expectedRevision: number, memory: string): Outcome {
    if (memory.length > MEMORY_MAX_CHARS) {
      return { ok: false, text: `Memory exceeds ${MEMORY_MAX_CHARS} characters.` };
    }
    const saved = store.updateMemoryCas(captainId, expectedRevision, memory, now());
    if (!saved.ok) return { ok: false, text: `Memory changed concurrently (current rev ${saved.currentRevision}). Reload and save again.` };
    changed(captainId);
    return { ok: true, text: `Saved memory (rev ${saved.revision}).`, data: { revision: saved.revision } };
  }

  /* ------------------------------ Tool Routers ------------------------------ */

  function buildPrWatchPatch(item: WorkItem, prUrl: string): Partial<WorkItem> {
    const parsed = parseGitHubPrUrl(prUrl);
    if (!parsed) return {};
    const isNewPr = parsed.canonicalUrl !== item.prUrl;
    if (isNewPr) {
      return {
        prState: 'watching',
        prUrl: parsed.canonicalUrl,
        prNumber: parsed.number,
        prIsDraft: false,
        prHeadSha: null,
        prChecksStatus: 'unknown',
        prMergeable: 'unknown',
        prCiWakes: 0,
        prReviewWakes: 0,
        prLastCommentAt: null,
        prConsecutiveMisses: 0,
        reviewRounds: 0,
        proof: null,
      };
    }
    return {
      prState: item.prState === 'merged' || item.prState === 'closed' ? item.prState : 'watching',
      prUrl: parsed.canonicalUrl,
      prNumber: parsed.number,
      prConsecutiveMisses: 0,
    };
  }

  function safeMarkdownFence(content: string): string {
    const runs = content.match(/`{3,}/g) ?? [];
    const maxLen = runs.reduce((m, s) => Math.max(m, s.length), 2);
    const fence = '`'.repeat(maxLen + 1);
    return `${fence}markdown\n${content}\n${fence}`;
  }

  async function executeCaptainTool(threadId: ThreadId, input: CaptainToolInput): Promise<Outcome> {
    if (input.action === 'promote') {
      return promote(threadId, input.title);
    }

    const r = roleOf(threadId);
    if (r.role !== 'captain') {
      return { ok: false, text: 'This thread is not an active Captain. Call `captain` with `action: "promote"` first.' };
    }
    const { captain } = r;

    switch (input.action) {
      case 'status': {
        if (input.statusLine !== undefined) {
          store.updateCaptain(captain.id, { statusLine: cleanStatusLine(input.statusLine), updatedAt: now() });
          changed(captain.id);
        }
        const items = store.listWorkItems(captain.id);
        const decisions = store.listDecisions(captain.id, 'open');
        const goals = store.listGoals(captain.id);
        const lines = [
          `Captain "${captain.title}" (${captain.id}) · status: ${cleanStatusLine(input.statusLine) ?? captain.statusLine ?? '(none)'}`,
          `Crew: ${countLiveCrew(items)}/${captain.maxCrew} live · Open decisions: ${decisions.length} · Goals: ${goals.length}`,
          '',
          ...items.map(i => `- \`${i.key}\` [${i.threadState}/${i.workState}${i.declaredStanding ? `:${i.declaredStanding}` : ''}] ${i.title}${i.prNumber ? ` · PR #${i.prNumber} (${i.prChecksStatus})` : ''}`),
        ];
        return { ok: true, text: lines.join('\n') };
      }

      case 'dispatch': {
        if (!input.workKey || !input.title || !input.doneWhen || !input.prompt) {
          return { ok: false, text: 'dispatch requires workKey, title, doneWhen, and prompt.' };
        }
        return dispatchCrew(captain, {
          workKey: input.workKey,
          title: input.title,
          doneWhen: input.doneWhen,
          prompt: input.prompt,
          isolation: input.isolation ?? 'worktree',
          baseBranch: input.baseBranch ?? null,
          providerId: input.provider ?? null,
          model: input.model ?? null,
        });
      }

      case 'send':
        if (!input.workKey || !input.prompt) return { ok: false, text: 'send requires workKey and prompt.' };
        return sendToCrew(captain, input.workKey, input.prompt);

      case 'stop':
        if (!input.workKey) return { ok: false, text: 'stop requires workKey.' };
        return stopCrew(captain, input.workKey);

      case 'settle':
        if (!input.workKey || !input.standing) return { ok: false, text: 'settle requires workKey and standing.' };
        return settleWork({ captain, rawKey: input.workKey, standing: input.standing, summary: input.summary, prUrl: input.prUrl });

      case 'adopt':
        if (!input.threadId) return { ok: false, text: 'adopt requires threadId.' };
        return adoptThread(captain, input.threadId, input.workKey, input.title);

      case 'release':
        if (!input.workKey) return { ok: false, text: 'release requires workKey.' };
        return releaseCrew(captain, input.workKey);

      case 'read':
        if (!input.workKey) return { ok: false, text: 'read requires workKey.' };
        return readCrew(captain, input.workKey);

      case 'decide': {
        if (!input.title || !input.summary || !input.options?.length) {
          return { ok: false, text: 'decide requires title, summary, and options.' };
        }
        // Refresh PR head SHA before opening a merge_pr decision if not yet cached on the work item.
        for (const opt of input.options) {
          if (opt.effect?.kind !== 'merge_pr') continue;
          const targetItem = store.getWorkItem(captain.id, opt.effect.workKey);
          if (targetItem?.prUrl && !targetItem.prHeadSha) {
            await pollPullRequests();
          }
        }
        return upsertDecision(captain, 'captain', {
          decisionId: input.decisionId,
          workKey: input.workKey ?? null,
          prUrl: input.prUrl ?? null,
          title: input.title,
          summary: input.summary,
          recommendation: input.recommendation ?? null,
          proof: input.proof ?? null,
          risks: input.risks ?? null,
          options: input.options,
        });
      }

      case 'withdraw_decision':
        if (!input.decisionId) return { ok: false, text: 'withdraw_decision requires decisionId.' };
        return withdrawDecision(captain, input.decisionId, input.summary);

      case 'goal':
        return handleGoal(captain, input);

      case 'memory':
        return handleMemory({ captain, op: input.memoryOp ?? 'read', line: input.line, oldText: input.oldText, newText: input.newText });

      case 'propose_rule': {
        if (!input.ruleTarget || !input.ruleContent) {
          return { ok: false, text: 'propose_rule requires ruleTarget ("captain" | "crew") and ruleContent.' };
        }
        if (input.ruleContent.length > RULES_MAX_CHARS) {
          return { ok: false, text: `Proposed rule exceeds ${RULES_MAX_CHARS} characters.` };
        }
        const targetLabel = input.ruleTarget === 'captain' ? 'Captain instructions' : 'crew instructions';
        return upsertDecision(captain, 'captain', {
          title: `Update ${targetLabel}`,
          summary:
            input.summary
            ?? `Captain proposed an update to ${targetLabel}.`,
          recommendation: `Approve if the proposed ${targetLabel} below look right.`,
          proof: safeMarkdownFence(input.ruleContent),
          options: [
            {
              id: 'approve-rule',
              label: 'Apply update',
              follows: `Updates ${targetLabel} immediately.`,
              recommended: true,
              effect: {
                kind: 'apply_rule',
                target: input.ruleTarget,
                content: input.ruleContent,
                expectedRevision: captain.rulesRevision,
              },
            },
            {
              id: 'decline-rule',
              label: 'Keep current',
              follows: `Leaves ${targetLabel} unchanged.`,
              declines: true,
            },
          ],
        });
      }

      case 'demote':
        return demote(captain.id);
    }
  }

  function executeCrewReport(threadId: ThreadId, input: CrewReportToolInput): Outcome {
    const r = roleOf(threadId);
    if (r.role !== 'crew') return { ok: false, text: 'This thread is not an active crew member of any Captain.' };
    const { captain, item } = r;
    const ts = now();

    const prPatch = input.prUrl ? buildPrWatchPatch(item, input.prUrl) : {};
    store.updateWorkItem(captain.id, item.key, {
      workState: input.outcome === 'progress' ? 'open' : 'reported',
      declaredStanding: null,
      lastSummary: input.summary,
      ...prPatch,
      ...(input.proof ? { proof: input.proof } : {}),
      updatedAt: ts,
    });

    if (input.needsDecision) {
      upsertDecision(captain, 'crew', {
        workKey: item.key,
        prUrl: input.prUrl ?? item.prUrl,
        title: input.needsDecision.title,
        summary: input.needsDecision.summary,
        recommendation: input.needsDecision.recommendation ?? null,
        proof: input.proof ?? null,
        options: input.needsDecision.options,
      });
    }

    const urgent = input.outcome === 'blocked' || Boolean(input.needsDecision);
    enqueueCaptainEvent({
      captainId: captain.id,
      kind: 'crew_reported',
      workKey: item.key,
      urgent,
      summary: `[${input.outcome}] ${input.summary}${input.prUrl ? ` · PR: ${input.prUrl}` : ''}${input.proof ? ` · proof: ${input.proof.slice(0, 300)}` : ''}`,
      payload: { outcome: input.outcome, prUrl: input.prUrl ?? null },
    });

    return {
      ok: true,
      text: `Reported ${input.outcome} for \`${item.key}\` to Captain "${captain.title}".${input.prUrl ? ' Automatic injection-safe PR watch enabled.' : ''}`,
    };
  }

  function executeCrewMemory(threadId: ThreadId, input: CrewMemoryToolInput): Outcome {
    const r = roleOf(threadId);
    if (r.role !== 'crew') return { ok: false, text: 'This thread is not an active crew member of any Captain.' };
    return handleMemory({ captain: r.captain, op: input.op, line: input.line, oldText: input.oldText, newText: input.newText });
  }

  /* ---------------------------- BB Event Hooks ---------------------------- */

  function onThreadActive(threadId: ThreadId) {
    const item = store.findWorkItemByThread(threadId);
    if (!item || item.workState === 'dropped') return;
    const ts = now();
    store.updateWorkItem(item.captainId, item.key, {
      threadState: 'active',
      ...(item.workState === 'reported' ? { workState: 'open' } : {}),
      declaredStanding: null,
      lastActiveAt: ts,
      lastError: null,
      updatedAt: ts,
    });
    changed(item.captainId);
  }

  function onThreadIdle(threadId: ThreadId, lastAssistantText: string | null) {
    const item = store.findWorkItemByThread(threadId);
    if (!item || item.workState === 'dropped') return;
    const ts = now();
    const alreadyReported = item.workState === 'reported' && item.updatedAt >= (item.lastActiveAt ?? 0);
    const alreadySettled = item.workState === 'settled' && item.settledAt !== null && item.settledAt >= (item.lastActiveAt ?? 0);
    const quietFinish = alreadyReported || alreadySettled;
    store.updateWorkItem(item.captainId, item.key, {
      threadState: 'idle',
      ...(lastAssistantText && !quietFinish ? { lastSummary: lastAssistantText.slice(0, 1200) } : {}),
      workState: item.workState === 'settled' ? 'settled' : 'reported',
      updatedAt: ts,
    });
    if (quietFinish) {
      changed(item.captainId);
      return;
    }
    enqueueCaptainEvent({
      captainId: item.captainId,
      kind: 'crew_idle',
      workKey: item.key,
      urgent: false,
      summary: lastAssistantText
        ? `Finished turn (no explicit crew_report): ${lastAssistantText.replace(/\s+/g, ' ').slice(0, 320)}`
        : 'Finished turn with no output.',
      payload: { threadId },
    });
  }

  function onThreadFailed(threadId: ThreadId, error: string) {
    const item = store.findWorkItemByThread(threadId);
    if (!item || item.workState === 'dropped') return;
    const ts = now();
    store.updateWorkItem(item.captainId, item.key, {
      threadState: 'failed',
      lastError: error,
      updatedAt: ts,
    });
    enqueueCaptainEvent({
      captainId: item.captainId,
      kind: 'crew_failed',
      workKey: item.key,
      urgent: true,
      summary: `Turn failed: ${error.slice(0, 320)}`,
      payload: { threadId, error },
    });
  }

  function onThreadGone(threadId: ThreadId) {
    const captain = store.getCaptainByThread(threadId);
    if (captain && captain.demotedAt === null) {
      void demote(captain.id);
      return;
    }
    const item = store.findWorkItemByThread(threadId);
    if (!item || item.workState === 'dropped') return;
    store.updateWorkItem(item.captainId, item.key, {
      threadState: 'gone',
      updatedAt: now(),
    });
    enqueueCaptainEvent({
      captainId: item.captainId,
      kind: 'crew_idle',
      workKey: item.key,
      urgent: false,
      summary: 'Crew thread was archived or deleted.',
      payload: { threadId },
    });
  }

  function onInteractionPending(threadId: ThreadId, interactionId: string, title: string) {
    const item = store.findWorkItemByThread(threadId);
    if (!item || item.workState === 'dropped') return;
    const dedupeKey = `interaction:${interactionId}`;
    if (!store.claimDedupeKey(dedupeKey, now())) return;
    enqueueCaptainEvent({
      captainId: item.captainId,
      kind: 'crew_interaction',
      workKey: item.key,
      urgent: true,
      summary: `Crew thread needs human input or approval: "${title}". Surfaced in Needs You.`,
      payload: { threadId, interactionId },
    });
  }

  /* ----------------------- Background Loops & Boot ----------------------- */

  async function reconcile(): Promise<void> {
    const ts = now();

    // 1) Recover interrupted effects
    for (const effect of store.listPendingEffects()) {
      if (effect.kind === 'spawn_crew' && effect.workKey) {
        const found = await agents.findCrewByWorkKey(effect.captainId, effect.workKey).catch(() => null);
        if (found) {
          store.updateWorkItem(effect.captainId, effect.workKey, { threadId: found, threadState: 'active', updatedAt: ts });
          store.updateEffect(effect.id, { state: 'succeeded', result: { threadId: found, recovered: true }, updatedAt: ts });
        } else {
          store.updateWorkItem(effect.captainId, effect.workKey, {
            threadState: 'failed',
            lastError: 'Plugin restarted before crew spawn confirmed.',
            updatedAt: ts,
          });
          store.updateEffect(effect.id, { state: 'unknown', error: 'Restarted mid-spawn; thread not found.', updatedAt: ts });
        }
      } else {
        // Never auto-retry an unknown non-idempotent side effect (e.g. merge_pr) - raise a host Decision Card!
        store.updateEffect(effect.id, { state: 'unknown', error: 'Plugin restarted while effect was executing.', updatedAt: ts });
        const captain = store.getCaptain(effect.captainId);
        if (captain && captain.demotedAt === null) {
          upsertDecision(captain, 'host', {
            workKey: effect.workKey,
            title: `Interrupted host action: ${effect.kind}`,
            summary: `BB restarted while executing "${effect.kind}" (${effect.id}). Its external outcome is unknown - verify before retrying.`,
            options: [{ id: 'ack-unknown', label: 'Acknowledged', follows: 'Clears this warning without retrying automatically.', recommended: true }],
          });
        }
      }
    }

    // 2) Reconcile active captains, crew states, and persisted wake deadlines
    for (const captain of store.listActiveCaptains()) {
      for (const item of store.listWorkItems(captain.id)) {
        if (!item.threadId || item.workState === 'dropped') continue;
        const obs = await agents.observe(item.threadId).catch(() => null);
        if (!obs) continue;
        const nextState = obs.state === 'working' ? 'active' : obs.state === 'failed' ? 'failed' : obs.state === 'gone' ? 'gone' : 'idle';
        if (nextState === item.threadState) continue;
        // Replay missed transitions through live handlers so completions during downtime still wake the Captain.
        if (nextState === 'idle') onThreadIdle(item.threadId, obs.lastReply ?? null);
        else if (nextState === 'failed') onThreadFailed(item.threadId, obs.error ?? 'Turn failed.');
        else if (nextState === 'gone') onThreadGone(item.threadId);
        else onThreadActive(item.threadId);
      }
      const pending = store.listEventsAfter(captain.id, captain.wakeCursor, 1);
      if (pending.length > 0) scheduleFlush(captain.id);
    }
  }

  async function deliverPrNotice(input: {
    readonly item: WorkItem;
    readonly snapshot: NonNullable<Awaited<ReturnType<PrPoller['fetchSnapshot']>>>;
    readonly notice: NonNullable<ReturnType<typeof evaluatePrSnapshot>['notice']>;
    readonly nextReviewRounds: number;
    readonly reviewCapExceeded: boolean;
  }): Promise<boolean> {
    const { item, snapshot, notice, nextReviewRounds, reviewCapExceeded } = input;
    if (reviewCapExceeded) {
      const captain = store.getCaptain(item.captainId);
      if (captain && captain.demotedAt === null) {
        const existingCapCard = store
          .listOpenDecisions(captain.id)
          .find(d => d.author === 'host' && d.workKey === item.key && d.title.includes('review round cap'));
        upsertDecision(captain, 'host', {
          ...(existingCapCard ? { decisionId: existingCapCard.id } : {}),
          workKey: item.key,
          prUrl: snapshot.url,
          title: `PR #${snapshot.number} reached review round cap (${REVIEW_ROUND_CAP})`,
          summary: `Additional maintainer review comments arrived on PR #${snapshot.number} (round ${nextReviewRounds}, cap ${REVIEW_ROUND_CAP}). Decide whether to let crew handle another round or pause for manual review.`,
          recommendation: 'Take over manually if comments expand scope; otherwise allow one more round.',
          options: [
            {
              id: 'allow-round',
              label: 'Ask crew to address comments',
              follows: 'Tells the Captain to send the new review feedback to the crew thread.',
              recommended: true,
            },
            {
              id: 'pause-pr',
              label: 'Pause for manual handling',
              follows: 'Marks this work item waiting so crew stops iterating automatically.',
              declines: true,
              effect: { kind: 'settle_work', workKey: item.key, standing: 'waiting' },
            },
          ],
        });
      }
      enqueueCaptainEvent({
        captainId: item.captainId,
        kind: 'pr_notice',
        workKey: item.key,
        urgent: true,
        summary: `PR #${snapshot.number} hit review round cap (${nextReviewRounds}/${REVIEW_ROUND_CAP}); opened host Decision Card before auto-waking crew.`,
        payload: { prUrl: snapshot.url, kind: notice.kind, reviewRounds: nextReviewRounds },
      });
      return true;
    }

    const pausedForManual = item.declaredStanding === 'waiting';
    if (!notice.routeToCaptain && !pausedForManual && item.threadId) {
      try {
        await agents.wake(item.threadId, notice.text);
        return true;
      } catch (err) {
        log(`captains: PR wake failed for ${item.threadId}: ${String(err)}`);
        return false;
      }
    }

    enqueueCaptainEvent({
      captainId: item.captainId,
      kind: notice.kind === 'pr_merged' || notice.kind === 'pr_closed' ? 'pr_closed' : 'pr_notice',
      workKey: item.key,
      urgent: notice.kind === 'ci_failed' || notice.kind === 'merge_conflict',
      summary: pausedForManual ? `[Paused item] ${notice.text}` : notice.text,
      payload: { prUrl: snapshot.url, kind: notice.kind },
    });
    return true;
  }

  async function runPrPoll(): Promise<number> {
    const watching = store.listWatchingPrItems();
    if (watching.length === 0) return 0;
    const viewerLogin = await prPoller.viewerLogin();
    if (!viewerLogin) return 0;
    let noticesSent = 0;

    for (const item of watching.slice(0, 30)) {
      if (!item.prUrl) continue;
      const snapshot = await prPoller.fetchSnapshot(item.prUrl);
      const ts = now();
      if (!snapshot) {
        const currentAfterMiss = store.getWorkItem(item.captainId, item.key);
        if (!currentAfterMiss || currentAfterMiss.workState === 'dropped' || currentAfterMiss.prUrl !== item.prUrl) {
          continue;
        }
        const misses = currentAfterMiss.prConsecutiveMisses + 1;
        store.updateWorkItem(item.captainId, item.key, {
          prConsecutiveMisses: misses,
          ...(misses >= 60 ? { prState: 'closed' } : {}),
          updatedAt: ts,
        });
        if (misses >= 60) {
          enqueueCaptainEvent({
            captainId: item.captainId,
            kind: 'pr_notice',
            workKey: item.key,
            urgent: false,
            summary: `Stopped watching ${item.prUrl}: GitHub could not be read for ${misses} consecutive polls. Check its real state manually.`,
          });
        }
        continue;
      }

      const writers = new Set<string>();
      const candidateAuthors = [...new Set(snapshot.comments.filter(c => !c.isBot).map(c => c.login))];
      for (const login of candidateAuthors) {
        if (await prPoller.hasWriteAccess(snapshot.owner, snapshot.repo, login)) {
          writers.add(login.toLowerCase());
        }
      }

      // Re-check ownership and PR URL after async gh/network calls so a concurrent release, demote, or PR replacement is never clobbered.
      const currentCaptain = store.getCaptain(item.captainId);
      const currentItem = store.getWorkItem(item.captainId, item.key);
      if (
        !currentCaptain
        || currentCaptain.demotedAt !== null
        || !currentItem
        || currentItem.workState === 'dropped'
        || currentItem.prState !== 'watching'
        || currentItem.prUrl !== item.prUrl
      ) {
        continue;
      }

      const evaluation = evaluatePrSnapshot({ item: currentItem, snapshot, viewerLogin, writersWithAccess: writers });
      const notice = evaluation.notice;
      const scopedDedupeKey = notice ? `${item.captainId}:${item.key}:${notice.dedupeKey}` : null;
      const alreadySent = scopedDedupeKey ? store.hasDedupeKey(scopedDedupeKey) : false;
      const nextReviewRounds =
        notice?.kind === 'maintainer_review' && !alreadySent ? currentItem.reviewRounds + 1 : currentItem.reviewRounds;
      const reviewCapExceeded = notice?.kind === 'maintainer_review' && nextReviewRounds > REVIEW_ROUND_CAP;

      if (evaluation.nextPrState === 'merged' || evaluation.nextPrState === 'closed') {
        store.closeOpenDecisionsForPr(item.captainId, snapshot.url, ts);
      } else if (snapshot.headSha && snapshot.headSha !== currentItem.prHeadSha) {
        // Head commit moved while a merge card was open: restamp SHA and bump revision so human must confirm again.
        for (const dec of store.listOpenDecisions(item.captainId)) {
          const hasMatchingMerge = dec.options.some(
            o => o.effect?.kind === 'merge_pr' && o.effect.prUrl === snapshot.url && o.effect.expectedHeadSha !== snapshot.headSha,
          );
          if (!hasMatchingMerge) continue;
          const updatedOptions = dec.options.map(o =>
            o.effect?.kind === 'merge_pr' && o.effect.prUrl === snapshot.url
              ? { ...o, effect: { ...o.effect, expectedHeadSha: snapshot.headSha } }
              : o,
          );
          store.updateDecision(dec.id, {
            revision: dec.revision + 1,
            options: updatedOptions,
            updatedAt: ts,
          });
        }
      }

      let delivered = false;
      if (notice && scopedDedupeKey && !alreadySent) {
        delivered = await deliverPrNotice({ item: currentItem, snapshot, notice, nextReviewRounds, reviewCapExceeded });
        if (delivered) {
          store.claimDedupeKey(scopedDedupeKey, ts);
          noticesSent += 1;
        }
      }

      // Re-verify ownership and PR URL after delivery in case the work item switched PRs mid-await.
      const afterDelivery = store.getWorkItem(item.captainId, item.key);
      if (!afterDelivery || afterDelivery.workState === 'dropped' || afterDelivery.prUrl !== item.prUrl) {
        continue;
      }

      // Only spend wake caps and commit failing-check/comment cursors when delivery succeeded (or no notice needed).
      const deliveryFailed = Boolean(notice && !alreadySent && !delivered);
      store.updateWorkItem(
        item.captainId,
        item.key,
        prEvaluationToPatch({ evaluation, currentItem: afterDelivery, delivered, deliveryFailed, nextReviewRounds, now: ts }),
      );
      changed(item.captainId);
    }

    return noticesSent;
  }

  function pollPullRequests(): Promise<number> {
    if (activePrPoll) return activePrPoll;
    activePrPoll = runPrPoll().finally(() => {
      activePrPoll = null;
    });
    return activePrPoll;
  }

  function sweepGoalsAndQuiet(): number {
    const ts = now();
    let nudges = 0;
    for (const captain of store.listActiveCaptains()) {
      const items = store.listWorkItems(captain.id);
      const openDecisions = store.listDecisions(captain.id, 'open');
      const goals = store.listGoals(captain.id);

      for (const quiet of findNewlyQuietCrew(items, ts)) {
        store.updateWorkItem(captain.id, quiet.key, { quietNotifiedAt: ts, updatedAt: ts });
        enqueueCaptainEvent({
          captainId: captain.id,
          kind: 'crew_quiet',
          workKey: quiet.key,
          urgent: false,
          summary: `Crew "${quiet.title}" has been active with no updates for ${Math.round((ts - (quiet.lastActiveAt ?? ts)) / 60_000)}m.`,
        });
        nudges += 1;
      }

      for (const action of evaluateGoalNudges({ goals, items, openDecisionsCount: openDecisions.length, now: ts })) {
        if (action.kind === 'silent_nudge') {
          store.updateGoal(action.goal.id, {
            silentNudges: action.goal.silentNudges + 1,
            lastNudgeAt: ts,
            ...(action.pauseAfter ? { status: 'paused' } : {}),
            updatedAt: ts,
          });
          enqueueCaptainEvent({
            captainId: captain.id,
            kind: 'goal_nudge',
            workKey: null,
            urgent: false,
            summary: `${action.reason}${action.pauseAfter ? ' Goal auto-paused after 3 unanswered check-ins.' : ''}`,
            payload: { goalKey: action.goal.key, paused: action.pauseAfter },
          });
          nudges += 1;
        } else {
          store.updateGoal(action.goal.id, {
            measuredNudges: action.goal.measuredNudges + 1,
            lastNudgeAt: ts,
            updatedAt: ts,
          });
          enqueueCaptainEvent({
            captainId: captain.id,
            kind: 'goal_nudge',
            workKey: null,
            urgent: false,
            summary: action.reason,
            payload: { goalKey: action.goal.key },
          });
          nudges += 1;
        }
      }
    }
    return nudges;
  }

  /* --------------------------------- Views --------------------------------- */

  async function buildBridgeView(captain: Captain, viewerThreadId: ThreadId | null): Promise<CaptainBridgeView> {
    const ts = now();
    const rawItems = store.listWorkItems(captain.id);
    const openDecisions = store.listOpenDecisions(captain.id);
    const closedDecisions = store.listClosedDecisions(captain.id, 30);
    const decisions = [...openDecisions, ...closedDecisions];
    const goals = store.listGoals(captain.id);
    const recentEvents = store.listRecentEvents(captain.id, 30);
    const recentEffects: EffectView[] = store.listRecentEffects(captain.id, 20).map(e => ({
      id: e.id,
      decisionId: e.decisionId,
      workKey: e.workKey,
      kind: e.kind,
      state: e.state,
      error: e.error,
      updatedAt: e.updatedAt,
    }));

    // Re-read live BB pending interactions per crew thread (BB owns interaction truth!)
    const interactionErrors: string[] = [];
    const interactionLists = await Promise.all(
      rawItems
        .filter(i => i.threadId && i.threadState !== 'gone' && i.workState !== 'dropped')
        .map(async item => {
          const res = await agents
            .listPendingInteractions(item.threadId!)
            .catch(err => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }));
          if (!res.ok) {
            interactionErrors.push(`${item.key}: ${res.error}`);
            return [];
          }
          return res.interactions.map<RelayedInteractionView>(p => ({ ...p, workKey: item.key, workTitle: item.title }));
        }),
    );
    const interactionsError =
      interactionErrors.length > 0 ? `Could not load requests (${interactionErrors.join('; ')})` : null;
    const interactions = interactionLists.flat().sort((a, b) => a.createdAt - b.createdAt);
    const pendingInteractionThreads = new Set(interactions.map(i => i.threadId));
    const openDecisionWorkKeys = new Set(openDecisions.map(d => d.workKey).filter((k): k is WorkKey => k !== null));

    const itemViews: WorkItemView[] = rawItems
      .filter(i => i.workState !== 'dropped')
      .map(item => {
        const proj = projectStanding(item, {
          hasPendingInteraction: item.threadId !== null && pendingInteractionThreads.has(item.threadId),
          hasOpenDecision: openDecisionWorkKeys.has(item.key),
          now: ts,
        });
        return {
          key: item.key,
          title: item.title,
          doneWhen: item.doneWhen,
          isolation: item.isolation,
          baseBranch: item.baseBranch,
          threadId: item.threadId,
          threadState: item.threadState,
          workState: item.workState,
          standing: proj.standing,
          bucket: proj.bucket,
          needsYou: proj.needsYou,
          quietMs: proj.quietMs,
          lastSummary: item.lastSummary,
          proof: item.proof,
          lastError: item.lastError,
          reviewRounds: item.reviewRounds,
          prState: item.prState,
          prUrl: item.prUrl,
          prNumber: item.prNumber,
          prHeadSha: item.prHeadSha,
          prIsDraft: item.prIsDraft,
          prChecksStatus: item.prChecksStatus,
          prMergeable: item.prMergeable,
          provider: null,
          model: item.model,
          reasoning: null,
          account: null,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
        };
      });

    const itemByKey = new Map(rawItems.map(item => [item.key, item]));
    const decisionViews: DecisionView[] = decisions.map(d => ({
      id: d.id,
      revision: d.revision,
      status: d.status,
      author: d.author,
      workKey: d.workKey,
      prUrl: d.prUrl,
      title: d.title,
      summary: d.summary,
      recommendation: d.recommendation,
      proof: d.proof,
      risks: d.risks,
      changeFacts: buildChangeFacts(d, d.workKey ? (itemByKey.get(d.workKey) ?? null) : null),
      options: d.options.map(o => ({
        id: o.id,
        label: o.label,
        follows: o.follows,
        recommended: Boolean(o.recommended),
        danger: Boolean(o.danger),
        declines: Boolean(o.declines),
        effectKind: o.effect?.kind ?? null,
        effectSummary: describeHostEffect(o.effect),
      })),
      answeredOptionId: d.answeredOptionId,
      answeredNote: d.answeredNote,
      answeredAt: d.answeredAt,
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
    }));

    const goalViews: GoalView[] = goals.map(g => ({
      id: g.id,
      key: g.key,
      kind: g.kind,
      title: g.title,
      baseline: g.baseline,
      currentValue: g.currentValue,
      targetValue: g.targetValue,
      unit: g.unit,
      guardrailLabel: g.guardrailLabel,
      guardrailMin: g.guardrailMin,
      guardrailMax: g.guardrailMax,
      guardrailValue: g.guardrailValue,
      guardrailBreached: isGuardrailBreached(g),
      constraints: g.constraints,
      doneWhen: g.doneWhen,
      status: g.status,
      updatedAt: g.updatedAt,
    }));

    const viewerItem = viewerThreadId ? rawItems.find(i => i.threadId === viewerThreadId && i.workState !== 'dropped') : null;
    const viewerRole =
      viewerThreadId === captain.threadId ? 'captain' : viewerItem ? 'crew' : 'other';

    return {
      id: captain.id,
      threadId: captain.threadId,
      title: captain.title,
      statusLine: captain.statusLine,
      demoted: captain.demotedAt !== null,
      maxCrew: captain.maxCrew,
      liveCrewCount: countLiveCrew(rawItems),
      needsYouCount: openDecisions.length + interactions.length,
      viewerRole,
      viewerWorkKey: viewerItem?.key ?? null,
      sharedModel: resolveSharedModel(itemViews),
      items: itemViews,
      decisions: decisionViews,
      interactions,
      interactionsError,
      goals: goalViews,
      recentEvents: recentEvents.map(e => ({
        seq: e.seq,
        kind: e.kind,
        workKey: e.workKey,
        urgent: e.urgent,
        summary: e.summary,
        at: e.at,
      })),
      recentEffects,
      rulesCaptain: captain.rulesCaptain,
      rulesCrew: captain.rulesCrew,
      rulesRevision: captain.rulesRevision,
      memory: captain.memory,
      memoryRevision: captain.memoryRevision,
      memoryMaxChars: MEMORY_MAX_CHARS,
    };
  }

  async function viewForThread(threadId: ThreadId): Promise<CaptainBridgeView | null> {
    const r = roleOf(threadId);
    if (r.role === 'captain') return buildBridgeView(r.captain, threadId);
    if (r.role === 'crew') return buildBridgeView(r.captain, threadId);
    return null;
  }

  async function viewById(captainId: CaptainId, viewerThreadId?: ThreadId | null): Promise<CaptainBridgeView | null> {
    const captain = store.getCaptain(captainId);
    if (!captain) return null;
    return buildBridgeView(captain, viewerThreadId ?? null);
  }

  async function answerRelayedInteraction(input: {
    readonly captainId: CaptainId;
    readonly threadId: ThreadId;
    readonly interactionId: string;
    readonly kind?: RelayedInteractionView['kind'];
    readonly questionId?: string | null;
    readonly optionId?: string;
    readonly text?: string;
    readonly approve?: boolean;
  }): Promise<Outcome> {
    const res = await agents.respondInteraction(input.threadId, input.interactionId, {
      kind: input.kind,
      questionId: input.questionId,
      optionId: input.optionId,
      text: input.text,
      approve: input.approve,
    });
    changed(input.captainId);
    if (!res.ok) return { ok: false, text: res.error };
    return { ok: true, text: res.alreadyResolved ? 'Interaction was already answered.' : 'Sent answer directly to crew thread.' };
  }

  function dispose() {
    for (const id of timers.keys()) clearTimer(id);
  }

  return {
    roleOf,
    instructionsFor,
    promote,
    demote,
    executeCaptainTool,
    executeCrewReport,
    executeCrewMemory,
    answerDecision,
    answerRelayedInteraction,
    updateRulesByHuman,
    updateMemoryByHuman,
    settleWorkByHuman: (captainId: CaptainId, workKey: string, standing: DeclaredStanding) => {
      const c = store.getCaptain(captainId);
      return c ? settleWork({ captain: c, rawKey: workKey, standing }) : { ok: false, text: 'Captain not found.' };
    },
    stopCrewByHuman: async (captainId: CaptainId, workKey: string) => {
      const c = store.getCaptain(captainId);
      return c ? stopCrew(c, workKey) : { ok: false, text: 'Captain not found.' };
    },
    releaseCrewByHuman: async (captainId: CaptainId, workKey: string) => {
      const c = store.getCaptain(captainId);
      return c ? releaseCrew(c, workKey) : { ok: false, text: 'Captain not found.' };
    },
    adoptThreadByHuman: async (captainId: CaptainId, threadId: ThreadId) => {
      const c = store.getCaptain(captainId);
      return c ? adoptThread(c, threadId) : { ok: false, text: 'Captain not found.' };
    },
    withdrawDecisionByHuman: (captainId: CaptainId, decisionId: string, reason?: string) => {
      const c = store.getCaptain(captainId);
      return c ? withdrawDecision(c, decisionId, reason ?? 'Withdrawn by user') : { ok: false, text: 'Captain not found.' };
    },
    goalActionByHuman: (captainId: CaptainId, input: {
      readonly op: 'create' | 'measure' | 'pause' | 'resume' | 'close';
      readonly goalKey: string;
      readonly goalKind?: 'metric' | 'outcome';
      readonly title?: string;
      readonly doneWhen?: string;
      readonly baseline?: number;
      readonly targetValue?: number;
      readonly currentValue?: number;
      readonly unit?: string;
      readonly constraints?: string;
    }) => {
      const c = store.getCaptain(captainId);
      if (!c) return { ok: false, text: 'Captain not found.' };
      return handleGoal(c, {
        action: 'goal',
        goalOp: input.op,
        goalKey: input.goalKey,
        goalKind: input.goalKind,
        title: input.title,
        doneWhen: input.doneWhen,
        baseline: input.baseline,
        targetValue: input.targetValue,
        currentValue: input.currentValue,
        unit: input.unit,
        constraints: input.constraints,
      });
    },
    onThreadActive,
    onThreadIdle,
    onThreadFailed,
    onThreadGone,
    onInteractionPending,
    flushCaptain,
    reconcile,
    pollPullRequests,
    sweepGoalsAndQuiet,
    viewForThread,
    viewById,
    listActiveCaptains: () => store.listActiveCaptains(),
    dispose,
  };
}
