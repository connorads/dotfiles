import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { canPublish, channel, cueFor, policies, type Cue } from './src/attention.ts';
import { decide, type WorkerThread } from './src/decide.ts';

export default function plugin(bb: BbPluginApi) {
  bb.settings.define({
    visual: { type: 'select', label: 'In-app notifications', options: [...policies], default: 'Always' },
    workerCompletions: { type: 'boolean', label: 'Show worker completion notices', default: false },
    audio: { type: 'select', label: 'Sound cues', options: [...policies], default: 'Blurred' },
  });

  function publish(thread: WorkerThread, cue: Cue | null) {
    if (!cue || !canPublish(thread)) return;
    bb.realtime.publish(channel, {
      cue, threadId: thread.id, title: (thread.title ?? thread.titleFallback ?? thread.id).slice(0, 120),
    });
  }
  bb.events.on('thread.idle', ({ thread }) => publish(thread, cueFor({ kind: 'idle', thread })));
  bb.events.on('thread.failed', ({ thread }) => publish(thread, cueFor({ kind: 'failed' })));

  // interaction.pending fires once per committed row; the set guards against replays within this plugin lifetime.
  const alerted = new Set<string>();

  bb.events.on('interaction.pending', async ({ thread, interaction }) => {
    if (alerted.has(interaction.id)) return;
    alerted.add(interaction.id);
    if (alerted.size > 1024) {
      const [oldest] = alerted;
      if (oldest !== undefined) alerted.delete(oldest);
    }
    publish(thread, cueFor({ kind: 'pending', payload: interaction.payload.kind }));
    const alert = decide(thread, interaction);
    if (!alert) return;

    const results = await Promise.allSettled([
      // Explicit sends ignore thread visibility, unlike BB's automatic notifications.
      bb.sdk.plugins.callRpc({
        pluginId: 'push-notifications',
        method: 'notifications.send',
        input: { title: alert.pushTitle, body: alert.pushBody, threadId: alert.workerThreadId },
        outputSchema: z.unknown(),
      }),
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
