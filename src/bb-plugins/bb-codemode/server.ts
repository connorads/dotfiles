import { cliCommand, defineCli, type BbPluginApi } from '@get-bb/plugin-sdk';
import { Cause, Effect, Exit, Layer, ManagedRuntime, Option } from 'effect';
import { z } from 'zod';
import { rpcContract, RUN_DIRECTIVE } from './contracts.ts';
import {
  formatResultReply,
  makeMcpBridgeLayer,
  makeResultRegistry,
  makeSynthLayer,
  makeWorkersLayer,
  makeWorkspaceHostLayer,
  RESULT_TOOL_NAME,
  type ResultRegistryInterface,
  type SynthConfig,
} from './src/adapters.ts';
import { DEFAULT_RETURN_BUDGET_BYTES } from './src/core.ts';
import {
  CodemodeEngine,
  DEFAULT_DEPTH_LIMIT,
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_WAIT_MS,
  EngineConfig,
  MAX_WAIT_MS,
  type EngineConfigValue,
} from './src/engine.ts';
import { makeLedgerLayer } from './src/ledger.ts';
import { Ledger, type JsonValue } from './src/ports.ts';
import { formatHostError } from './src/sandbox.ts';

const CODE_TOOL_NAME = 'bb_code';
const MAX_CLI_JSON_LIMIT = 50;

const bbCodeInputSchema = z.object({
  action: z
    .enum(['run', 'status', 'stop', 'list', 'validate', 'history'])
    .optional()
    .describe('Operation: run (default), status, stop, list, validate, or history.'),
  code: z
    .string()
    .optional()
    .describe(
      'run | validate: Async JS/TS script body (optional `export const meta = {...}` supported). Globals: args, inputs, agent, session, llm, llm.map, workspace, mcp, parallel, pipeline, workflow, phase, log.',
    ),
  name: z
    .string()
    .optional()
    .describe('run | validate: Kebab-case saved script name resolved from .bb/codemode/<name>.js or .bb/workflows/<name>.js.'),
  scriptPath: z
    .string()
    .optional()
    .describe('run | validate: Workspace-relative path to a script file.'),
  resumeRunId: z
    .string()
    .optional()
    .describe('run: Prior terminal run ID to resume from using cached prefix replay (refuses unknown mutations).'),
  label: z.string().max(80).optional().describe('run: Short display title for the run card.'),
  args: z.unknown().optional().describe('run: JSON value exposed as global `args` verbatim.'),
  wait: z
    .number()
    .min(0)
    .max(120)
    .optional()
    .describe('run: Foreground wait seconds before auto-backgrounding (default 60, max 120). 0 backgrounds immediately.'),
  background: z.boolean().optional().describe('run: Return immediately with { runId, directive } and finish in background.'),
  timeoutMs: z
    .number()
    .int()
    .min(1_000)
    .max(3_600_000)
    .optional()
    .describe('run: Hard timeout in ms before aborting the script and cleaning up sessions/worktrees.'),
  runId: z.string().optional().describe('status | stop | history: Run ID to inspect or stop.'),
  cursor: z.number().int().min(0).optional().describe('history: Zero-based call cursor offset.'),
  limit: z.number().int().min(1).max(100).optional().describe('history: Max call records per page (1-100).'),
});

const bbCodeResultSchema = z.object({
  value: z.unknown().describe('Structured JSON value matching the requested schema.'),
});

const COORDINATOR_INSTRUCTIONS = [
  `You have the \`${CODE_TOOL_NAME}\` tool for running durable QuickJS code-mode scripts that compose local workspace IO, MCP/Executor tools, heterogeneous parallel agents, iterative worktree sessions, nested \`workflow()\` sub-calls and fast stateless \`llm()\` synthesis.`,
  `When \`${CODE_TOOL_NAME}\` returns a \`directive\` (\`::${RUN_DIRECTIVE}{id="..."}\`) and you want to show the run card in chat (especially for backgrounded runs), emit that directive once on its own standalone line without code fences.`,
  'Supports inline `code`, saved `name` (`.bb/codemode/<name>.js` or `.bb/workflows/<name>.js`), `scriptPath`, `resumeRunId` prefix caching, `action="validate"`, `action="status"` (includes inline `resultJson` for completed runs), and paged JSONL `action="history"`.',
  'Read the `bb-codemode` skill before authoring complex multi-agent swarms or worktree loops.',
].join('\n');

