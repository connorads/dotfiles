import { randomUUID } from 'node:crypto';
import { cliCommand, defineCli, PluginCliError, type BbPluginApi } from '@get-bb/plugin-sdk';
import type {
  BotDetailView,
  BotRunView,
  BotSummaryView,
  BotThreadView,
  CreateBotInput,
  NotificationPolicyView,
  TestNotifyResult,
} from '../contracts.ts';
import type { ExecutorThreadChoice, NotificationChannel } from './types.ts';

export interface BotsCliUpdateInput {
  botId: string;
  name?: string;
  agreement?: string;
  cron?: string | null;
  timezone?: string;
  pushEnabled?: boolean;
  status?: 'watching' | 'paused' | 'done' | 'archived';
  executorChoice?: ExecutorThreadChoice;
  providerId?: string;
  model?: string;
  reasoningLevel?: string;
}

export interface BotsCliDeps {
  listBots: (includeAll: boolean) => BotSummaryView[];
  getBot: (botId: string) => Promise<{
    bot: BotDetailView;
    runs: BotRunView[];
    threads: BotThreadView[];
    model: string | null;
    reasoningLevel: string | null;
  }>;
  createBot: (input: CreateBotInput) => Promise<BotSummaryView>;
  updateBot: (input: BotsCliUpdateInput) => Promise<BotDetailView>;
  runBotNow: (botId: string) => Promise<{ runId: string | null; outcome: string }>;
  setBotStatus: (
    botId: string,
    status: 'watching' | 'paused' | 'done' | 'archived',
  ) => Promise<BotSummaryView>;
  testNotify: (args: {
    botId?: string;
  }) => Promise<{
    policy: NotificationPolicyView;
    delivered: NotificationChannel[];
    results: TestNotifyResult[];
  }>;
}

function parseExecutorFlag(value: string | undefined): ExecutorThreadChoice | undefined {
  if (!value) return undefined;
  if (value === 'default') return { kind: 'default' };
  if (value === 'off') return { kind: 'off' };
  return { kind: 'connection', id: value };
}

function parseWakeAtFlag(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/u.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    throw new PluginCliError(`Invalid --wake-at timestamp "${value}".`, {
      code: 'invalid_wake_at',
      hint: 'Pass an ISO-8601 timestamp (e.g. 2026-03-12T10:00:00Z) or epoch milliseconds.',
    });
  }
  return parsed;
}

function formatLastChecked(lastCheckedAt: number | null): string {
  if (lastCheckedAt === null) return 'never';
  return new Date(lastCheckedAt).toISOString();
}

