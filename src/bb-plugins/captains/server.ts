import { randomUUID } from 'node:crypto';
import { PluginCliError, cliCommand, defineCli, type BbPluginApi } from '@get-bb/plugin-sdk';
import { bridgeDirective, changedChannel, rpcContract } from './contracts.ts';
import { createDetails } from './details.ts';
import {
  DEFAULT_MAX_CREW,
  DEFAULT_MAX_HOLD_MS,
  DEFAULT_SETTLE_MS,
  type CaptainId,
} from './src/domain.ts';
import type { RelayedInteractionView } from './src/format.ts';
import { createGhPrPoller } from './src/pr-watcher.ts';
import { createCaptainService, type AgentsPort, type Outcome } from './src/service.ts';
import { createStore, migrations } from './src/store.ts';
import { captainToolSchema, crewMemoryToolSchema, crewReportToolSchema } from './src/tool.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function parsePendingInteraction(
  threadId: string,
  raw: unknown,
): Omit<RelayedInteractionView, 'workKey' | 'workTitle'> | null {
  if (!isRecord(raw) || raw.status !== 'pending' || typeof raw.id !== 'string') return null;
  const payload = isRecord(raw.payload) ? raw.payload : raw;
  const rawKind = asString(payload.kind) || asString(raw.kind);
  const createdAt =
    typeof raw.createdAt === 'number'
      ? raw.createdAt
      : typeof raw.createdAt === 'string'
        ? Date.parse(raw.createdAt) || Date.now()
        : Date.now();

  if (rawKind === 'approval') {
    const subject = isRecord(payload.subject) ? payload.subject : {};
    const subjectKind = asString(subject.kind);
    let title = 'Approval requested';
    const descParts: string[] = [];
    if (subjectKind === 'command' && typeof subject.command === 'string') {
      title = 'Approve command';
      const cwdPrefix = typeof subject.cwd === 'string' && subject.cwd ? `cwd: ${subject.cwd}\n` : '';
      descParts.push(`${cwdPrefix}${subject.command}`);
    } else if (subjectKind === 'file_change') {
      title = 'Approve file edits';
      if (typeof subject.writeScope === 'string') descParts.push(`Write scope: ${subject.writeScope}`);
    } else if (subjectKind === 'permission_grant') {
      title = typeof subject.toolName === 'string' ? `Grant permission for ${subject.toolName}` : 'Grant permission';
    } else if (subjectKind === 'plan') {
      title = typeof subject.planFilePath === 'string' ? `Approve plan (${subject.planFilePath})` : 'Approve plan';
      if (typeof subject.plan === 'string' && subject.plan.trim()) descParts.push(subject.plan);
    } else if (subjectKind === 'tool_use') {
      const pres = isRecord(subject.presentation) ? subject.presentation : {};
      title = typeof pres.title === 'string' ? pres.title : typeof subject.tool === 'string' ? `Approve tool: ${subject.tool}` : 'Approve tool use';
      if (typeof pres.detail === 'string' && pres.detail.trim()) descParts.push(pres.detail);
    }
    if (typeof payload.reason === 'string' && payload.reason.trim()) {
      descParts.push(`Reason: ${payload.reason.trim()}`);
    }
    const fullDescription = descParts.length > 0 ? descParts.join('\n\n') : null;
    const tooLong = fullDescription !== null && fullDescription.length > 16_000;
    return {
      interactionId: raw.id,
      threadId,
      // Never allow blind 1-click approval of truncated text; force opening the crew thread if >16k chars.
      kind: tooLong ? 'other' : 'approval',
      questionId: null,
      title: title.slice(0, 180),
      description: tooLong
        ? `${fullDescription.slice(0, 2000)}\n\n[Truncated - open crew thread to inspect the complete request before approving.]`
        : fullDescription,
      options: [],
      allowFreeText: false,
      createdAt,
    };
  }

  if (rawKind === 'user_question') {
    const questions = Array.isArray(payload.questions)
      ? payload.questions.filter(isRecord)
      : [];
    const first = questions[0];
    if (!first || typeof first.id !== 'string') return null;
    if (questions.length > 1) {
      return {
        interactionId: raw.id,
        threadId,
        kind: 'other',
        questionId: null,
        title: `${questions.length} questions from crew`,
        description: `Open the crew thread to answer all ${questions.length} questions together.`,
        options: [],
        allowFreeText: false,
        createdAt,
      };
    }
    const rawOptions = Array.isArray(first.options) ? first.options : [];
    const options = rawOptions
      .filter(isRecord)
      .map((o, idx) => {
        const id = asString(o.value) || asString(o.id) || String(idx);
        const label = asString(o.label) || asString(o.value) || asString(o.id) || `Option ${idx + 1}`;
        return {
          id,
          label,
          description: typeof o.description === 'string' ? o.description : null,
        };
      });
    const title = typeof first.prompt === 'string' ? first.prompt : 'Question from crew';
    return {
      interactionId: raw.id,
      threadId,
      kind: 'question',
      questionId: first.id,
      title: title.slice(0, 180),
      description: null,
      options,
      allowFreeText: first.allowFreeText !== false,
      createdAt,
    };
  }

  const kind: RelayedInteractionView['kind'] = rawKind === 'plugin' ? 'plugin' : 'other';
  const title =
    typeof payload.title === 'string'
      ? payload.title
      : typeof payload.question === 'string'
        ? payload.question
        : 'Input requested';
  const description =
    typeof payload.description === 'string'
      ? payload.description
      : typeof payload.message === 'string'
        ? payload.message
        : null;

  return {
    interactionId: raw.id,
    threadId,
    kind,
    questionId: null,
    title: title.slice(0, 180),
    description: description ? description.slice(0, 800) : null,
    options: [],
    allowFreeText: payload.allowFreeText !== false,
    createdAt,
  };
}