const WORKER_STRUCTURED_INSTRUCTIONS = `You are a structured worker invoked by \`${CODE_TOOL_NAME}\`. When finished, call \`${RESULT_TOOL_NAME}\` once with \`{ value: ... }\` matching the requested JSON Schema.`;

export interface PluginOptions {
  /** Override layers for deterministic integration tests without hitting real BB internals. */
  readonly makeLayers?: (args: {
    readonly bb: BbPluginApi;
    readonly resultRegistry: ResultRegistryInterface;
    readonly getSynthConfig: () => Promise<SynthConfig>;
    readonly engineConfig: EngineConfigValue;
  }) => Layer.Layer<CodemodeEngine.Service | Ledger>;
}

function parseAliasesJson(raw: string | undefined): Record<string, string> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, val] of Object.entries(parsed)) {
      if (typeof val === 'string' && val.trim().length > 0) out[key] = val.trim();
    }
    return out;
  } catch {
    return {};
  }
}

function parseJsonArg(raw: string | undefined): { ok: true; value: JsonValue | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw.trim() === '') return { ok: true, value: undefined };
  try {
    return { ok: true, value: JSON.parse(raw) as JsonValue };
  } catch (cause) {
    return { ok: false, error: `Invalid --args JSON: ${cause instanceof Error ? cause.message : String(cause)}` };
  }
}

function threadDepthOf(metadata: Record<string, unknown> | null | undefined): number {
  const raw = metadata?.['depth'];
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 ? raw : 0;
}

function isStructuredWorkerMeta(metadata: Record<string, unknown> | null | undefined): boolean {
  return metadata?.['bbCodemodeWorker'] === 1 && metadata?.['structured'] === true;
}

function textResult(text: string, isError = false) {
  return {
    content: [{ type: 'text' as const, text }],
    ...(isError ? { isError: true } : {}),
  };
}

function countSelectors(sel: { code?: string; name?: string; scriptPath?: string }): number {
  return (sel.code ? 1 : 0) + (sel.name ? 1 : 0) + (sel.scriptPath ? 1 : 0);
}

interface StructuredFailure {
  readonly error: string;
  readonly reason: string;
  readonly runId?: string;
}

function formatExitFailure(cause: Cause.Cause<unknown>): StructuredFailure {
  const errOpt = Cause.findErrorOption(cause);
  if (Option.isSome(errOpt)) {
    const err = errOpt.value;
    const formatted = formatHostError(err);
    const runId =
      typeof err === 'object' && err !== null && 'runId' in err && typeof err.runId === 'string'
        ? err.runId
        : undefined;
    return {
      error: formatted.tag ?? formatted.name,
      reason: formatted.detail || formatted.message,
      ...(runId !== undefined ? { runId } : {}),
    };
  }
  const squashed = Cause.squash(cause);
  const formatted = formatHostError(squashed);
  const reason = formatted.detail || formatted.message || Cause.pretty(cause);
  return {
    error: formatted.tag ?? formatted.name,
    reason,
  };
}

function formatUnknownFailure(cause: unknown): StructuredFailure {
  const formatted = formatHostError(cause);
  const runId =
    typeof cause === 'object' && cause !== null && 'runId' in cause && typeof cause.runId === 'string'
      ? cause.runId
      : undefined;
  return {
    error: formatted.tag ?? formatted.name,
    reason: formatted.detail || formatted.message || 'Unknown error',
    ...(runId !== undefined ? { runId } : {}),
  };
}

export function createPlugin(options: PluginOptions = {}) {
  return (bb: BbPluginApi) => load(bb, options);
}

export default createPlugin();

