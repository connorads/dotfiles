import { randomUUID } from 'node:crypto';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import type { ConcreteExecutorChoice } from '../contracts.ts';
import {
  getExecutorConnectionNameMap,
  normaliseWakeupsInput,
  type BotService,
} from './bot-service.ts';
import type { BotThreads } from './bot-threads.ts';
import { CONFIRM_EXECUTOR_RENDERER_ID, PROVISIONAL_BOT_NAME } from './constants.ts';
import { parseBlockerJson, parseTimestampInput } from './engine.ts';
import { parseExecutorChoiceJson, resolveExecutorForThread } from './executor.ts';
import type { BotWakeup } from './types.ts';

const MAX_WAKEUPS_PER_BOT = 20;
const EXECUTOR_CONFIRM_TIMEOUT_MS = 5 * 60_000;

const wakeupInputSchema = z.object({
  id: z.string().min(1).max(64).optional(),
  at: z.union([z.number().finite(), z.string().trim().min(1)]),
  label: z.string().trim().max(120).optional(),
});

function isInteractionApproved(value: unknown): boolean {
  if (value === true) return true;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (obj['approved'] === true) return true;
    if (obj['action'] === 'approve' || obj['action'] === 'allow') return true;
  }
  return false;
}

function errorResult(text: string) {
  return {
    isError: true as const,
    content: [{ type: 'text' as const, text }],
  };
}

function jsonResult(payload: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
  };
}

