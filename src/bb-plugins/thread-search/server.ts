import { cliCommand, defineCli, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import {
  lifecycleFilterSchema,
  rpcContract,
  type IndexStatus,
  type SearchOutput,
} from './contracts.ts';
import { createBbThreadSource } from './src/adapters/bb-thread-source.ts';
import {
  createLlamaEmbedder,
  DEFAULT_IDLE_MS,
  DEFAULT_MODEL_PATH,
} from './src/adapters/llama-embedder.ts';
import { createSqliteIndexStore, INDEX_MIGRATIONS } from './src/adapters/sqlite-store.ts';
import type { ClockPort, EmbedderPort } from './src/ports.ts';
import { SearchService } from './src/service.ts';

export interface ThreadSearchPluginOptions {
  readonly embedder?: EmbedderPort;
  readonly clock?: ClockPort;
}

const threadSearchToolSchema = z.object({
  query: z
    .string()
    .max(500)
    .describe('Natural language or keyword search query. Empty string returns recent threads.'),
  lifecycle: lifecycleFilterSchema
    .optional()
    .describe('Filter by thread lifecycle: all (default), active, or archived.'),
  projectId: z
    .string()
    .nullable()
    .optional()
    .describe('Optional project ID to restrict search results.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe('Maximum number of threads to return (1-50, default 10).'),
});

function formatErrorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function formatStatusText(status: IndexStatus): string {
  const lines = [
    `Indexed threads: ${status.indexedThreads}/${status.totalVisibleThreads}`,
    `Embedded threads: ${status.embeddedThreads} (${status.totalChunks} chunks)`,
    `Backfilling: ${status.backfilling ? 'yes' : 'no'}`,
    `Embedder: ${status.embedderState}${status.embedderDetail ? ` (${status.embedderDetail})` : ''}`,
  ];
  return `${lines.join('\n')}\n`;
}

function formatSearchHitsText(result: SearchOutput): string {
  if (result.hits.length === 0) {
    return `No matching threads found (mode: ${result.mode}, ${result.durationMs}ms).\n`;
  }
  const lines: string[] = [
    `Found ${result.hits.length} thread(s) in ${result.durationMs}ms (mode: ${result.mode}):`,
  ];
  for (const hit of result.hits) {
    const stateTag = hit.archived ? ' [archived]' : '';
    const seqSuffix = hit.messageSeq !== null ? ` #${hit.messageSeq}` : '';
    lines.push(
      `- ${hit.threadId} | ${hit.title} (${hit.projectName})${stateTag} [${hit.matchKind}${seqSuffix}]`,
    );
    if (hit.snippet.length > 0) {
      lines.push(`  ${hit.snippet}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function registerCli(args: {
  bb: BbPluginApi;
  service: SearchService;
  triggerReindex: (force: boolean) => boolean;
}): void {
  args.bb.cli.register(
    defineCli({
      name: 'thread-search',
      summary: 'Hybrid semantic and BM25 search across active and archived BB threads',
      description: 'Hybrid semantic and BM25 search across active and archived BB threads.',
      root: cliCommand({
        summary: 'Search BB threads or inspect index status',
        positionals: [
          {
            name: 'query',
            description: 'Search query words. Omit to list recent threads or pair with --status / --reindex.',
            variadic: true,
          },
        ],
        options: {
          lifecycle: {
            type: 'enum' as const,
            values: ['all', 'active', 'archived'] as const,
            default: 'all',
            description: 'Filter by thread lifecycle: all, active, or archived.',
          },
          project: {
            type: 'string' as const,
            description: 'Filter results to one project ID.',
          },
          limit: {
            type: 'integer' as const,
            min: 1,
            max: 50,
            default: 20,
            description: 'Maximum results to return (1-50).',
          },
          json: {
            type: 'boolean' as const,
            description: 'Emit structured JSON output.',
          },
          status: {
            type: 'boolean' as const,
            description: 'Print current index and embedder status.',
          },
          reindex: {
            type: 'boolean' as const,
            description: 'Start a background reindex pass.',
          },
          force: {
            type: 'boolean' as const,
            description: 'Force re-embedding unchanged threads with --reindex.',
          },
        },
        run: async ({ positionals, options: opts }) => {
          if (opts.status) {
            const status = args.service.getStatus();
            return {
              exitCode: 0,
              stdout: opts.json ? `${JSON.stringify(status, null, 2)}\n` : formatStatusText(status),
            };
          }

          if (opts.reindex) {
            const started = args.triggerReindex(opts.force);
            return {
              exitCode: 0,
              stdout: opts.json
                ? `${JSON.stringify({ started })}\n`
                : started
                  ? 'Reindex started in background.\n'
                  : 'Reindex already running.\n',
            };
          }

          const queryText = positionals.query.join(' ').trim();
          const result = await args.service.search({
            query: queryText,
            lifecycle: opts.lifecycle,
            projectId: opts.project ?? null,
            limit: opts.limit,
          });

          return {
            exitCode: 0,
            stdout: opts.json
              ? `${JSON.stringify(result, null, 2)}\n`
              : formatSearchHitsText(result),
          };
        },
      }),
      commands: {},
    }),
  );
}

export function createPlugin(options: ThreadSearchPluginOptions = {}) {
  return async function plugin(bb: BbPluginApi): Promise<void> {
    const settings = bb.settings.define({
      modelPath: {
        type: 'string',
        label: 'EmbeddingGemma GGUF path',
        default: DEFAULT_MODEL_PATH,
      },
      idleUnloadMinutes: {
        type: 'number',
        label: 'Unload model after idle minutes',
        default: 5,
      },
    });

    const initialSettings = await settings.get();
    const idleMs =
      Number.isFinite(initialSettings.idleUnloadMinutes) && initialSettings.idleUnloadMinutes > 0
        ? initialSettings.idleUnloadMinutes * 60_000
        : DEFAULT_IDLE_MS;

    const db = bb.storage.database();
    bb.storage.migrate(db, INDEX_MIGRATIONS);

    const store = createSqliteIndexStore(db);
    const source = createBbThreadSource(() => bb.sdk);
    const embedder =
      options.embedder ??
      createLlamaEmbedder({
        modelPath: initialSettings.modelPath,
        idleMs,
        log: bb.log,
      });
    const clock: ClockPort = options.clock ?? { now: () => Date.now() };

    const service = new SearchService({
      source,
      store,
      embedder,
      clock,
      log: bb.log,
    });

    let manualBackfillController: AbortController | null = null;
    let disposed = false;

    const triggerReindex = (force: boolean): boolean => {
      if (disposed || service.isBackfilling()) {
        return false;
      }
      const controller = new AbortController();
      manualBackfillController = controller;
      void service
        .runBackfill(controller.signal, { force })
        .then((summary) => {
          bb.log.info(
            `Manual reindex finished: processed=${summary.processed}, skipped=${summary.skipped}, total=${summary.totalVisible}`,
          );
        })
        .catch((cause) => {
          bb.log.warn(`Manual reindex failed: ${formatErrorMessage(cause)}`);
        })
        .finally(() => {
          if (manualBackfillController === controller) {
            manualBackfillController = null;
          }
        });
      return true;
    };

    bb.rpc.register(rpcContract, {
      search: (input) => service.search(input),
      status: () => service.getStatus(),
      projects: () => ({ projects: service.listProjects() }),
      reindex: (input) => ({ started: triggerReindex(input.force) }),
    });

    bb.events.on('thread.idle', async ({ thread }) => {
      if (thread.visibility !== 'visible' || thread.deletedAt !== null) {
        return;
      }
      try {
        await service.syncThread(thread.id);
      } catch (cause) {
        bb.log.warn(`Failed to index thread ${thread.id}: ${formatErrorMessage(cause)}`);
      }
    });

    bb.events.on('thread.archived', ({ thread }) => {
      service.markArchived(thread.id, thread.archivedAt ?? clock.now(), thread.updatedAt);
    });

    bb.events.on('thread.unarchived', ({ thread }) => {
      service.markArchived(thread.id, null, thread.updatedAt);
    });

    bb.events.on('thread.deleted', ({ thread }) => {
      service.deleteThread(thread.id);
    });

    bb.background.service('backfill', {
      start: async (signal) => {
        try {
          const summary = await service.runBackfill(signal, { force: false });
          if (!summary.aborted) {
            bb.log.info(
              `Backfill complete: processed=${summary.processed}, skipped=${summary.skipped}, total=${summary.totalVisible}`,
            );
          }
        } catch (cause) {
          if (!signal.aborted) {
            bb.log.warn(`Backfill failed: ${formatErrorMessage(cause)}`);
          }
        }
      },
    });

    registerCli({ bb, service, triggerReindex });

    bb.agents.registerTool({
      name: 'thread_search',
      description:
        'Search past active and archived BB threads using hybrid semantic and BM25 retrieval',
      parameters: threadSearchToolSchema,
      execute: async (params) => {
        const result = await service.search({
          query: params.query,
          lifecycle: params.lifecycle ?? 'all',
          projectId: params.projectId ?? null,
          limit: params.limit ?? 10,
        });
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
        };
      },
    });

    bb.onDispose(async () => {
      disposed = true;
      manualBackfillController?.abort();
      manualBackfillController = null;
      await embedder.dispose();
    });
  };
}

export default createPlugin();
