import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { registerBotAgentTools } from './src/agent-tools.ts';
import { createBotService } from './src/bot-service.ts';
import { createBotThreads } from './src/bot-threads.ts';
import { BOTS_CHANGED_CHANNEL } from './src/constants.ts';
import { getSystemTimezone } from './src/engine.ts';
import { BOTS_MIGRATIONS } from './src/migrations.ts';
import { createNotificationDispatcher } from './src/notifier.ts';
import { registerBotRpcAndCli } from './src/rpc-cli.ts';
import { createBotScheduler } from './src/scheduler.ts';
import { createBotStore } from './src/store.ts';
import type { NotificationSettings, Sql } from './src/types.ts';

const sendNotificationOutputSchema = z.object({
  ok: z.literal(true),
  channels: z.array(z.enum(['web', 'desktop', 'mobile'])),
});

export interface BotsPluginTestOptions {
  now?: () => number;
  pollIntervalMs?: number;
  openSql?: () => Sql;
  verificationWaitTimeoutMs?: number;
  onReady?: (controls: { sweepDueBots: () => Promise<void> }) => void;
}

export function createBotsPlugin(options: BotsPluginTestOptions = {}) {
  return function plugin(bb: BbPluginApi) {
    const nowFn = options.now ?? Date.now;
    const defaultTimezone = getSystemTimezone();

    const settingsHandle = bb.settings.define({
      bbPushEnabled: {
        type: 'boolean',
        label: 'Notify via BB push',
        description: 'Deliver bot alerts through BB push-notifications.',
        default: true,
      },
      quietHoursStart: {
        type: 'string',
        label: 'Quiet hours start',
        description:
          'Local start time in HH:MM (e.g. 22:00). Non-urgent pushes defer until quiet hours end.',
        default: '',
      },
      quietHoursEnd: {
        type: 'string',
        label: 'Quiet hours end',
        description: 'Local end time in HH:MM (e.g. 07:30).',
        default: '',
      },
      quietHoursTimezone: {
        type: 'string',
        label: 'Quiet hours timezone',
        description: 'IANA timezone (defaults to server timezone when blank).',
        default: '',
      },
    });

    const sql: Sql = options.openSql
      ? options.openSql()
      : (() => {
          const db = bb.storage.database();
          bb.storage.migrate(db, BOTS_MIGRATIONS);
          return {
            exec: statement => db.exec(statement),
            prepare: statement => db.prepare<unknown[]>(statement),
          };
        })();

    const store = createBotStore(sql);
    const publishChanged = (botId?: string) => {
      bb.realtime.publish(BOTS_CHANGED_CHANNEL, botId ? { botId } : {});
    };

    const getNotificationSettings = async (): Promise<NotificationSettings> => {
      const s = await settingsHandle.get();
      return {
        bbPushEnabled: s.bbPushEnabled,
        quietHoursStart: s.quietHoursStart,
        quietHoursEnd: s.quietHoursEnd,
        quietHoursTimezone: s.quietHoursTimezone,
      };
    };

    const sendBbPush = async (args: {
      title: string;
      body: string;
      threadId?: string;
    }): Promise<string[]> => {
      const res = await bb.sdk.plugins.callRpc({
        pluginId: 'push-notifications',
        method: 'notifications.send',
        input: {
          title: args.title,
          ...(args.body ? { body: args.body } : {}),
          ...(args.threadId ? { threadId: args.threadId } : {}),
        },
        outputSchema: sendNotificationOutputSchema,
      });
      return res.channels;
    };

    const notifier = createNotificationDispatcher({
      getSettings: getNotificationSettings,
      sendBbPush,
      now: nowFn,
      defaultTimezone,
      logWarn: msg => bb.log.warn(msg),
    });

    const threads = createBotThreads({
      bb,
      store,
      publishChanged,
      now: nowFn,
    });

    const scheduler = createBotScheduler({
      bb,
      store,
      notifier,
      threads,
      onRunnerFailed: args => service.handleRunnerFailed(args),
      onReviewDue: args => service.handleReviewDue(args),
      publishChanged,
      ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
      now: nowFn,
    });

    const service = createBotService({
      bb,
      store,
      threads,
      scheduler,
      notifier,
      getNotificationSettings,
      defaultTimezone,
      publishChanged,
      ...(options.verificationWaitTimeoutMs !== undefined
        ? { verificationWaitTimeoutMs: options.verificationWaitTimeoutMs }
        : {}),
      now: nowFn,
    });

    threads.registerThreadHooks({
      onThreadIdle: args => service.handleThreadIdle(args),
      onThreadFailed: args => service.handleThreadFailed(args),
      onThreadArchived: args => service.handleThreadArchived(args),
      onThreadDeleted: args => service.handleThreadDeleted(args),
      onInteractionPending: args => service.handleInteractionPending(args),
      onHumanRead: args => service.handleHumanRead(args),
    });

    registerBotAgentTools({ bb, service, threads });
    registerBotRpcAndCli({ bb, service });
    scheduler.registerBackgroundService(options.onReady);
  };
}

export default createBotsPlugin();