export function registerBotAgentTools(deps: {
  bb: BbPluginApi;
  service: BotService;
  threads: BotThreads;
}): void {
  const { bb, service, threads } = deps;

  const notBotThreadResult = () => errorResult('Not an active bot thread');
  const notOrdinaryThreadResult = () =>
    errorResult('This tool is only available in ordinary top-level BB threads.');

  const resolveConfirmedExecutorChoice = async (args: {
    connectionId: string;
    callerThreadId: string;
    callerProjectId: string;
    signal: AbortSignal;
    botName: string;
    currentChoiceJson?: string;
  }): Promise<{ ok: true; choice: ConcreteExecutorChoice } | { ok: false; error: string }> => {
    if (args.connectionId === 'off') {
      return { ok: true, choice: { kind: 'off' } };
    }

    const executor = await service.getExecutorConnections();
    if (!executor.available) {
      return {
        ok: false,
        error: 'Executor is not available; cannot bind executorConnectionId.',
      };
    }

    const matched = executor.connections.find(conn => conn.id === args.connectionId);
    if (!matched) {
      const available = executor.connections.map(conn => `${conn.id} (${conn.name})`).join(', ');
      return {
        ok: false,
        error: `Unknown Executor connection "${args.connectionId}". Available: ${available || 'none'}.`,
      };
    }

    const callerResolved = await resolveExecutorForThread(bb, {
      threadId: args.callerThreadId,
      projectId: args.callerProjectId,
    });
    if (
      callerResolved.choice.kind === 'connection' &&
      callerResolved.choice.id === matched.id
    ) {
      return { ok: true, choice: { kind: 'connection', id: matched.id } };
    }

    const nameMap = getExecutorConnectionNameMap(executor.connections);
    const currentChoice = args.currentChoiceJson
      ? parseExecutorChoiceJson(args.currentChoiceJson)
      : null;
    const currentConnectionName =
      currentChoice?.kind === 'connection'
        ? (nameMap.get(currentChoice.id) ?? currentChoice.id)
        : null;

    const reply = await bb.ui.requestInput(
      {
        threadId: args.callerThreadId,
        rendererId: CONFIRM_EXECUTOR_RENDERER_ID,
        title: `Bind "${args.botName}" to Executor "${matched.name}"?`,
        payload: {
          botName: args.botName,
          targetConnectionId: matched.id,
          targetConnectionName: matched.name,
          currentConnectionName,
          callerConnectionName: callerResolved.connectionName,
        },
        timeoutMs: EXECUTOR_CONFIRM_TIMEOUT_MS,
        presentation: {
          label: {
            pending: `Waiting to confirm Executor "${matched.name}"`,
            completed: `Reviewed Executor "${matched.name}"`,
          },
        },
        describeSubmission: value => ({
          title: isInteractionApproved(value)
            ? `Confirmed Executor "${matched.name}"`
            : `Declined Executor "${matched.name}"`,
        }),
      },
      { signal: args.signal },
    );

    if (reply.outcome !== 'submitted' || !isInteractionApproved(reply.value)) {
      return {
        ok: false,
        error:
          reply.outcome === 'cancelled'
            ? `Switching Executor to "${matched.name}" was cancelled (${reply.reason}).`
            : `User declined binding Executor "${matched.name}".`,
      };
    }

    return { ok: true, choice: { kind: 'connection', id: matched.id } };
  };

  // --- 3-Tool Bot Core ---

  bb.agents.registerTool({
    name: 'bot_report',
    description:
      'Report the outcome of a bot verification or check: "ready" (sources verified, checking -> watching), "blocked" (missing access/sign-in), "quiet" (nothing to do, marks read, zero push - rejected while checking), "alert" (marks bot unread in Needs you, sends push, and if draft is passed returns a ::bot-draft directive to emit inline), or "done" (marks finite bot complete, stops future ticks, and notifies the user with a Reopen option).',
    presentation: {
      label: { pending: 'Reporting bot status', completed: 'Reported bot status' },
    },
    parameters: z
      .object({
        outcome: z.enum(['ready', 'blocked', 'quiet', 'alert', 'done']),
        summary: z.string().trim().min(1).max(500),
        headline: z.string().trim().min(1).max(120).optional(),
        sources: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
        blocker: z
          .object({
            code: z.string().trim().min(1).max(80).default('access_blocked'),
            summary: z.string().trim().min(1).max(400),
            missing: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
            fix: z
              .enum(['switch_account', 'sign_in', 'recheck', 'open_chat'])
              .default('switch_account'),
          })
          .optional(),
        title: z.string().trim().min(1).max(100).optional(),
        draft: z.string().max(16_000).optional(),
        link: z.string().trim().max(2_000).optional(),
        urgent: z.boolean().optional(),
        dedupeKey: z.string().max(80).optional(),
      })
      .strict(),
    async execute(params, ctx) {
      const bot = service.getActiveBotByThreadId(ctx.threadId);
      if (!bot) return notBotThreadResult();
      const res = await service.reportOutcome(bot, params);
      return res.ok ? jsonResult(res.payload) : errorResult(res.error);
    },
  });

  bb.agents.registerTool({
    name: 'bot_remember',
    description:
      'Persist structured memory JSON, update the 1-line sidebar status summary, or manage one-shot deadline wakeups. Allowed on any bot turn.',
    presentation: {
      label: { pending: 'Saving bot memory', completed: 'Saved bot memory' },
    },
    parameters: z
      .object({
        state: z.record(z.string(), z.unknown()).optional(),
        statusSummary: z.string().trim().max(120).nullable().optional(),
        wakeAt: z.union([z.number().finite(), z.string().trim().min(1)]).optional(),
        wakeLabel: z.string().trim().max(120).optional(),
        clearWakeups: z.union([z.boolean(), z.array(z.string().min(1))]).optional(),
      })
      .strict(),
    async execute(params, ctx) {
      const bot = service.getActiveBotByThreadId(ctx.threadId);
      if (!bot) return notBotThreadResult();
      const res = service.rememberState(bot, params);
      return res.ok ? jsonResult(res.payload) : errorResult(res.error);
    },
  });

  bb.agents.registerTool({
    name: 'bot_configure',
    description:
      'Update this bot\'s display name, standing agreement, schedule cron, timezone, or wakeups. Allowed ONLY during human-initiated turns (rejected on unattended scheduled ticks). Never mutates Executor scope, model, or paused status.',
    presentation: {
      label: { pending: 'Updating bot settings', completed: 'Updated bot settings' },
    },
    parameters: z
      .object({
        name: z.string().trim().min(1).max(80).optional(),
        agreement: z.string().max(16_000).optional(),
        scheduleCron: z.string().trim().max(120).nullable().optional(),
        timezone: z.string().trim().min(1).max(80).optional(),
        wakeups: z.array(wakeupInputSchema).max(MAX_WAKEUPS_PER_BOT).optional(),
        reviewAt: z.union([z.number().finite(), z.string().trim().min(1)]).nullable().optional(),
        onReview: z.enum(['done', 'pause']).nullable().optional(),
        statusSummary: z.string().trim().max(120).nullable().optional(),
      })
      .strict(),
    async execute(params, ctx) {
      const bot = service.getActiveBotByThreadId(ctx.threadId);
      if (!bot) return notBotThreadResult();
      const res = await service.configureFromChat(bot, ctx.threadId, params);
      return res.ok ? jsonResult(res.payload) : errorResult(res.error);
    },
  });

  // --- 6 Ordinary Top-Level Human Thread Tools ---

  bb.agents.registerTool({
    name: 'bots_create',
    description:
      'Create and spawn a delegated BB bot inheriting this thread\'s project, provider/model, and Executor connection. Waits briefly for Turn-1 source verification and returns a ::bot-card directive to embed verbatim.',
    presentation: {
      label: { pending: 'Creating bot', completed: 'Created bot' },
    },
    parameters: z
      .object({
        prompt: z.string().trim().min(1).max(8_000),
        name: z.string().trim().min(1).max(80).optional(),
        agreement: z.string().max(16_000).optional(),
        scheduleCron: z.string().trim().max(120).nullable().optional(),
        timezone: z.string().trim().min(1).max(80).optional(),
        wakeAt: z.union([z.number().finite(), z.string().trim().min(1)]).optional(),
        wakeLabel: z.string().trim().max(120).optional(),
        reviewAt: z.union([z.number().finite(), z.string().trim().min(1)]).nullable().optional(),
        onReview: z.enum(['done', 'pause']).nullable().optional(),
        providerId: z.string().trim().min(1).max(120).optional(),
        model: z.string().trim().min(1).max(200).optional(),
        reasoningLevel: z.string().trim().min(1).max(60).optional(),
        executorConnectionId: z.string().trim().min(1).max(120).optional(),
        workspace: z.enum(['personal', 'project']).optional(),
        waitForVerification: z.boolean().optional(),
      })
      .strict(),
    async execute(params, ctx) {
      if (!(await threads.isOrdinaryThread(ctx.threadId))) {
        return notOrdinaryThreadResult();
      }

      let wakeups: BotWakeup[] | undefined;
      if (params.wakeAt !== undefined) {
        const at = parseTimestampInput(params.wakeAt);
        if (at === null) {
          return errorResult(
            `Invalid wakeAt "${String(params.wakeAt)}". Use ISO-8601 or epoch milliseconds.`,
          );
        }
        wakeups = [
          {
            id: `wkp_${randomUUID().slice(0, 8)}`,
            at,
            label: (params.wakeLabel ?? 'Follow-up').trim().slice(0, 120),
          },
        ];
      }

      let reviewAt: number | null | undefined;
      if (params.reviewAt !== undefined) {
        if (params.reviewAt === null) {
          reviewAt = null;
        } else {
          const parsed = parseTimestampInput(params.reviewAt);
          if (parsed === null) {
            return errorResult(
              `Invalid reviewAt "${String(params.reviewAt)}". Use ISO-8601 or epoch milliseconds.`,
            );
          }
          reviewAt = parsed;
        }
      }

      let explicitExecutorChoice: ConcreteExecutorChoice | undefined;
      if (params.executorConnectionId !== undefined) {
        const resolved = await resolveConfirmedExecutorChoice({
          connectionId: params.executorConnectionId,
          callerThreadId: ctx.threadId,
          callerProjectId: ctx.projectId,
          signal: ctx.signal,
          botName: params.name?.trim() || PROVISIONAL_BOT_NAME,
        });
        if (!resolved.ok) return errorResult(resolved.error);
        explicitExecutorChoice = resolved.choice;
      }

      try {
        const created = await service.createBot({
          ...(params.name !== undefined ? { name: params.name } : {}),
          initialPrompt: params.prompt,
          ...(params.agreement !== undefined ? { agreement: params.agreement } : {}),
          ...(params.scheduleCron !== undefined ? { cron: params.scheduleCron } : {}),
          ...(params.timezone !== undefined ? { timezone: params.timezone } : {}),
          ...(wakeups ? { wakeups } : {}),
          ...(reviewAt !== undefined ? { reviewAt } : {}),
          ...(params.onReview !== undefined ? { onReview: params.onReview } : {}),
          ...(params.providerId !== undefined ? { providerId: params.providerId } : {}),
          ...(params.model !== undefined ? { model: params.model } : {}),
          ...(params.reasoningLevel !== undefined ? { reasoningLevel: params.reasoningLevel } : {}),
          ...(explicitExecutorChoice ? { executorChoice: explicitExecutorChoice } : {}),
          ...(params.workspace !== undefined ? { workspace: params.workspace } : {}),
          originThreadId: ctx.threadId,
          originProjectId: ctx.projectId ?? null,
        });

        let finalBot = created.bot;
        if (
          params.waitForVerification !== false &&
          finalBot.status === 'checking' &&
          finalBot.threadId
        ) {
          const settled = await service.waitForVerification(
            finalBot.id,
            finalBot.threadId,
            ctx.signal,
          );
          if (settled) finalBot = settled;
        }

        return jsonResult({
          botId: finalBot.id,
          name: finalBot.name,
          status: finalBot.status,
          statusSummary: finalBot.statusSummary,
          blocker: parseBlockerJson(finalBot.blockerJson),
          executorConnectionName: created.executorConnectionName,
          providerId: finalBot.providerId,
          model: created.model,
          threadId: finalBot.threadId,
          panelPath: `/plugins/bots/bots/${finalBot.id}`,
          directive: `::bot-card{id="${finalBot.id}"}`,
        });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : 'Failed to create bot.');
      }
    },
  });

  bb.agents.registerTool({
    name: 'bots_list',
    description: 'List configured BB bots with status, pending needs, schedule, and panel link.',
    presentation: {
      label: { pending: 'Listing bots', completed: 'Listed bots' },
    },
    parameters: z
      .object({
        includeArchived: z.boolean().optional(),
      })
      .strict(),
    async execute(params, ctx) {
      if (!(await threads.isOrdinaryThread(ctx.threadId))) {
        return notOrdinaryThreadResult();
      }

      const items = await service.listBotsWithMeta(Boolean(params.includeArchived));
      const bots = items.map(({ bot, summary }) => ({
        id: summary.id,
        name: summary.name,
        status: summary.status,
        needsYou: summary.needsYou,
        pushEnabled: summary.pushEnabled,
        statusSummary: summary.statusSummary,
        blocker: summary.blocker,
        scheduleLabel: summary.scheduleLabel,
        scheduleCron: summary.cron,
        wakeups: summary.wakeups,
        executorConnectionName: summary.executorConnectionName,
        providerId: bot.providerId,
        originThreadId: bot.originThreadId,
        nextRunAt: summary.nextRunAt,
        lastCheckedAt: summary.lastCheckedAt,
        panelPath: `/plugins/bots/bots/${summary.id}`,
      }));

      return jsonResult({ bots });
    },
  });

  bb.agents.registerTool({
    name: 'bots_get',
    description:
      'Inspect one BB bot in detail including agreement, memory, blocker, attention state, and recent runs.',
    presentation: {
      label: { pending: 'Inspecting bot', completed: 'Inspected bot' },
    },
    parameters: z
      .object({
        botId: z.string().min(1),
      })
      .strict(),
    async execute({ botId }, ctx) {
      if (!(await threads.isOrdinaryThread(ctx.threadId))) {
        return notOrdinaryThreadResult();
      }
      try {
        const bundle = await service.getBotDetailBundle(botId);
        return jsonResult({
          bot: bundle.bot,
          model: bundle.model,
          reasoningLevel: bundle.reasoningLevel,
          recentRuns: bundle.runs.slice(0, 10),
          threads: bundle.threads,
          panelPath: `/plugins/bots/bots/${bundle.bot.id}`,
          directive: `::bot-card{id="${bundle.bot.id}"}`,
        });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : `Bot ${botId} not found.`);
      }
    },
  });

  bb.agents.registerTool({
    name: 'bots_update',
    description:
      'Update an existing BB bot in place without wiping its chat: name, agreement, schedule, wakeups, push, status, same-provider model, cross-provider rotation, or Executor account (switches to a different Executor account than this thread\'s require user confirmation).',
    presentation: {
      label: { pending: 'Updating bot', completed: 'Updated bot' },
    },
    parameters: z
      .object({
        botId: z.string().min(1),
        name: z.string().trim().min(1).max(80).optional(),
        agreement: z.string().max(16_000).optional(),
        scheduleCron: z.string().trim().max(120).nullable().optional(),
        timezone: z.string().trim().min(1).max(80).optional(),
        wakeups: z.array(wakeupInputSchema).max(MAX_WAKEUPS_PER_BOT).optional(),
        reviewAt: z.union([z.number().finite(), z.string().trim().min(1)]).nullable().optional(),
        onReview: z.enum(['done', 'pause']).nullable().optional(),
        pushEnabled: z.boolean().optional(),
        status: z.enum(['paused', 'watching', 'done', 'archived']).optional(),
        providerId: z.string().trim().min(1).max(120).optional(),
        model: z.string().trim().min(1).max(200).optional(),
        reasoningLevel: z.string().trim().min(1).max(60).optional(),
        executorConnectionId: z.string().trim().min(1).max(120).optional(),
      })
      .strict(),
    async execute(params, ctx) {
      if (!(await threads.isOrdinaryThread(ctx.threadId))) {
        return notOrdinaryThreadResult();
      }

      const existing = service.getBotRecord(params.botId);
      if (!existing) {
        return errorResult(`Bot ${params.botId} not found.`);
      }

      let wakeups: BotWakeup[] | undefined;
      if (params.wakeups !== undefined) {
        const parsed = normaliseWakeupsInput(params.wakeups);
        if (!parsed.ok) return errorResult(parsed.error);
        wakeups = parsed.wakeups;
      }

      let reviewAt: number | null | undefined;
      if (params.reviewAt !== undefined) {
        if (params.reviewAt === null) {
          reviewAt = null;
        } else {
          const parsed = parseTimestampInput(params.reviewAt);
          if (parsed === null) {
            return errorResult(
              `Invalid reviewAt "${String(params.reviewAt)}". Use ISO-8601 or epoch milliseconds.`,
            );
          }
          reviewAt = parsed;
        }
      }

      let executorChoice: ConcreteExecutorChoice | undefined;
      if (params.executorConnectionId !== undefined) {
        const resolved = await resolveConfirmedExecutorChoice({
          connectionId: params.executorConnectionId,
          callerThreadId: ctx.threadId,
          callerProjectId: ctx.projectId,
          signal: ctx.signal,
          botName: existing.name,
          currentChoiceJson: existing.executorChoiceJson,
        });
        if (!resolved.ok) return errorResult(resolved.error);
        executorChoice = resolved.choice;
      }

      try {
        const updated = await service.updateBot(
          {
            botId: params.botId,
            ...(params.name !== undefined ? { name: params.name } : {}),
            ...(params.agreement !== undefined ? { agreement: params.agreement } : {}),
            ...(params.scheduleCron !== undefined ? { cron: params.scheduleCron } : {}),
            ...(params.timezone !== undefined ? { timezone: params.timezone } : {}),
            ...(wakeups !== undefined ? { wakeups } : {}),
            ...(reviewAt !== undefined ? { reviewAt } : {}),
            ...(params.onReview !== undefined ? { onReview: params.onReview } : {}),
            ...(params.pushEnabled !== undefined ? { pushEnabled: params.pushEnabled } : {}),
            ...(params.status !== undefined ? { status: params.status } : {}),
            ...(params.providerId !== undefined ? { providerId: params.providerId } : {}),
            ...(params.model !== undefined ? { model: params.model } : {}),
            ...(params.reasoningLevel !== undefined ? { reasoningLevel: params.reasoningLevel } : {}),
            ...(executorChoice !== undefined ? { executorChoice } : {}),
          },
          { recheckOnExecutorChange: executorChoice !== undefined },
        );

        return jsonResult({
          ok: true,
          bot: updated,
          panelPath: `/plugins/bots/bots/${updated.id}`,
          directive: `::bot-card{id="${updated.id}"}`,
        });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : 'Failed to update bot.');
      }
    },
  });

  bb.agents.registerTool({
    name: 'bots_run',
    description: 'Trigger an immediate check on a BB bot.',
    presentation: {
      label: { pending: 'Running bot check', completed: 'Triggered bot check' },
    },
    parameters: z
      .object({
        botId: z.string().min(1),
      })
      .strict(),
    async execute({ botId }, ctx) {
      if (!(await threads.isOrdinaryThread(ctx.threadId))) {
        return notOrdinaryThreadResult();
      }
      try {
        const res = await service.runBotNow(botId);
        return jsonResult({
          botId,
          runId: res.runId,
          outcome: res.outcome,
        });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : `Failed to run bot ${botId}.`);
      }
    },
  });

  bb.agents.registerTool({
    name: 'bots_archive',
    description: 'Soft-archive a BB bot (reversible, stops future ticks without deleting history).',
    presentation: {
      label: { pending: 'Archiving bot', completed: 'Archived bot' },
    },
    parameters: z
      .object({
        botId: z.string().min(1),
      })
      .strict(),
    async execute({ botId }, ctx) {
      if (!(await threads.isOrdinaryThread(ctx.threadId))) {
        return notOrdinaryThreadResult();
      }
      try {
        const archived = await service.setStatus(botId, 'archived');
        return jsonResult({
          ok: true,
          botId: archived.id,
          name: archived.name,
          status: archived.status,
        });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : 'Failed to archive bot.');
      }
    },
  });
}