async function load(bb: BbPluginApi, options: PluginOptions) {
  const settings = bb.settings.define({
    aliasesJson: {
      type: 'string',
      label: 'Model aliases (JSON)',
      description: 'JSON map of shorthand aliases to "provider/model#effort", e.g. {"synth":"codex/gpt-6.3-astra#low"}.',
      default: '{}',
    },
    defaultSynthModel: {
      type: 'string',
      label: 'Default synthesizer profile',
      description: 'Fallback "provider/model#effort" for llm() when Tier-1 HTTP credentials are not configured.',
      default: '',
    },
    synthBaseUrl: {
      type: 'string',
      label: 'Tier-1 synth base URL',
      description: 'Optional OpenAI-compatible base URL (e.g. https://openrouter.ai/api/v1) for fast direct HTTP llm() calls.',
      default: '',
    },
    synthApiKey: {
      type: 'string',
      label: 'Tier-1 synth API key',
      description: 'Optional API key for direct stateless HTTP llm() calls.',
      secret: true,
      default: '',
    },
    synthModel: {
      type: 'string',
      label: 'Tier-1 synth model',
      description: 'Model ID sent to the Tier-1 OpenAI-compatible endpoint.',
      default: '',
    },
    synthReasoningEffort: {
      type: 'string',
      label: 'Tier-1 synth reasoning effort',
      description: 'Optional reasoning_effort value (e.g. low) sent to Tier-1 endpoint; dropped automatically if unsupported.',
      default: 'low',
    },
    maxConcurrency: {
      type: 'number',
      label: 'Max concurrent agents per run',
      description: 'Default per-run semaphore limit for parallel agent() calls (1-64).',
      default: DEFAULT_MAX_CONCURRENCY,
    },
    returnBudgetBytes: {
      type: 'number',
      label: 'Return budget (bytes)',
      description: 'Max inline UTF-8 bytes returned to the orchestrator before spilling to thread storage (1024-131072).',
      default: DEFAULT_RETURN_BUDGET_BYTES,
    },
    depthLimit: {
      type: 'number',
      label: 'Max nesting depth',
      description: 'Maximum nested bb_code worker depth (1-4).',
      default: DEFAULT_DEPTH_LIMIT,
    },
  });

  const toEngineConfig = (
    cur: Awaited<ReturnType<typeof settings.get>>,
  ): Omit<EngineConfigValue, 'loadConfig'> => ({
    aliases: parseAliasesJson(cur.aliasesJson),
    maxConcurrency: Math.max(1, Math.floor(cur.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY)),
    returnBudgetBytes: Math.max(1024, Math.floor(cur.returnBudgetBytes ?? DEFAULT_RETURN_BUDGET_BYTES)),
    depthLimit: Math.max(1, Math.floor(cur.depthLimit ?? DEFAULT_DEPTH_LIMIT)),
    defaultWaitMs: DEFAULT_WAIT_MS,
    maxWaitMs: MAX_WAIT_MS,
    ...(cur.defaultSynthModel?.trim() ? { defaultSynthModel: cur.defaultSynthModel.trim() } : {}),
  });

  const initialSettings = await settings.get();
  let currentDepthLimit = Math.max(1, Math.floor(initialSettings.depthLimit ?? DEFAULT_DEPTH_LIMIT));
  const engineConfig: EngineConfigValue = {
    ...toEngineConfig(initialSettings),
    loadConfig: async () => {
      const fresh = await settings.get();
      const next = toEngineConfig(fresh);
      currentDepthLimit = next.depthLimit ?? DEFAULT_DEPTH_LIMIT;
      return next;
    },
  };

  const getSynthConfig = async (): Promise<SynthConfig> => {
    const cur = await settings.get();
    return {
      ...(cur.synthBaseUrl?.trim() ? { synthBaseUrl: cur.synthBaseUrl.trim() } : {}),
      ...(cur.synthApiKey?.trim() ? { synthApiKey: cur.synthApiKey.trim() } : {}),
      ...(cur.synthModel?.trim() ? { synthModel: cur.synthModel.trim() } : {}),
      ...(cur.synthReasoningEffort?.trim() ? { synthReasoningEffort: cur.synthReasoningEffort.trim() } : {}),
      ...(cur.defaultSynthModel?.trim() ? { synthProfile: cur.defaultSynthModel.trim() } : {}),
    };
  };

  const resultRegistry = makeResultRegistry();

  const runtimeLayer: Layer.Layer<CodemodeEngine.Service | Ledger> = options.makeLayers
    ? options.makeLayers({ bb, resultRegistry, getSynthConfig, engineConfig })
    : (() => {
        const ledgerLayer = makeLedgerLayer(bb);
        const workersLayer = makeWorkersLayer(bb, resultRegistry);
        const workspaceLayer = makeWorkspaceHostLayer(bb);
        const synthLayer = makeSynthLayer(bb, getSynthConfig);
        const mcpLayer = makeMcpBridgeLayer(bb);
        const configLayer = Layer.succeed(EngineConfig, engineConfig);
        const depsLayer = Layer.mergeAll(
          ledgerLayer,
          workersLayer,
          workspaceLayer,
          synthLayer,
          mcpLayer,
          configLayer,
        );
        return Layer.merge(CodemodeEngine.layer.pipe(Layer.provide(depsLayer)), ledgerLayer);
      })();

  const runtime = ManagedRuntime.make(runtimeLayer);

  const runEffect = <A, E>(eff: Effect.Effect<A, E, CodemodeEngine.Service | Ledger>): Promise<A> =>
    runtime.runPromise(eff);
  const runEffectExit = <A, E>(eff: Effect.Effect<A, E, CodemodeEngine.Service | Ledger>): Promise<Exit.Exit<A, E>> =>
    runtime.runPromiseExit(eff);

  const getRun = (runId: string) => runEffect(Effect.flatMap(Ledger, ledger => ledger.getRun(runId)));
  const listRuns = (threadId: string) => runEffect(Effect.flatMap(Ledger, ledger => ledger.listRunsForThread(threadId)));
  const listJournal = (runId: string) =>
    runEffect(
      Effect.flatMap(Ledger, ledger =>
        ledger.listJournalEntries ? ledger.listJournalEntries(runId) : Effect.succeed([]),
      ),
    );
  const stopRunById = (runId: string) => runEffect(Effect.flatMap(CodemodeEngine.Service, engine => engine.stopRun(runId)));
  const acknowledgeRun = (runId: string, readerThreadId: string) =>
    runEffect(
      Effect.flatMap(CodemodeEngine.Service, engine =>
        engine.acknowledgeRun
          ? engine.acknowledgeRun({ runId, readerThreadId })
          : Effect.void,
      ),
    );
  const fetchHistory = (args: { runId: string; cursor?: number; limit?: number }) =>
    runEffect(
      Effect.flatMap(CodemodeEngine.Service, engine =>
        engine.getHistory ? engine.getHistory(args) : Effect.succeed(null),
      ),
    );

  bb.onDispose(async () => {
    await runtime.dispose();
  });

  const handleCodeTool = async (raw: z.infer<typeof bbCodeInputSchema>, threadId: string) => {
    const action = raw.action ?? 'run';
    if (action === 'status') {
      if (!raw.runId) return textResult('status requires `runId`.', true);
      const run = await getRun(raw.runId);
      if (run && run.status !== 'running' && run.originThreadId === threadId) {
        await acknowledgeRun(raw.runId, threadId);
      }
      return run ? textResult(JSON.stringify(run)) : textResult(`Run "${raw.runId}" not found.`, true);
    }

    if (action === 'stop') {
      if (!raw.runId) return textResult('stop requires `runId`.', true);
      const stopped = await stopRunById(raw.runId);
      return textResult(JSON.stringify({ runId: raw.runId, stopped }));
    }

    if (action === 'list') {
      const runs = await listRuns(threadId);
      return textResult(JSON.stringify({ runs }));
    }

    if (action === 'history') {
      if (!raw.runId) return textResult('history requires `runId`.', true);
      const page = await fetchHistory({
        runId: raw.runId,
        ...(raw.cursor !== undefined ? { cursor: raw.cursor } : {}),
        ...(raw.limit !== undefined ? { limit: raw.limit } : {}),
      });
      if (!page) return textResult(`Run "${raw.runId}" not found.`, true);
      await acknowledgeRun(raw.runId, threadId);
      return textResult(page.lines.join('\n'));
    }

    if (action === 'validate') {
      if (countSelectors(raw) !== 1) {
        return textResult('validate requires exactly one of `code`, `name`, or `scriptPath`.', true);
      }
      const exit = await runEffectExit(
        Effect.flatMap(CodemodeEngine.Service, engine => {
          if (!engine.validateScript) {
            return Effect.succeed({ valid: false, bytes: 0, meta: null, errors: ['validateScript is unavailable'], resolvedPath: null });
          }
          return engine.validateScript({
            originThreadId: threadId,
            ...(raw.code !== undefined ? { code: raw.code } : {}),
            ...(raw.name !== undefined ? { name: raw.name } : {}),
            ...(raw.scriptPath !== undefined ? { scriptPath: raw.scriptPath } : {}),
          });
        }),
      );
      if (Exit.isFailure(exit)) {
        return textResult(JSON.stringify(formatExitFailure(exit.cause)), true);
      }
      return textResult(JSON.stringify(exit.value), !exit.value.valid);
    }

    if (countSelectors(raw) !== 1) {
      return textResult('run requires exactly one of `code`, `name`, or `scriptPath`.', true);
    }

    let depth = 0;
    try {
      const meta = await bb.sdk.threads.getPluginMetadata({ threadId });
      const data =
        typeof meta === 'object' && meta !== null && !Array.isArray(meta)
          ? (meta as Record<string, unknown>)
          : null;
      depth = threadDepthOf(data);
    } catch {
      depth = 0;
    }

    const exit = await runEffectExit(
      Effect.flatMap(CodemodeEngine.Service, engine =>
        engine.startRun({
          originThreadId: threadId,
          ...(raw.code !== undefined ? { code: raw.code } : {}),
          ...(raw.name !== undefined ? { name: raw.name } : {}),
          ...(raw.scriptPath !== undefined ? { scriptPath: raw.scriptPath } : {}),
          ...(raw.resumeRunId !== undefined ? { resumeRunId: raw.resumeRunId } : {}),
          ...(raw.label ? { label: raw.label } : {}),
          ...(raw.args !== undefined ? { args: raw.args as JsonValue } : {}),
          ...(raw.wait !== undefined ? { waitMs: Math.round(raw.wait * 1000) } : {}),
          ...(raw.background !== undefined ? { background: raw.background } : {}),
          ...(raw.timeoutMs !== undefined ? { timeoutMs: raw.timeoutMs } : {}),
          depth,
        }),
      ),
    );
    if (Exit.isFailure(exit)) {
      return textResult(JSON.stringify(formatExitFailure(exit.cause)), true);
    }
    return textResult(JSON.stringify(exit.value));
  };

  bb.agents.registerTool({
    name: CODE_TOOL_NAME,
    description:
      'Run a durable QuickJS code-mode script composing workspace IO, MCP/Executor tools, heterogeneous parallel agents, iterative worktree sessions, nested workflow() calls and fast stateless llm() synthesis. '
      + 'Accepts inline `code`, saved `name`, or `scriptPath`, plus optional `resumeRunId` prefix caching. '
      + 'Fast scripts return inline; runs exceeding `wait` seconds auto-background and return `{ mode: "background", runId, directive }`. '
      + 'Supports action="run" (default), "status", "stop", "list", "validate", or "history".',
    parameters: bbCodeInputSchema,
    presentation: {
      label: { pending: 'Running bb-codemode script', completed: 'Ran bb-codemode script' },
    },
    execute: async (raw, ctx) => {
      try {
        return await handleCodeTool(raw, ctx.threadId);
      } catch (cause) {
        return textResult(JSON.stringify(formatUnknownFailure(cause)), true);
      }
    },
  });

  bb.agents.registerTool({
    name: RESULT_TOOL_NAME,
    description:
      'Submit your final structured JSON result to the enclosing bb-codemode script. Call once with `{ value }` matching the requested JSON Schema.',
    parameters: bbCodeResultSchema,
    presentation: {
      label: { pending: 'Validating structured result', completed: 'Submitted structured result' },
    },
    execute: async (params, ctx) => {
      const submission = resultRegistry.submit({ threadId: ctx.threadId }, params);
      const reply = formatResultReply(submission);
      return textResult(reply.text, reply.isError);
    },
  });

  bb.agents.configure(ctx => {
    const meta = (ctx.pluginMetadata ?? null) as Record<string, unknown> | null;
    const depth = threadDepthOf(meta);
    const canDelegate = depth < currentDepthLimit;
    if (isStructuredWorkerMeta(meta)) {
      return canDelegate
        ? {
            tools: [RESULT_TOOL_NAME, CODE_TOOL_NAME],
            skills: ['bb-codemode'],
            instructions: `${WORKER_STRUCTURED_INSTRUCTIONS}\n\n${COORDINATOR_INSTRUCTIONS}`,
          }
        : {
            tools: [RESULT_TOOL_NAME],
            skills: [],
            instructions: WORKER_STRUCTURED_INSTRUCTIONS,
          };
    }
    if (!canDelegate) {
      return { tools: [], skills: [], instructions: '' };
    }
    return {
      tools: [CODE_TOOL_NAME],
      skills: ['bb-codemode'],
      instructions: COORDINATOR_INSTRUCTIONS,
    };
  });

  bb.rpc.register(rpcContract, {
    runView: async ({ runId }) => ({ run: await getRun(runId) }),
    threadRuns: async ({ threadId }) => ({ runs: [...(await listRuns(threadId))] }),
    stopRun: async ({ runId }) => ({ stopped: await stopRunById(runId) }),
    runJournal: async ({ runId }) => ({ entries: [...(await listJournal(runId))] }),
  });

  const scriptSelectorOptions = {
    script: { type: 'string' as const, description: 'Inline JavaScript or TypeScript source.' },
    file: { type: 'string' as const, description: 'Workspace-relative path to a script file.' },
    name: { type: 'string' as const, description: 'Saved script name (.bb/codemode/<name>.js or .bb/workflows/<name>.js).' },
    thread: { type: 'string' as const, description: 'Origin thread ID (defaults to current BB thread).' },
  };

  bb.cli.register(
    defineCli({
      name: 'codemode',
      summary: 'Inspect, validate, resume and control bb-codemode script runs',
      commands: {
        status: cliCommand({
          summary: 'Show detailed status and calls for one run',
          positionals: [{ name: 'runId', required: true, description: 'Run ID (cm_...)' }],
          run: async ({ positionals }) => {
            const run = await getRun(positionals.runId);
            if (!run) return { exitCode: 1, stderr: `Run "${positionals.runId}" not found.\n` };
            return { exitCode: 0, stdout: `${JSON.stringify(run, null, 2)}\n` };
          },
        }),
        history: cliCommand({
          summary: 'Print paged JSONL journal history for one run',
          positionals: [{ name: 'runId', required: true, description: 'Run ID (cm_...)' }],
          options: {
            cursor: { type: 'integer' as const, min: 0, max: Number.MAX_SAFE_INTEGER, default: 0, description: 'Zero-based call offset.' },
            limit: { type: 'integer' as const, min: 1, max: 100, default: 50, description: 'Max call records per page.' },
          },
          run: async ({ positionals, options: opts }) => {
            const page = await fetchHistory({
              runId: positionals.runId,
              cursor: opts.cursor,
              limit: opts.limit,
            });
            if (!page) return { exitCode: 1, stderr: `Run "${positionals.runId}" not found.\n` };
            return { exitCode: 0, stdout: `${page.lines.join('\n')}\n` };
          },
        }),
        validate: cliCommand({
          summary: 'Validate script syntax and optional export const meta without executing it',
          options: scriptSelectorOptions,
          run: async ({ options: opts }, ctx) => {
            const sel = {
              ...(opts.script ? { code: opts.script } : {}),
              ...(opts.name ? { name: opts.name } : {}),
              ...(opts.file ? { scriptPath: opts.file } : {}),
            };
            if (countSelectors(sel) !== 1) {
              return { exitCode: 1, stderr: 'Pass exactly one of --script, --file, or --name.\n' };
            }
            const threadId = opts.thread ?? ctx.threadId ?? process.env['BB_THREAD_ID'];
            const exit = await runEffectExit(
              Effect.flatMap(CodemodeEngine.Service, engine => {
                if (!engine.validateScript) {
                  return Effect.succeed({ valid: false, bytes: 0, meta: null, errors: ['validateScript is unavailable'], resolvedPath: null });
                }
                return engine.validateScript({
                  ...(threadId ? { originThreadId: threadId } : {}),
                  ...sel,
                });
              }),
            );
            if (Exit.isFailure(exit)) {
              const failure = formatExitFailure(exit.cause);
              return { exitCode: 1, stderr: `${failure.error}: ${failure.reason}\n` };
            }
            return {
              exitCode: exit.value.valid ? 0 : 1,
              stdout: `${JSON.stringify(exit.value)}\n`,
            };
          },
        }),
        resume: cliCommand({
          summary: 'Resume a prior terminal run from its cached call prefix',
          positionals: [{ name: 'runId', required: true, description: 'Prior terminal run ID (cm_...)' }],
          options: {
            ...scriptSelectorOptions,
            args: { type: 'string' as const, description: 'JSON value exposed as global `args`.' },
            wait: { type: 'integer' as const, min: 0, max: 120, default: 60, description: 'Foreground wait seconds.' },
            background: { type: 'boolean' as const, default: false, description: 'Return immediately in background.' },
          },
          run: async ({ positionals, options: opts }, ctx) => {
            const threadId = opts.thread ?? ctx.threadId ?? process.env['BB_THREAD_ID'];
            if (!threadId) return { exitCode: 1, stderr: 'Pass --thread <threadId> or run inside a BB thread.\n' };
            const sel = {
              ...(opts.script ? { code: opts.script } : {}),
              ...(opts.name ? { name: opts.name } : {}),
              ...(opts.file ? { scriptPath: opts.file } : {}),
            };
            if (countSelectors(sel) !== 1) {
              return { exitCode: 1, stderr: 'Pass exactly one of --script, --file, or --name.\n' };
            }
            const parsedArgs = parseJsonArg(opts.args);
            if (!parsedArgs.ok) return { exitCode: 1, stderr: `${parsedArgs.error}\n` };
            const exit = await runEffectExit(
              Effect.flatMap(CodemodeEngine.Service, engine =>
                engine.startRun({
                  originThreadId: threadId,
                  resumeRunId: positionals.runId,
                  ...sel,
                  ...(parsedArgs.value !== undefined ? { args: parsedArgs.value } : {}),
                  waitMs: opts.wait * 1000,
                  background: opts.background,
                }),
              ),
            );
            if (Exit.isFailure(exit)) {
              const failure = formatExitFailure(exit.cause);
              const runSuffix = failure.runId ? ` (runId=${failure.runId})` : '';
              return { exitCode: 1, stderr: `${failure.error}${runSuffix}: ${failure.reason}\n` };
            }
            return { exitCode: 0, stdout: `${JSON.stringify(exit.value, null, 2)}\n` };
          },
        }),
        stop: cliCommand({
          summary: 'Stop a running bb-codemode script and tear down its workers',
          positionals: [{ name: 'runId', required: true, description: 'Run ID (cm_...)' }],
          run: async ({ positionals }) => {
            const stopped = await stopRunById(positionals.runId);
            return {
              exitCode: stopped ? 0 : 1,
              stdout: `${JSON.stringify({ runId: positionals.runId, stopped })}\n`,
            };
          },
        }),
        list: cliCommand({
          summary: 'List recent bb-codemode runs for a thread',
          options: {
            thread: { type: 'string' as const, description: 'Origin thread ID (defaults to current BB thread)' },
          },
          run: async ({ options: opts }, ctx) => {
            const threadId = opts.thread ?? ctx.threadId ?? process.env['BB_THREAD_ID'];
            if (!threadId) {
              return { exitCode: 1, stderr: 'Pass --thread <threadId> or run inside a BB thread.\n' };
            }
            const runs = await listRuns(threadId);
            return {
              exitCode: 0,
              stdout: `${JSON.stringify({ threadId, runs: runs.slice(0, MAX_CLI_JSON_LIMIT) }, null, 2)}\n`,
            };
          },
        }),
      },
    }),
  );

  bb.background.service('reconcile', {
    start: async () => {
      try {
        const count = await runEffect(
          Effect.flatMap(CodemodeEngine.Service, engine => engine.reconcileOnBoot()),
        );
        if (count > 0) bb.log.info(`reconciled ${count} interrupted bb-codemode run(s)`);
      } catch (cause) {
        bb.log.warn(`reconcile failed: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    },
  });
}
