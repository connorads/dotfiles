import { DatabaseSync } from 'node:sqlite';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import type Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { indexStatusSchema, projectsOutputSchema, reindexOutputSchema, searchOutputSchema } from './contracts.ts';
import pluginDefault, { createPlugin } from './server.ts';
import type { EmbedderPort } from './src/ports.ts';

function withInMemorySqlite(bb: BbPluginApi): { bb: BbPluginApi; close: () => void } {
  const memDb = new DatabaseSync(':memory:');
  const storage: BbPluginApi['storage'] = {
    ...bb.storage,
    database: () => memDb as unknown as Database.Database,
    migrate: (target, statements) => {
      for (const statement of statements) {
        target.exec(statement);
      }
    },
  };
  const wrapped = new Proxy(bb, {
    get(target, prop, receiver) {
      if (prop === 'storage') {
        return storage;
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return {
    bb: wrapped,
    close: () => memDb.close(),
  };
}

function makeTimelinePage(args: {
  threadId: string;
  turns: ReadonlyArray<{ role: 'user' | 'assistant'; text: string; messageSeq: number }>;
  olderCursor?: { anchorId: string; anchorSeq: number } | null;
}) {
  return {
    rows: args.turns.map((turn) => ({
      id: `row_${turn.messageSeq}`,
      kind: 'conversation' as const,
      role: turn.role,
      text: turn.text,
      messageSeq: turn.messageSeq,
      sourceSeqStart: turn.messageSeq,
      sourceSeqEnd: turn.messageSeq,
      createdAt: 1_000 + turn.messageSeq,
      startedAt: 1_000 + turn.messageSeq,
      turnId: `turn_${turn.messageSeq}`,
      threadId: args.threadId,
      attachments: null,
      turnRequest:
        turn.role === 'user'
          ? { isGrouped: false, kind: 'message' as const, status: 'accepted' as const }
          : null,
      ...(turn.role === 'user' ? { initiator: 'user' as const, systemMessageKind: null } : {}),
    })),
    timelinePage: {
      historySnapshot: 'snap_1',
      olderCursor: args.olderCursor ?? null,
      olderRowsSourceSeqEnd: null,
      returnedSegmentCount: args.turns.length,
    },
    tag: 'tag_1',
  };
}

describe('thread-search server plugin', () => {
  it('wires RPC, lifecycle events, backfill, CLI, agent tool, and dispose cleanly', async () => {
    let embedderDisposed = false;
    const fakeEmbedder: EmbedderPort = {
      async embedDocument(text) {
        if (text.includes('GraphQL')) {
          return { ok: true, vector: new Float32Array([1, 0, 0]) };
        }
        return { ok: true, vector: new Float32Array([0, 1, 0]) };
      },
      async embedQuery(query) {
        const lower = query.toLowerCase();
        if (lower.includes('schema') || lower.includes('graphql')) {
          return { ok: true, vector: new Float32Array([1, 0, 0]) };
        }
        return { ok: true, vector: new Float32Array([0, 1, 0]) };
      },
      getState() {
        return { state: 'ready', detail: null };
      },
      async dispose() {
        embedderDisposed = true;
      },
    };

    const visibleActive = makeThreadResponse({
      id: 'thr_active',
      projectId: 'proj_web',
      title: 'GraphQL Schema Refactor',
      archivedAt: null,
      updatedAt: 5_000,
      visibility: 'visible',
    });

    const visibleArchived = makeThreadResponse({
      id: 'thr_archived',
      projectId: 'proj_ops',
      title: 'Kubernetes Ingress Certs',
      archivedAt: 4_000,
      updatedAt: 4_000,
      visibility: 'visible',
    });

    const hiddenThread = makeThreadResponse({
      id: 'thr_hidden',
      projectId: 'proj_web',
      title: 'Internal Hidden Worker',
      archivedAt: null,
      updatedAt: 6_000,
      visibility: 'hidden',
    });

    const deletedIds = new Set<string>();

    const host = createFakePluginHost({
      pluginId: 'thread-search',
      sdk: {
        projects: {
          list: async () =>
            [
              { id: 'proj_web', name: 'Web App', kind: 'standard' },
              { id: 'proj_ops', name: 'Ops', kind: 'standard' },
            ] as never,
        },
        threads: {
          list: async (args) => {
            if (args.offset && args.offset > 0) {
              return [] as never;
            }
            if (args.archived) {
              return [visibleArchived].filter((t) => !deletedIds.has(t.id)) as never;
            }
            return [visibleActive, hiddenThread].filter((t) => !deletedIds.has(t.id)) as never;
          },
          get: async ({ threadId }) => {
            if (threadId === visibleActive.id) return visibleActive;
            if (threadId === visibleArchived.id) return visibleArchived;
            if (threadId === hiddenThread.id) return hiddenThread;
            throw new Error('not found');
          },
          timeline: async (args) => {
            if (args.threadId === visibleActive.id) {
              return makeTimelinePage({
                threadId: visibleActive.id,
                turns: [
                  {
                    role: 'user',
                    text: 'Refactor the GraphQL schema resolvers for pagination.',
                    messageSeq: 1,
                  },
                  {
                    role: 'assistant',
                    text: 'Split resolver inputs into relay connection types.',
                    messageSeq: 2,
                  },
                ],
              }) as never;
            }
            return makeTimelinePage({
              threadId: args.threadId,
              turns: [
                {
                  role: 'user',
                  text: 'Rotate TLS certificates on Kubernetes ingress.',
                  messageSeq: 3,
                },
              ],
            }) as never;
          },
        },
      },
    });

    const sqliteHost = withInMemorySqlite(host.bb);
    await createPlugin({ embedder: fakeEmbedder })(sqliteHost.bb);

    // Run background backfill service.
    const backfill = host.harness.runService('backfill');
    await backfill.done;

    const statusRaw = await host.harness.callRpc('status', null);
    const status = indexStatusSchema.parse(statusRaw);
    expect(status.indexedThreads).toBe(2);
    expect(status.totalVisibleThreads).toBe(2);
    expect(status.embeddedThreads).toBe(2);
    expect(status.embedderState).toBe('ready');

    const projectsRaw = await host.harness.callRpc('projects', null);
    const projects = projectsOutputSchema.parse(projectsRaw);
    expect(projects.projects.map((p) => p.name).sort()).toEqual(['Ops', 'Web App']);

    const searchRaw = await host.harness.callRpc('search', {
      query: 'GraphQL schema',
      lifecycle: 'all',
      projectId: null,
      limit: 10,
    });
    const searchRes = searchOutputSchema.parse(searchRaw);
    expect(searchRes.mode).toBe('hybrid');
    expect(searchRes.hits[0]?.threadId).toBe('thr_active');
    expect(searchRes.hits[0]?.projectName).toBe('Web App');

    // Lifecycle events: hidden thread ignored; archive/unarchive/delete update index.
    await host.harness.emitThreadEvent('thread.idle', {
      thread: hiddenThread,
      lastAssistantText: 'hidden',
    });
    const statusAfterHidden = indexStatusSchema.parse(await host.harness.callRpc('status', null));
    expect(statusAfterHidden.indexedThreads).toBe(2);

    await host.harness.emitThreadEvent('thread.archived', {
      thread: { ...visibleActive, archivedAt: 7_000, updatedAt: 7_000 },
    });
    const activeOnly = searchOutputSchema.parse(
      await host.harness.callRpc('search', {
        query: 'GraphQL',
        lifecycle: 'active',
        projectId: null,
        limit: 10,
      }),
    );
    expect(activeOnly.hits).toHaveLength(0);

    await host.harness.emitThreadEvent('thread.unarchived', {
      thread: { ...visibleActive, archivedAt: null, updatedAt: 8_000 },
    });
    const activeAgain = searchOutputSchema.parse(
      await host.harness.callRpc('search', {
        query: 'GraphQL',
        lifecycle: 'active',
        projectId: null,
        limit: 10,
      }),
    );
    expect(activeAgain.hits.map((h) => h.threadId)).toEqual(['thr_active']);

    deletedIds.add(visibleArchived.id);
    await host.harness.emitThreadEvent('thread.deleted', {
      thread: visibleArchived,
    });
    const statusAfterDelete = indexStatusSchema.parse(await host.harness.callRpc('status', null));
    expect(statusAfterDelete.indexedThreads).toBe(1);

    // CLI commands: query --json, --status, --reindex.
    const cliSearch = await host.harness.runCli([
      'GraphQL',
      '--lifecycle',
      'active',
      '--limit',
      '5',
      '--json',
    ]);
    expect(cliSearch.exitCode).toBe(0);
    const cliSearchParsed = searchOutputSchema.parse(JSON.parse(cliSearch.stdout));
    expect(cliSearchParsed.hits.map((h) => h.threadId)).toEqual(['thr_active']);

    const cliStatus = await host.harness.runCli(['--status', '--json']);
    expect(cliStatus.exitCode).toBe(0);
    expect(indexStatusSchema.parse(JSON.parse(cliStatus.stdout)).indexedThreads).toBe(1);

    const cliReindex = await host.harness.runCli(['--reindex', '--json']);
    expect(cliReindex.exitCode).toBe(0);
    expect(reindexOutputSchema.parse(JSON.parse(cliReindex.stdout)).started).toBe(true);

    // Let background manual reindex settle before invoking RPC reindex.
    await new Promise((resolve) => setTimeout(resolve, 25));

    const reindexRpc = reindexOutputSchema.parse(
      await host.harness.callRpc('reindex', { force: false }),
    );
    expect(reindexRpc.started).toBe(true);

    // Agent tool invocation.
    const toolRes = await host.harness.callAgentTool('thread_search', {
      query: 'GraphQL',
      lifecycle: 'all',
      limit: 5,
    });
    expect(typeof toolRes).toBe('object');
    if (typeof toolRes === 'object' && toolRes !== null && 'content' in toolRes) {
      const firstPart = toolRes.content[0];
      expect(firstPart?.type).toBe('text');
      if (firstPart?.type === 'text') {
        const parsedTool = searchOutputSchema.parse(JSON.parse(firstPart.text));
        expect(parsedTool.hits.map((h) => h.threadId)).toEqual(['thr_active']);
      }
    }

    // Dispose cleans up embedder.
    await host.harness.dispose();
    sqliteHost.close();
    expect(embedderDisposed).toBe(true);
  });

  it('walks multi-page timelines with olderCursor and extracts nested turn conversation rows in ascending order', async () => {
    const timelineCalls: Array<{ beforeAnchorSeq?: number | string; beforeAnchorId?: string }> = [];
    const thread = makeThreadResponse({
      id: 'thr_paged',
      projectId: 'proj_p',
      title: null,
      titleFallback: 'Fallback Paged Title',
      archivedAt: null,
      updatedAt: 9_000,
      visibility: 'visible',
    });

    const host = createFakePluginHost({
      pluginId: 'thread-search',
      sdk: {
        projects: {
          list: async () => [{ id: 'proj_p', name: 'Paged Project', kind: 'standard' }] as never,
        },
        threads: {
          list: async (args) => {
            if (args.archived || (args.offset && args.offset > 0)) {
              return [] as never;
            }
            return [thread] as never;
          },
          get: async () => thread,
          timeline: async (args) => {
            timelineCalls.push({
              beforeAnchorSeq: args.beforeAnchorSeq,
              beforeAnchorId: args.beforeAnchorId,
            });
            if (args.beforeAnchorSeq === undefined) {
              return {
                rows: [
                  {
                    id: 'turn_row_2',
                    kind: 'turn',
                    turnId: 'turn_2',
                    status: 'completed',
                    summaryCount: 1,
                    completedAt: 2_000,
                    createdAt: 1_900,
                    startedAt: 1_900,
                    sourceSeqStart: 3,
                    sourceSeqEnd: 4,
                    threadId: thread.id,
                    children: [
                      {
                        id: 'row_4',
                        kind: 'conversation',
                        role: 'assistant',
                        text: 'Final nested conclusion mentioning quasar.',
                        messageSeq: 4,
                        sourceSeqStart: 4,
                        sourceSeqEnd: 4,
                        createdAt: 2_000,
                        startedAt: 2_000,
                        turnId: 'turn_2',
                        threadId: thread.id,
                        attachments: null,
                        turnRequest: null,
                      },
                    ],
                  },
                ],
                timelinePage: {
                  historySnapshot: 'snap_paged',
                  olderCursor: { anchorId: 'row_4', anchorSeq: 4 },
                  olderRowsSourceSeqEnd: 3,
                  returnedSegmentCount: 1,
                },
                tag: 'tag_new',
              } as never;
            }
            return makeTimelinePage({
              threadId: thread.id,
              turns: [
                { role: 'user', text: 'Initial opening question about pulsar.', messageSeq: 1 },
              ],
              olderCursor: null,
            }) as never;
          },
        },
      },
    });

    const sqliteHost = withInMemorySqlite(host.bb);
    const noopEmbedder: EmbedderPort = {
      embedDocument: async () => ({
        ok: false,
        reason: 'model_missing',
        message: 'not needed',
      }),
      embedQuery: async () => ({
        ok: false,
        reason: 'model_missing',
        message: 'not needed',
      }),
      getState: () => ({ state: 'unavailable', detail: 'not needed' }),
      dispose: async () => undefined,
    };

    await createPlugin({ embedder: noopEmbedder })(sqliteHost.bb);
    const backfill = host.harness.runService('backfill');
    await backfill.done;

    expect(timelineCalls).toEqual([
      { beforeAnchorSeq: undefined, beforeAnchorId: undefined },
      { beforeAnchorSeq: 4, beforeAnchorId: 'row_4' },
    ]);

    const openingSearch = searchOutputSchema.parse(
      await host.harness.callRpc('search', { query: 'pulsar' }),
    );
    expect(openingSearch.hits).toHaveLength(1);
    expect(openingSearch.hits[0]?.title).toBe('Fallback Paged Title');
    expect(openingSearch.hits[0]?.messageSeq).toBe(1);

    const nestedSearch = searchOutputSchema.parse(
      await host.harness.callRpc('search', { query: 'quasar' }),
    );
    expect(nestedSearch.hits).toHaveLength(1);
    expect(nestedSearch.hits[0]?.messageSeq).toBe(4);

    await host.harness.dispose();
    sqliteHost.close();
  });

  it('loads default plugin export cleanly with missing GGUF model falling back to BM25', async () => {
    const host = createFakePluginHost({
      pluginId: 'thread-search',
      settings: {
        modelPath: '/nonexistent/embeddinggemma.gguf',
        idleUnloadMinutes: 5,
      },
      sdk: {
        projects: {
          list: async () => [{ id: 'proj_1', name: 'Personal', kind: 'personal' }] as never,
        },
        threads: {
          list: async () => [] as never,
        },
      },
    });

    const sqliteHost = withInMemorySqlite(host.bb);
    await pluginDefault(sqliteHost.bb);
    const status = indexStatusSchema.parse(await host.harness.callRpc('status', null));
    expect(status.embedderState).toBe('unavailable');
    await host.harness.dispose();
    sqliteHost.close();
  });
});