export function registerBotsCli(bb: BbPluginApi, deps: BotsCliDeps): void {
  bb.cli.register(
    defineCli({
      name: 'bots',
      summary: 'Manage scheduled BB bots',
      commands: {
        list: cliCommand({
          summary: 'List bots',
          options: {
            all: { type: 'boolean', default: false, description: 'Include done and archived bots.' },
            json: { type: 'boolean', default: false, description: 'Output JSON.' },
          },
          run: async ({ options }) => {
            const bots = deps.listBots(Boolean(options.all));
            if (options.json) {
              return { exitCode: 0, stdout: JSON.stringify(bots, null, 2) };
            }
            if (bots.length === 0) {
              return { exitCode: 0, stdout: 'No bots configured.' };
            }
            const lines = bots.map(
              bot =>
                `${bot.id}  ${bot.name}  [${bot.status}]  ${bot.scheduleLabel}  push=${bot.pushEnabled ? 'on' : 'off'}${bot.needsYou ? '  needs_you=true' : ''}  checked=${formatLastChecked(bot.lastCheckedAt)}`,
            );
            return { exitCode: 0, stdout: lines.join('\n') };
          },
        }),

        get: cliCommand({
          summary: 'Inspect a single bot in detail',
          positionals: [{ name: 'botId', description: 'Bot ID.', required: true }],
          options: {
            json: { type: 'boolean', default: false, description: 'Output JSON.' },
          },
          run: async ({ positionals, options }) => {
            const detail = await deps.getBot(positionals.botId);
            if (options.json) {
              return { exitCode: 0, stdout: JSON.stringify(detail, null, 2) };
            }
            const { bot } = detail;
            const lines = [
              `${bot.id}  ${bot.name}  [${bot.status}]`,
              `schedule: ${bot.scheduleLabel}`,
              `provider: ${bot.providerId}${detail.model ? ` / ${detail.model}` : ''}`,
              `executor: ${bot.executorChoice.kind === 'connection' ? (bot.executorConnectionName ?? bot.executorChoice.id) : bot.executorChoice.kind}`,
              `thread: ${bot.threadId ?? 'none'} (gen ${bot.threadGeneration})`,
              `checked: ${formatLastChecked(bot.lastCheckedAt)}`,
              ...(bot.blocker ? [`blocker: [${bot.blocker.code}] ${bot.blocker.summary}`] : []),
              ...(bot.attentionSummary ? [`attention: ${bot.attentionSummary}`] : []),
              ...(bot.statusSummary ? [`summary: ${bot.statusSummary}`] : []),
            ];
            return { exitCode: 0, stdout: lines.join('\n') };
          },
        }),

        spawn: cliCommand({
          summary: 'Create and spawn a new bot',
          positionals: [
            { name: 'name', description: 'Bot display name (optional when --prompt is provided).', required: false },
          ],
          options: {
            prompt: {
              type: 'string',
              description: 'Initial Turn-1 prompt describing what the bot should do.',
            },
            cron: { type: 'string', description: '5-field cron schedule.' },
            tz: { type: 'string', description: 'IANA timezone (e.g. Europe/London).' },
            agreement: { type: 'string', description: 'Standing agreement for the bot.' },
            'wake-at': { type: 'string', description: 'One-shot wakeup timestamp (ISO-8601 or epoch ms).' },
            'wake-label': { type: 'string', description: 'Label for the one-shot wakeup.' },
            project: { type: 'string', description: 'Project ID.' },
            executor: { type: 'string', description: 'Executor binding: default, off, or a connection ID.' },
            provider: { type: 'string', description: 'Provider ID.' },
            model: { type: 'string', description: 'Model ID.' },
            reasoning: { type: 'string', description: 'Reasoning level.' },
            permission: { type: 'string', description: 'Permission mode: accept-edits, auto, or full.' },
            json: { type: 'boolean', default: false, description: 'Output JSON.' },
          },
          run: async ({ positionals, options }) => {
            const name = positionals.name?.trim();
            const prompt = options.prompt?.trim();
            if (!name && !prompt) {
              throw new PluginCliError('Provide either a bot <name> or --prompt.', {
                code: 'missing_name_or_prompt',
                hint: 'Run `bb bots spawn "Status Watcher"` or `bb bots spawn --prompt "Check status every morning"`.',
              });
            }
            const permission = options.permission as CreateBotInput['permissionMode'] | undefined;
            if (permission && !['accept-edits', 'auto', 'full'].includes(permission)) {
              throw new PluginCliError(`Invalid permission mode "${permission}".`, {
                code: 'invalid_permission',
                hint: 'Use accept-edits, auto, or full.',
              });
            }

            const wakeAt = parseWakeAtFlag(options['wake-at']);
            const wakeups =
              wakeAt !== undefined
                ? [
                    {
                      id: `wkp_${randomUUID().slice(0, 8)}`,
                      at: wakeAt,
                      label: options['wake-label']?.trim() || 'Follow-up',
                    },
                  ]
                : undefined;

            const bot = await deps.createBot({
              ...(name ? { name } : {}),
              ...(prompt ? { initialPrompt: prompt } : {}),
              ...(options.cron !== undefined ? { cron: options.cron } : {}),
              ...(options.tz ? { timezone: options.tz } : {}),
              ...(options.agreement !== undefined ? { agreement: options.agreement } : {}),
              ...(wakeups ? { wakeups } : {}),
              ...(options.project ? { projectId: options.project } : {}),
              ...(options.executor ? { executorChoice: parseExecutorFlag(options.executor) } : {}),
              ...(options.provider ? { providerId: options.provider } : {}),
              ...(options.model ? { model: options.model } : {}),
              ...(options.reasoning ? { reasoningLevel: options.reasoning } : {}),
              ...(permission ? { permissionMode: permission } : {}),
            });

            if (options.json) {
              return { exitCode: 0, stdout: JSON.stringify(bot, null, 2) };
            }
            return {
              exitCode: 0,
              stdout: `Created bot ${bot.id} (${bot.name}) · [${bot.status}] · thread ${bot.threadId ?? 'none'} · ${bot.scheduleLabel}`,
            };
          },
        }),

        update: cliCommand({
          summary: 'Update a bot agreement, schedule, Executor binding, model, provider, or status',
          positionals: [{ name: 'botId', description: 'Bot ID.', required: true }],
          options: {
            name: { type: 'string', description: 'New bot display name.' },
            agreement: { type: 'string', description: 'Updated standing agreement.' },
            cron: { type: 'string', description: '5-field cron schedule (pass empty string to clear).' },
            tz: { type: 'string', description: 'IANA timezone.' },
            'push-on': { type: 'boolean', default: false, description: 'Enable push notifications.' },
            'push-off': { type: 'boolean', default: false, description: 'Disable push notifications.' },
            status: { type: 'string', description: 'Bot status: watching, paused, done, or archived.' },
            executor: { type: 'string', description: 'Executor binding: off or connection ID.' },
            provider: { type: 'string', description: 'Provider ID (rotates thread if changed).' },
            model: { type: 'string', description: 'Model ID.' },
            reasoning: { type: 'string', description: 'Reasoning level.' },
            json: { type: 'boolean', default: false, description: 'Output JSON.' },
          },
          run: async ({ positionals, options }) => {
            if (options['push-on'] && options['push-off']) {
              throw new PluginCliError('Specify at most one of --push-on or --push-off.', {
                code: 'conflicting_options',
              });
            }
            const status = options.status as BotsCliUpdateInput['status'] | undefined;
            if (status && !['watching', 'paused', 'done', 'archived'].includes(status)) {
              throw new PluginCliError(`Invalid status "${status}".`, {
                code: 'invalid_status',
                hint: 'Use watching, paused, done, or archived.',
              });
            }

            const updated = await deps.updateBot({
              botId: positionals.botId,
              ...(options.name !== undefined ? { name: options.name } : {}),
              ...(options.agreement !== undefined ? { agreement: options.agreement } : {}),
              ...(options.cron !== undefined ? { cron: options.cron.trim() || null } : {}),
              ...(options.tz !== undefined ? { timezone: options.tz } : {}),
              ...(options['push-on'] ? { pushEnabled: true } : {}),
              ...(options['push-off'] ? { pushEnabled: false } : {}),
              ...(status ? { status } : {}),
              ...(options.executor ? { executorChoice: parseExecutorFlag(options.executor) } : {}),
              ...(options.provider ? { providerId: options.provider } : {}),
              ...(options.model ? { model: options.model } : {}),
              ...(options.reasoning ? { reasoningLevel: options.reasoning } : {}),
            });

            if (options.json) {
              return { exitCode: 0, stdout: JSON.stringify(updated, null, 2) };
            }
            return {
              exitCode: 0,
              stdout: `Updated ${updated.id} (${updated.name}) · [${updated.status}] · ${updated.scheduleLabel}`,
            };
          },
        }),

        run: cliCommand({
          summary: 'Run a bot check immediately',
          positionals: [{ name: 'botId', description: 'Bot ID.', required: true }],
          options: {
            json: { type: 'boolean', default: false, description: 'Output JSON.' },
          },
          run: async ({ positionals, options }) => {
            const result = await deps.runBotNow(positionals.botId);
            if (options.json) {
              return { exitCode: 0, stdout: JSON.stringify(result, null, 2) };
            }
            return {
              exitCode: 0,
              stdout: `Bot ${positionals.botId}: ${result.outcome}${result.runId ? ` (${result.runId})` : ''}`,
            };
          },
        }),

        pause: cliCommand({
          summary: 'Pause a bot',
          positionals: [{ name: 'botId', description: 'Bot ID.', required: true }],
          options: {
            json: { type: 'boolean', default: false, description: 'Output JSON.' },
          },
          run: async ({ positionals, options }) => {
            const bot = await deps.setBotStatus(positionals.botId, 'paused');
            if (options.json) {
              return { exitCode: 0, stdout: JSON.stringify(bot, null, 2) };
            }
            return { exitCode: 0, stdout: `Paused ${bot.id} (${bot.name}).` };
          },
        }),

        resume: cliCommand({
          summary: 'Resume a paused bot',
          positionals: [{ name: 'botId', description: 'Bot ID.', required: true }],
          options: {
            json: { type: 'boolean', default: false, description: 'Output JSON.' },
          },
          run: async ({ positionals, options }) => {
            const bot = await deps.setBotStatus(positionals.botId, 'watching');
            if (options.json) {
              return { exitCode: 0, stdout: JSON.stringify(bot, null, 2) };
            }
            return { exitCode: 0, stdout: `Resumed ${bot.id} (${bot.name}).` };
          },
        }),

        archive: cliCommand({
          summary: 'Soft-archive a bot (reversible)',
          positionals: [{ name: 'botId', description: 'Bot ID.', required: true }],
          options: {
            json: { type: 'boolean', default: false, description: 'Output JSON.' },
          },
          run: async ({ positionals, options }) => {
            const bot = await deps.setBotStatus(positionals.botId, 'archived');
            if (options.json) {
              return { exitCode: 0, stdout: JSON.stringify(bot, null, 2) };
            }
            return { exitCode: 0, stdout: `Archived ${bot.id} (${bot.name}).` };
          },
        }),

        'test-notify': cliCommand({
          summary: 'Send a test notification through BB push-notifications and the bot policy gate',
          options: {
            bot: {
              type: 'string',
              description: 'Optional bot ID to evaluate per-bot push policy against.',
            },
            json: { type: 'boolean', default: false, description: 'Output JSON.' },
          },
          run: async ({ options }) => {
            const outcome = await deps.testNotify(options.bot ? { botId: options.bot } : {});
            if (options.json) {
              return { exitCode: 0, stdout: JSON.stringify(outcome, null, 2) };
            }
            const lines = [
              `policy: ${outcome.policy.allowed ? 'allowed' : `blocked (${outcome.policy.reason ?? 'unknown'})`}${outcome.policy.deferredUntil ? ` until ${new Date(outcome.policy.deferredUntil).toISOString()}` : ''}`,
              ...outcome.results.map(r => `${r.channel}: ${r.status} (${r.detail})`),
            ];
            return { exitCode: 0, stdout: lines.join('\n') };
          },
        }),
      },
    }),
  );
}