export default function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    maxCrew: {
      type: 'number',
      label: 'Maximum live crew threads per Captain',
      description: 'Caps active and unsettled crew work items per Captain.',
      default: DEFAULT_MAX_CREW,
    },
    settleSeconds: {
      type: 'number',
      label: 'Completion coalescing settle window (seconds)',
      description: 'Holds routine sibling completions briefly so nearby finishes wake the Captain once. Urgent failures and asks bypass immediately.',
      default: Math.round(DEFAULT_SETTLE_MS / 1000),
    },
    maxHoldSeconds: {
      type: 'number',
      label: 'Maximum coalescing ceiling (seconds)',
      description: 'Upper bound before a coalesced wake flushes regardless of active siblings.',
      default: Math.round(DEFAULT_MAX_HOLD_MS / 1000),
    },
  });

  const db = bb.storage.database();
  bb.storage.migrate(db, [...migrations]);
  const store = createStore({ exec: sql => db.exec(sql), prepare: sql => db.prepare<unknown[]>(sql) });

  const agents: AgentsPort = {
    async getThreadInfo(threadId) {
      try {
        const t = await bb.sdk.threads.get({ threadId });
        return {
          title: t.title ?? t.titleFallback ?? threadId,
          projectId: t.projectId,
          environmentId: t.environmentId ?? null,
          providerId: t.providerId,
        };
      } catch {
        return null;
      }
    },

    async spawnCrew(req) {
      const captainThread = await bb.sdk.threads.get({ threadId: req.captainThreadId });
      const baseBranch = req.baseBranch
        ? { kind: 'named' as const, name: req.baseBranch }
        : { kind: 'default' as const };
      const environment =
        req.isolation === 'worktree'
          ? {
              type: 'host' as const,
              workspace: {
                type: 'managed-worktree' as const,
                baseBranch,
              },
            }
          : captainThread.environmentId
            ? { type: 'reuse' as const, environmentId: captainThread.environmentId }
            : { type: 'project-default' as const };

      const worker = await bb.sdk.threads.spawn({
        projectId: captainThread.projectId,
        environment,
        prompt: req.prompt,
        title: req.title,
        parentThreadId: req.captainThreadId,
        // Critical: disable native BB parent notifications so our coalesced wake engine is the single wake channel!
        parentNotifications: 'off',
        providerId: req.providerId ?? captainThread.providerId,
        ...(req.model ? { model: req.model } : {}),
        pluginMetadata: {
          captainId: req.captainId,
          captainRole: 'crew',
          captainWorkKey: req.workKey,
        },
      });
      return worker.id;
    },

    async tagThread(threadId, metadata) {
      const set: Record<string, string | number | boolean | null> = {};
      const remove: string[] = [];
      for (const [k, v] of Object.entries(metadata)) {
        if (v === null || v === undefined) remove.push(k);
        else if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') set[k] = v;
      }
      await bb.sdk.threads.updatePluginMetadata({
        threadId,
        ...(Object.keys(set).length > 0 ? { set } : {}),
        ...(remove.length > 0 ? { remove } : {}),
      });
    },

    async wake(threadId, text, opts) {
      await bb.sdk.threads.send({
        threadId,
        mode: 'queue-if-active',
        input: [{ type: 'text', text, mentions: [], ...(opts?.visibility ? { visibility: opts.visibility } : {}) }],
        ...(opts?.senderThreadId ? { senderThreadId: opts.senderThreadId } : {}),
      });
    },

    async stop(threadId) {
      const res = await bb.sdk.threads.stop({ threadId });
      if (res.status === 'stopping') {
        throw new Error('Thread is still stopping and has not confirmed idle yet.');
      }
    },

    async readOutput(threadId) {
      const out = await bb.sdk.threads.output({ threadId });
      return out.output ?? null;
    },

    async observe(threadId) {
      const [thread] = await bb.sdk.threads.list({ threadIds: [threadId], archived: false, limit: 1 });
      if (!thread) return { state: 'gone' };
      if (thread.status === 'error') {
        return { state: 'failed', title: thread.title ?? undefined, error: 'Turn failed.' };
      }
      if (thread.status !== 'idle') {
        return { state: 'working', title: thread.title ?? undefined };
      }
      const lastReply = await bb.sdk.threads
        .output({ threadId })
        .then(r => r.output ?? null)
        .catch(() => null);
      return { state: 'idle', title: thread.title ?? undefined, lastReply };
    },

    async findCrewByWorkKey(captainId, workKey) {
      try {
        const list = await bb.sdk.threads.list({ archived: false, limit: 100 });
        if (list.length === 0) return null;
        const { threads } = await bb.sdk.threads.experimental_listPluginMetadata({
          threadIds: list.map(t => t.id),
        });
        const hit = threads.find(
          t => t.metadata.captainId === captainId && t.metadata.captainWorkKey === workKey,
        );
        return hit ? hit.threadId : null;
      } catch {
        return null;
      }
    },

    async listPendingInteractions(threadId) {
      try {
        const res: unknown = await bb.sdk.threads.interactions.list({ threadId });
        const items = Array.isArray(res)
          ? res
          : isRecord(res) && Array.isArray(res.interactions)
            ? res.interactions
            : [];
        const interactions = items
          .map(item => parsePendingInteraction(threadId, item))
          .filter((x): x is Omit<RelayedInteractionView, 'workKey' | 'workTitle'> => x !== null);
        return { ok: true, interactions };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    async respondInteraction(threadId, interactionId, payload) {
      try {
        if (payload.approve !== undefined || payload.kind === 'approval') {
          await bb.sdk.threads.interactions.resolve({
            threadId,
            interactionId,
            resolution: payload.approve
              ? { decision: 'allow_once', grantedPermissions: null }
              : { decision: 'deny' },
          });
        } else if (payload.kind === 'question' || payload.questionId) {
          const qid = payload.questionId ?? 'default';
          await bb.sdk.threads.interactions.resolve({
            threadId,
            interactionId,
            resolution: {
              kind: 'user_answer',
              answers: {
                [qid]: {
                  selected: payload.optionId ? [payload.optionId] : [],
                  ...(payload.text ? { freeText: payload.text } : {}),
                },
              },
            },
          });
        } else if (payload.kind === 'plugin') {
          const value = payload.optionId
            ? { selectedOptionId: payload.optionId, ...(payload.text ? { text: payload.text } : {}) }
            : { text: payload.text ?? '' };
          await bb.sdk.threads.interactions.respond({
            threadId,
            interactionId,
            value,
          });
        } else {
          const value = payload.optionId
            ? { selectedOptionId: payload.optionId, ...(payload.text ? { text: payload.text } : {}) }
            : { text: payload.text ?? '' };
          await bb.sdk.threads.interactions.resolve({
            threadId,
            interactionId,
            resolution: { kind: 'request_answer', value },
          });
        }
        return { ok: true };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/interaction\b.*(already|not found|resolved|expired|no longer pending)|already resolved|not pending/i.test(msg)) {
          return { ok: true, alreadyResolved: true };
        }
        return { ok: false, error: msg };
      }
    },
  };

  const service = createCaptainService({
    store,
    agents,
    prPoller: createGhPrPoller(),
    now: Date.now,
    newId: randomUUID,
    defaults: async () => {
      const cfg = await settings.get();
      return {
        maxCrew: Math.max(1, Math.min(24, Number(cfg.maxCrew) || DEFAULT_MAX_CREW)),
        settleMs: Math.max(1, Math.min(60, Number(cfg.settleSeconds) || 5)) * 1000,
        maxHoldMs: Math.max(5, Math.min(300, Number(cfg.maxHoldSeconds) || 30)) * 1000,
      };
    },
    log: msg => bb.log.warn(msg),
    changed: captainId => bb.realtime.publish(changedChannel, { captainId }),
    directive: captainId => `::${bridgeDirective}{id="${captainId}"}`,
  });

  const toToolResult = ({ ok, text }: Outcome) => ({ content: [{ type: 'text' as const, text }], isError: !ok });

  // Single umbrella tool on ordinary & Captain threads so mid-session promotion works immediately without restarting the session.
  bb.agents.registerTool({
    name: 'captain',
    description:
      'Manage a long-lived Captain orchestrator that delegates work to isolated crew threads (git worktrees), maintains a durable work ledger, '
      + 'surfaces structured Decision Cards for human choices, tracks metric/outcome goals, and watches crew PRs safely. '
      + 'Call action="promote" to turn this thread into a Captain. Non-blocking by design: dispatch independent tasks and end your turn without waiting.',
    presentation: { label: { pending: 'Updating Captain bridge', completed: 'Updated Captain bridge' } },
    parameters: captainToolSchema,
    execute: async (input, ctx) => toToolResult(await service.executeCaptainTool(ctx.threadId, input)),
  });

  bb.agents.registerTool({
    name: 'crew_report',
    description:
      'Report outcome, verification proof, blockers, PR URL (starts automatic injection-safe PR watching), or a structured human Decision Card back to your Captain.',
    presentation: { label: { pending: 'Reporting to Captain', completed: 'Reported to Captain' } },
    parameters: crewReportToolSchema,
    execute: async (input, ctx) => toToolResult(service.executeCrewReport(ctx.threadId, input)),
  });

  bb.agents.registerTool({
    name: 'crew_memory',
    description:
      'Read or update the Captain\'s bounded shared memory (notes only; never overrides CREW rules). Use edit with exact-once matching to prune obsolete lines.',
    presentation: { label: { pending: 'Updating Captain memory', completed: 'Updated Captain memory' }, suppress: true },
    parameters: crewMemoryToolSchema,
    execute: async (input, ctx) => toToolResult(service.executeCrewMemory(ctx.threadId, input)),
  });

  bb.agents.configure(context => {
    const threadId = context.thread?.id;
    const isCrew = context.pluginMetadata.captainRole === 'crew' || (threadId ? service.roleOf(threadId).role === 'crew' : false);
    if (isCrew) {
      const instructions = threadId ? service.instructionsFor(threadId) : null;
      return {
        tools: ['crew_report', 'crew_memory'],
        skills: [],
        ...(instructions ? { instructions } : {}),
      };
    }
    const isCaptain = context.pluginMetadata.captainRole === 'captain' || (threadId ? service.roleOf(threadId).role === 'captain' : false);
    if (isCaptain && threadId) {
      const instructions = service.instructionsFor(threadId);
      return {
        tools: ['captain'],
        skills: [],
        ...(instructions ? { instructions } : {}),
      };
    }
    return { tools: ['captain'], skills: [] };
  });

  bb.events.on('thread.active', ({ thread }) => service.onThreadActive(thread.id));
  bb.events.on('thread.idle', ({ thread, lastAssistantText }) => service.onThreadIdle(thread.id, lastAssistantText));
  bb.events.on('thread.failed', ({ thread, error }) => service.onThreadFailed(thread.id, error ?? 'unknown error'));
  bb.events.on('thread.archived', ({ thread }) => service.onThreadGone(thread.id));
  bb.events.on('thread.deleted', ({ thread }) => service.onThreadGone(thread.id));
  bb.events.on('interaction.pending', ({ thread, interaction }) => {
    if (interaction.status !== 'pending') return;
    const parsed = parsePendingInteraction(thread.id, interaction);
    service.onInteractionPending(thread.id, interaction.id, parsed?.title ?? 'Input required');
  });

  const enrich = createDetails(bb);

  bb.rpc.register(rpcContract, {
    bridgeForThread: async ({ threadId }) => ({ bridge: await enrich(await service.viewForThread(threadId)) }),
    bridgeById: async ({ captainId, viewerThreadId }) => ({
      bridge: await enrich(await service.viewById(captainId, viewerThreadId ?? null)),
    }),
    promote: ({ threadId, title }) => service.promote(threadId, title),
    demote: ({ captainId }) => service.demote(captainId),
    answerDecision: ({ captainId, decisionId, expectedRevision, optionId, note }) =>
      service.answerDecision({ captainId, decisionId, expectedRevision, optionId, note }),
    withdrawDecision: ({ captainId, decisionId, reason }) =>
      service.withdrawDecisionByHuman(captainId, decisionId, reason),
    answerInteraction: ({ captainId, threadId, interactionId, kind, questionId, optionId, text, approve }) =>
      service.answerRelayedInteraction({
        captainId,
        threadId,
        interactionId,
        kind,
        questionId,
        optionId,
        text,
        approve,
      }),
    adoptThread: ({ captainId, threadId }) => service.adoptThreadByHuman(captainId, threadId),
    goalAction: ({ captainId, ...rest }) => service.goalActionByHuman(captainId, rest),
    settleWork: ({ captainId, workKey, standing }) => service.settleWorkByHuman(captainId, workKey, standing),
    stopWork: ({ captainId, workKey }) => service.stopCrewByHuman(captainId, workKey),
    releaseWork: ({ captainId, workKey }) => service.releaseCrewByHuman(captainId, workKey),
    saveRules: ({ captainId, expectedRevision, rulesCaptain, rulesCrew }) =>
      service.updateRulesByHuman(captainId, expectedRevision, rulesCaptain, rulesCrew),
    saveMemory: ({ captainId, expectedRevision, memory }) =>
      service.updateMemoryByHuman(captainId, expectedRevision, memory),
    pollPrs: async () => {
      const count = await service.pollPullRequests();
      return { ok: true, text: `Polled watched PRs (${count} notice${count === 1 ? '' : 's'} dispatched).` };
    },
  });

  const printed = ({ ok, text }: Outcome) => (ok ? { exitCode: 0, stdout: text } : { exitCode: 1, stderr: text });

  const resolveCaptainId = (explicitId: string | undefined, threadId: string | undefined): CaptainId => {
    if (explicitId) return explicitId;
    if (threadId) {
      const r = service.roleOf(threadId);
      if (r.role === 'captain' || r.role === 'crew') return r.captain.id;
    }
    const active = service.listActiveCaptains();
    if (active.length === 1) return active[0]!.id;
    throw new PluginCliError(active.length ? 'More than one Captain is active.' : 'No active Captain found.', {
      code: 'captain_not_selected',
      hint: active.length ? 'Pass --captain <id>. Run `bb captains list` to see IDs.' : 'Promote a thread with `bb captains promote`.',
    });
  };

  bb.cli.register(
    defineCli({
      name: 'captains',
      summary: 'Manage long-lived BB Captains, crew work ledgers, decisions, and PR watches',
      commands: {
        list: cliCommand({
          summary: 'List active Captains',
          run: async () => {
            const rows = service.listActiveCaptains();
            const stdout =
              rows.map(c => `${c.id}  ${c.threadId}  ${c.title}${c.statusLine ? ` - ${c.statusLine}` : ''}`).join('\n')
              || 'No active Captains.';
            return { exitCode: 0, stdout };
          },
        }),
        promote: cliCommand({
          summary: 'Promote the current or named thread to a Captain',
          options: {
            thread: { type: 'string' as const, description: 'Thread id to promote. Defaults to the current BB thread.' },
            title: { type: 'string' as const, description: 'Optional Captain title.' },
          },
          run: async ({ options }, ctx) => {
            const targetThread = options.thread ?? ctx.threadId;
            if (!targetThread) {
              throw new PluginCliError('No thread specified.', { code: 'thread_required', hint: 'Pass --thread <id> or run inside a BB thread.' });
            }
            return printed(await service.promote(targetThread, options.title));
          },
        }),
        status: cliCommand({
          summary: 'Show Captain bridge snapshot (crew, open decisions, goals)',
          options: { captain: { type: 'string' as const, description: 'Captain id from `bb captains list`.' } },
          run: async ({ options }, ctx) => {
            const id = resolveCaptainId(options.captain, ctx.threadId);
            const view = await service.viewById(id, ctx.threadId ?? null);
            if (!view) return { exitCode: 1, stderr: `Captain ${id} not found.` };
            const lines = [
              `${view.title} (${view.id}) · thread ${view.threadId}`,
              `Status: ${view.statusLine ?? '(none)'} · Live crew: ${view.liveCrewCount}/${view.maxCrew} · Needs you: ${view.needsYouCount}`,
              '',
              'Crew:',
              ...(view.items.length
                ? view.items.map(i => `  - ${i.key} [${i.standing}] ${i.title}${i.prNumber ? ` (PR #${i.prNumber} ${i.prChecksStatus})` : ''}`)
                : ['  (none)']),
              '',
              'Open decisions:',
              ...(view.decisions.filter(d => d.status === 'open').length
                ? view.decisions.filter(d => d.status === 'open').map(d => `  - ${d.id} (rev ${d.revision}): ${d.title}`)
                : ['  (none)']),
            ];
            return { exitCode: 0, stdout: lines.join('\n') };
          },
        }),
        demote: cliCommand({
          summary: 'Turn a Captain back into an ordinary thread (keeps crew threads intact)',
          options: { captain: { type: 'string' as const, description: 'Captain id from `bb captains list`.' } },
          run: async ({ options }, ctx) => printed(await service.demote(resolveCaptainId(options.captain, ctx.threadId))),
        }),
        adopt: cliCommand({
          summary: 'Adopt an existing BB thread into a Captain\'s crew',
          positionals: [{ name: 'threadId', description: 'Existing thread ID to adopt.', required: true }],
          options: { captain: { type: 'string' as const, description: 'Captain id from `bb captains list`.' } },
          run: async ({ positionals, options }, ctx) => {
            const id = resolveCaptainId(options.captain, ctx.threadId);
            return printed(await service.adoptThreadByHuman(id, positionals.threadId));
          },
        }),
        poll: cliCommand({
          summary: 'Run one injection-safe PR poll and goal/quiet sweep now',
          run: async () => {
            const prNotices = await service.pollPullRequests();
            const nudges = service.sweepGoalsAndQuiet();
            return { exitCode: 0, stdout: `PR notices: ${prNotices}, goal/quiet nudges: ${nudges}` };
          },
        }),
      },
    }),
  );

  bb.background.service('captains-reconcile', {
    start: async signal => {
      if (signal.aborted) {
        service.dispose();
        return;
      }
      await service.reconcile();
      await new Promise<void>(resolve => {
        if (signal.aborted) {
          service.dispose();
          resolve();
          return;
        }
        signal.addEventListener(
          'abort',
          () => {
            service.dispose();
            resolve();
          },
          { once: true },
        );
      });
    },
  });

  // 2-minute PR poll & 5-minute goal/quiet sweep (pi-roam / Capy cadence)
  bb.background.schedule('captains-pr-poll', '*/2 * * * *', async () => {
    await service.pollPullRequests();
  });

  bb.background.schedule('captains-sweep', '*/5 * * * *', async () => {
    service.sweepGoalsAndQuiet();
  });
}
