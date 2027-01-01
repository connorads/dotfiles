import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { canPublish, channel, cueFor, policies, type Cue } from './src/attention.ts';
import { decide, type Alert, type WorkerThread } from './src/decide.ts';
import { classifyInteraction } from './src/request-kind.ts';

const delivery = z.object({
  ok: z.literal(true),
  channels: z.array(z.enum(['web', 'desktop', 'mobile'])),
});

export default function plugin(bb: BbPluginApi) {
  bb.settings.define({
    visual: { type: 'select', label: 'In-app notifications', options: [...policies], default: 'Always' },
    workerCompletions: { type: 'boolean', label: 'Show worker completion notices', default: false },
    audio: { type: 'select', label: 'Sound cues', options: [...policies], default: 'Blurred' },
  });

  function publish(thread: WorkerThread, cue: Cue | null, interactionId?: string) {
    if (!cue || !canPublish(thread)) return;
    bb.realtime.publish(channel, {
      cue, threadId: thread.id, title: (thread.title ?? thread.titleFallback ?? thread.id).slice(0, 120),
      ...(interactionId ? { interactionId } : {}),
    });
  }
  bb.events.on('thread.idle', ({ thread }) => publish(thread, cueFor({ kind: 'idle', thread })));
  bb.events.on('thread.failed', ({ thread }) => publish(thread, cueFor({ kind: 'failed' })));

  async function push(alert: Alert) {
    const pluginId = 'push-notifications';
    const { channels } = await bb.sdk.plugins.callRpc({
      pluginId, method: 'notifications.send',
      input: { title: alert.pushTitle, body: alert.pushBody, threadId: alert.workerThreadId },
      outputSchema: delivery,
    });
    if (!channels.length) {
      bb.log.warn('worker-attention: no channel received the push. Check channels and subscriptions with bb push-notifications status.');
    } else if (!channels.includes('mobile')) {
      // Web and desktop broadcasts do not establish whether a phone can receive alerts.
      const { subscriptions } = await bb.sdk.plugins.callRpc({
        pluginId, method: 'pushSubscriptions.list', input: {},
        outputSchema: z.object({ subscriptions: z.array(z.unknown()) }),
      });
      if (!subscriptions.length) {
        bb.log.warn(`worker-attention: no mobile subscriptions. Push broadcast only to ${channels.join(', ')}.`);
      }
    }
  }

  // interaction.pending fires once per committed row. Guard against replays within this plugin lifetime.
  const alerted = new Set<string>();
  bb.events.on('interaction.pending', async ({ thread, interaction }) => {
    if (interaction.status !== 'pending' || alerted.has(interaction.id)) return;
    alerted.add(interaction.id);
    if (alerted.size > 1024) {
      const [oldest] = alerted;
      if (oldest !== undefined) alerted.delete(oldest);
    }
    const request = classifyInteraction(interaction);
    publish(thread, cueFor({ kind: 'pending', category: request.category }), interaction.id);
    const alert = decide(thread, interaction, request);
    if (!alert) return;

    const results = await Promise.allSettled([
      push(alert),
      bb.sdk.threads.send({
        threadId: alert.ownerThreadId,
        mode: 'auto',
        input: [{ type: 'text', text: alert.ownerMessage, mentions: [] }],
      }),
    ]);
    for (const r of results) {
      if (r.status === 'rejected') bb.log.warn(`worker-attention: ${String(r.reason)}`);
    }
  });
}
