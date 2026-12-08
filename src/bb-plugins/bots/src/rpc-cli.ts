import {
  experimental_PluginRpcRefusal,
  PluginCliError,
  type BbPluginApi,
} from '@get-bb/plugin-sdk';
import { rpcContract } from '../contracts.ts';
import type { BotService } from './bot-service.ts';
import { registerBotsCli, type BotsCliUpdateInput } from './cli.ts';

function requireClientCaller(
  ctx: { experimental_caller: { kind: string } },
  actionDescription: string,
): void {
  if (ctx.experimental_caller.kind !== 'client') {
    throw new experimental_PluginRpcRefusal({
      code: 'forbidden',
      message: `${actionDescription} can only be invoked by an interactive client.`,
    });
  }
}

export function registerBotRpcAndCli(deps: { bb: BbPluginApi; service: BotService }): void {
  const { bb, service } = deps;

  bb.rpc.register(rpcContract, {
    async bootstrap() {
      return service.bootstrap();
    },

    async getBot({ botId }) {
      return service.getBotDetailBundle(botId);
    },

    async getBotCard({ botId }) {
      return service.getBotCard(botId);
    },

    async getBotDraft({ draftId }) {
      return service.getBotDraft(draftId);
    },

    async listLinkedBots({ originThreadId }) {
      return service.listLinkedBots(originThreadId);
    },

    async createBot(input, ctx) {
      requireClientCaller(ctx, 'Creating a bot');
      const created = await service.createBot(input);
      return { bot: created.summary };
    },

    async updateBot(input, ctx) {
      requireClientCaller(ctx, 'Updating a bot');
      const bot = await service.updateBot(input);
      return { bot };
    },

    async setExecutor({ botId, executorChoice, recheck }, ctx) {
      requireClientCaller(ctx, 'Changing Executor account');
      const bot = await service.setExecutor(botId, executorChoice, { recheck });
      return { bot };
    },

    async rotateProvider({ botId, providerId, model, reasoningLevel }, ctx) {
      requireClientCaller(ctx, 'Switching bot provider');
      return service.rotateProvider(botId, { providerId, model, reasoningLevel });
    },

    async setBotStatus({ botId, status }, ctx) {
      requireClientCaller(ctx, 'Changing bot status');
      const bot = await service.setStatus(botId, status);
      return { bot };
    },

    async markBotRead({ botId }, ctx) {
      requireClientCaller(ctx, 'Marking bot read');
      service.markRead(botId);
      return { ok: true as const };
    },

    async markBotUnread({ botId, summary }, ctx) {
      requireClientCaller(ctx, 'Marking bot unread');
      service.markUnread(botId, summary);
      return { ok: true as const };
    },

    async runBotNow({ botId }, ctx) {
      requireClientCaller(ctx, 'Running a bot check');
      return service.runBotNow(botId);
    },

    async resetBotContext({ botId }, ctx) {
      requireClientCaller(ctx, 'Resetting bot context');
      await service.resetBotContext(botId);
      return { ok: true as const };
    },

    async recreateBotThread({ botId }, ctx) {
      requireClientCaller(ctx, 'Recreating a bot thread');
      const bot = await service.recreateBotThread(botId);
      return { bot };
    },

    async deleteBot({ botId, archiveThread }, ctx) {
      requireClientCaller(ctx, 'Deleting a bot');
      await service.deleteBot(botId, archiveThread !== false);
      return { ok: true as const };
    },

    async listExecutorConnections() {
      const res = await service.getExecutorConnections();
      return { available: res.available, connections: res.connections };
    },

    async testNotify({ botId }, ctx) {
      requireClientCaller(ctx, 'Sending test notifications');
      return service.testNotify(botId);
    },
  });

  registerBotsCli(bb, {
    listBots: includeAll => service.listBots(includeAll),
    getBot: async botId => {
      try {
        const detail = await service.getBotDetailBundle(botId);
        return {
          bot: detail.bot,
          runs: detail.runs,
          threads: detail.threads,
          model: detail.model,
          reasoningLevel: detail.reasoningLevel,
        };
      } catch (err) {
        throw new PluginCliError(err instanceof Error ? err.message : `Bot ${botId} not found.`, {
          code: 'not_found',
        });
      }
    },
    createBot: async input => (await service.createBot(input)).summary,
    updateBot: async (input: BotsCliUpdateInput) => {
      try {
        return await service.updateBot(input);
      } catch (err) {
        throw new PluginCliError(err instanceof Error ? err.message : 'Failed to update bot.', {
          code: 'update_failed',
        });
      }
    },
    runBotNow: async botId => {
      try {
        return await service.runBotNow(botId);
      } catch (err) {
        if (err instanceof experimental_PluginRpcRefusal) {
          throw new PluginCliError(err.message, {
            code: err.code === 'conflict' ? 'no_thread' : err.code,
            ...(err.code === 'conflict'
              ? { hint: 'Recreate the thread in the BB Bots UI before running.' }
              : {}),
          });
        }
        throw err;
      }
    },
    setBotStatus: async (botId, status) => {
      try {
        return await service.setStatus(botId, status);
      } catch (err) {
        throw new PluginCliError(
          err instanceof Error ? err.message : 'Failed to change status.',
          { code: 'status_failed' },
        );
      }
    },
    testNotify: ({ botId }) => service.testNotify(botId),
  });
}
