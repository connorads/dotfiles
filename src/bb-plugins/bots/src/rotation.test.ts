import { DatabaseSync } from 'node:sqlite';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { describe, expect, it } from 'vitest';
import { buildRotationHandoffPrompt, createBotThreads } from './bot-threads.ts';
import { BOTS_MIGRATIONS } from './migrations.ts';
import { createBotStore } from './store.ts';
import type { Sql } from './types.ts';

function openMemorySql(): Sql {
  const db = new DatabaseSync(':memory:');
  for (const statement of BOTS_MIGRATIONS) {
    db.exec(statement);
  }
  return {
    exec: s => db.exec(s),
    prepare: s => db.prepare(s) as unknown as ReturnType<Sql['prepare']>,
  };
}

describe('crash-safe provider rotation', () => {
  it('builds a clean quoted handoff seed with agreement, state, and at most 8 run summaries', () => {
    const store = createBotStore(openMemorySql());
    const bot = store.createBot({
      id: 'bot_rot',
      name: 'Follow-up Watcher',
      status: 'watching',
      threadId: 'thr_gen1',
      threadGeneration: 1,
      projectId: 'proj_alpha',
      environmentJson: JSON.stringify({ type: 'project-default' }),
      providerId: 'codex',
      executorChoiceJson: JSON.stringify({ kind: 'connection', id: 'conn_alpha' }),
      agreement: 'Watch Acme Support Ticket #42 weekdays at 09:00.',
      stateJson: JSON.stringify({ ticketId: 42, stage: 'awaiting_reply' }),
      nowMs: 1_000,
    });
    for (let i = 1; i <= 10; i++) {
      store.createRun({
        id: `run_${i}`,
        botId: bot.id,
        trigger: 'schedule',
        status: 'nothing_to_do',
        summary: `Check #${i} quiet`,
        startedAt: 1_000 + i * 60_000,
        finishedAt: 1_000 + i * 60_000 + 500,
      });
    }

    const runs = store.listRuns(bot.id, 10);
    const seed = buildRotationHandoffPrompt(bot, runs);
    expect(seed).toContain('generation 2');
    expect(seed).toContain('> Watch Acme Support Ticket #42 weekdays at 09:00.');
    expect(seed).toContain('"ticketId":42');
    expect(seed).toContain('last 8');
    expect(seed).toContain('Check #10 quiet');
    expect(seed).toContain('Check #3 quiet');
    expect(seed).not.toContain('Check #2 quiet');
    expect(seed).not.toContain('Check #1 quiet');
  });

  it('rejects rotation while thread is busy and rotates cleanly when idle without pausing', async () => {
    let nowMs = 10_000;
    const store = createBotStore(openMemorySql());
    const bot = store.createBot({
      id: 'bot_rot',
      name: 'Follow-up Watcher',
      status: 'watching',
      threadId: 'thr_gen1',
      threadGeneration: 1,
      projectId: 'proj_alpha',
      environmentJson: JSON.stringify({ type: 'project-default' }),
      providerId: 'codex',
      executorChoiceJson: JSON.stringify({ kind: 'connection', id: 'conn_alpha' }),
      agreement: 'Watch ticket #42.',
      stateJson: JSON.stringify({ ticketId: 42 }),
      nowMs,
    });

    let threadStatus: 'idle' | 'active' = 'active';
    const spawnCalls: Array<Record<string, unknown>> = [];
    const archivedIds: string[] = [];
    let unexpectedArchiveCallback = false;

    const host = createFakePluginHost({
      pluginId: 'bots',
      sdk: {
        providers: {
          list: async () =>
            [
              { id: 'codex', available: true, capabilities: { permissionModes: ['auto', 'full'] } },
              { id: 'acp-gemini', available: true, capabilities: { permissionModes: ['full'] } },
            ] as never,
          models: async args =>
            ({
              models:
                args?.providerId === 'acp-gemini'
                  ? [{ id: 'gem', model: 'gemini-2.5-pro', isDefault: true, defaultReasoningEffort: 'high' }]
                  : [],
            }) as never,
        },
        threads: {
          get: async ({ threadId }) => makeThreadResponse({ id: threadId, status: threadStatus }),
          spawn: async args => {
            spawnCalls.push(args as unknown as Record<string, unknown>);
            return makeThreadResponse({
              id: 'thr_gen2',
              projectId: args.projectId,
              providerId: args.providerId ?? 'acp-gemini',
              status: 'idle',
            });
          },
          archive: async ({ threadId }) => {
            archivedIds.push(threadId);
            await host.harness.emitThreadEvent('thread.archived', {
              thread: makeThreadResponse({ id: threadId }),
            });
            return { ok: true as const } as never;
          },
        },
      },
    });

    const threads = createBotThreads({
      bb: host.bb,
      store,
      publishChanged: () => {},
      now: () => nowMs,
    });
    threads.registerThreadHooks({
      onThreadIdle: async () => {},
      onThreadFailed: async () => {},
      onThreadArchived: () => {
        unexpectedArchiveCallback = true;
      },
      onThreadDeleted: () => {},
      onInteractionPending: async () => {},
      onHumanRead: () => {},
    });

    // Busy thread is rejected clearly.
    await expect(
      threads.rotateBotThread(bot.id, { providerId: 'acp-gemini' }),
    ).rejects.toThrow(/busy/i);
    expect(spawnCalls).toHaveLength(0);

    // Once idle, rotation succeeds atomically.
    threadStatus = 'idle';
    nowMs = 20_000;
    const result = await threads.rotateBotThread(bot.id, { providerId: 'acp-gemini' });
    expect(result.previousThreadId).toBe('thr_gen1');
    expect(result.threadId).toBe('thr_gen2');
    expect(result.generation).toBe(2);
    expect(result.bot.status).toBe('watching');
    expect(result.bot.providerId).toBe('acp-gemini');
    expect(result.bot.threadId).toBe('thr_gen2');
    expect(result.bot.threadGeneration).toBe(2);

    // Spawn args carry concrete Executor submission, generation metadata, and ACP full permission.
    expect(spawnCalls[0]!['pluginMetadata']).toEqual({ botId: bot.id, generation: 2 });
    expect(spawnCalls[0]!['pluginSubmission']).toEqual({
      pluginId: 'executor',
      data: { executorChoice: { kind: 'connection', id: 'conn_alpha' } },
    });
    expect(spawnCalls[0]!['permissionMode']).toBe('full');
    expect(spawnCalls[0]!['model']).toBe('gemini-2.5-pro');

    // Old thread was guarded before archive so thread.archived did not auto-pause.
    expect(archivedIds).toEqual(['thr_gen1']);
    expect(unexpectedArchiveCallback).toBe(false);

    // Lineage recorded in bot_threads.
    const lineage = store.listBotThreads(bot.id);
    expect(lineage).toHaveLength(2);
    expect(lineage[0]).toMatchObject({ threadId: 'thr_gen2', generation: 2, providerId: 'acp-gemini', retiredAt: null });
    expect(lineage[1]).toMatchObject({ threadId: 'thr_gen1', generation: 1, providerId: 'codex', retiredAt: 20_000 });
  });
});
