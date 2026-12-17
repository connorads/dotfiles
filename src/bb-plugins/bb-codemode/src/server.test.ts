import { Effect, Layer } from 'effect';
import { describe, expect, it } from 'vitest';
import { createPlugin } from '../server.ts';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { CodemodeEngine, type StartRunInput, type StartRunOutcome } from './engine.ts';
import { Ledger } from './ports.ts';
import { compileStructuredSchema } from './schema.ts';
import type { RunSummary, RunView } from '../contracts.ts';

function makeFakeBb() {
  const tools = new Map<string, { execute: (params: unknown, ctx: { threadId: string }) => Promise<{ content: Array<{ text: string }>; isError?: boolean }> }>();
  let configureFn: ((ctx: { pluginMetadata?: Record<string, unknown> }) => { tools: string[]; skills: string[]; instructions: string }) | null = null;
  let rpcHandlers: Record<string, (input: unknown) => Promise<unknown>> = {};
  let cliSpec: { run: (argv: string[], ctx: { threadId?: string }) => Promise<{ exitCode: number; stdout?: string; stderr?: string }> } | null = null;
  let reconcileStart: (() => Promise<void>) | null = null;
  const disposeHooks: Array<() => Promise<void> | void> = [];
  const metaByThread = new Map<string, Record<string, unknown>>();

  const bb = {
    pluginId: 'bb-codemode',
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    settings: {
      define: () => ({
        get: async () => ({
          aliasesJson: '{"synth":"codex/gpt-6.3-astra#low"}',
          defaultSynthModel: '',
          synthBaseUrl: '',
          synthApiKey: '',
          synthModel: '',
          synthReasoningEffort: 'low',
          maxConcurrency: 4,
          returnBudgetBytes: 8192,
          depthLimit: 2,
        }),
      }),
    },
    agents: {
      registerTool: (tool: { name: string; execute: (params: unknown, ctx: { threadId: string }) => Promise<{ content: Array<{ text: string }>; isError?: boolean }> }) => {
        tools.set(tool.name, tool);
      },
      configure: (fn: (ctx: { pluginMetadata?: Record<string, unknown> }) => { tools: string[]; skills: string[]; instructions: string }) => {
        configureFn = fn;
      },
    },
    rpc: {
      register: (_contract: unknown, handlers: Record<string, (input: unknown) => Promise<unknown>>) => {
        rpcHandlers = handlers;
      },
    },
    cli: {
      register: (spec: { run: (argv: string[], ctx: { threadId?: string }) => Promise<{ exitCode: number; stdout?: string; stderr?: string }> }) => {
        cliSpec = spec;
      },
    },
    background: {
      service: (_name: string, svc: { start: () => Promise<void> }) => {
        reconcileStart = svc.start;
      },
    },
    onDispose: (fn: () => Promise<void> | void) => {
      disposeHooks.push(fn);
    },
    sdk: {
      threads: {
        getPluginMetadata: async ({ threadId }: { threadId: string }) =>
          metaByThread.get(threadId) ?? {},
      },
    },
  } as unknown as BbPluginApi;

  return {
    bb,
    tools,
    getConfigure: () => configureFn!,
    getRpc: () => rpcHandlers,
    getCli: () => cliSpec!,
    runReconcile: () => reconcileStart?.(),
    dispose: async () => {
      for (const fn of disposeHooks) await fn();
    },
    setMeta: (threadId: string, data: Record<string, unknown>) => metaByThread.set(threadId, data),
  };
}

describe('bb-codemode server plugin wiring', () => {
  it('gates tools by worker metadata and depth, runs bb_code, validates bb_code_result, and handles rpc/cli/reconcile', async () => {
    const fake = makeFakeBb();
    const startedInputs: StartRunInput[] = [];
    const stoppedIds: string[] = [];
    const acknowledged: Array<{ runId: string; readerThreadId: string }> = [];
    let reconciledCalls = 0;

    const sampleRun: RunView = {
      id: 'cm_test1',
      originThreadId: 'thr_origin',
      projectId: 'proj_1',
      environmentId: 'env_1',
      label: 'demo',
      status: 'succeeded',
      phase: 'Done',
      backgrounded: false,
      startedAt: 1000,
      updatedAt: 1200,
      finishedAt: 1200,
      returnBytes: 12,
      spilledPath: null,
      error: null,
      logs: ['ok'],
      calls: [],
    };
    const sampleSummary: RunSummary = {
      id: sampleRun.id,
      label: sampleRun.label,
      status: sampleRun.status,
      phase: sampleRun.phase,
      backgrounded: false,
      startedAt: 1000,
      updatedAt: 1200,
      finishedAt: 1200,
      callCount: 0,
      runningCallCount: 0,
      error: null,
    };

    let capturedRegistry: import('./adapters.ts').ResultRegistryInterface | null = null;
    const plugin = createPlugin({
      makeLayers: ({ resultRegistry }) => {
        capturedRegistry = resultRegistry;
        const engineLayer = Layer.succeed(CodemodeEngine.Service, {
          startRun: (input) => {
            startedInputs.push(input);
            const outcome: StartRunOutcome = {
              mode: 'inline',
              runId: 'cm_test1',
              value: { ok: true },
              bytes: 11,
              spilledPath: null,
              directive: '::bb-codemode-run{id="cm_test1"}',
            };
            return Effect.succeed(outcome);
          },
          stopRun: (runId) => {
            stoppedIds.push(runId);
            return Effect.succeed(runId === 'cm_test1');
          },
          reconcileOnBoot: () => {
            reconciledCalls += 1;
            return Effect.succeed(1);
          },
          validateScript: (input) =>
            Effect.succeed({
              valid: Boolean(input.code?.includes('return')),
              bytes: input.code?.length ?? 0,
              meta: input.name ? { name: input.name } : null,
              errors: input.code?.includes('return') ? [] : ['missing return'],
              resolvedPath: input.name ? `.bb/workflows/${input.name}.js` : null,
            }),
          getHistory: ({ runId }) =>
            Effect.succeed(
              runId === 'cm_test1'
                ? { lines: ['{"type":"run","runId":"cm_test1"}', '{"type":"page","nextCursor":null}'], nextCursor: null, total: 0 }
                : null,
            ),
          acknowledgeRun: (args) =>
            Effect.sync(() => {
              acknowledged.push(args);
            }),
        });
        const ledgerLayer = Layer.succeed(Ledger, {
          createRun: () => Effect.void,
          updateRun: () => Effect.void,
          appendLog: () => Effect.void,
          upsertCall: () => Effect.void,
          getRun: (id) => Effect.succeed(id === 'cm_test1' ? sampleRun : null),
          listRunsForThread: (tid) => Effect.succeed(tid === 'thr_origin' ? [sampleSummary] : []),
          listRunningRuns: () => Effect.succeed([]),
          listJournalEntries: (id) => Effect.succeed(id === 'cm_test1' ? [] : []),
        });
        return Layer.merge(engineLayer, ledgerLayer);
      },
    });

    await plugin(fake.bb);

    const configure = fake.getConfigure();
    expect(configure({}).tools).toEqual(['bb_code']);
    expect(configure({ pluginMetadata: { depth: 2 } }).tools).toEqual([]);
    expect(configure({ pluginMetadata: { bbCodemodeWorker: 1, structured: true, depth: 1 } })).toMatchObject({
      tools: ['bb_code_result', 'bb_code'],
      skills: ['bb-codemode'],
    });
    expect(configure({ pluginMetadata: { bbCodemodeWorker: 1, structured: true, depth: 2 } })).toMatchObject({
      tools: ['bb_code_result'],
      skills: [],
    });

    fake.setMeta('thr_origin', { depth: 1 });
    const runRes = await fake.tools.get('bb_code')!.execute(
      { code: 'return { ok: true }', label: 'demo', wait: 30 },
      { threadId: 'thr_origin' },
    );
    expect(runRes.isError).toBeUndefined();
    expect(JSON.parse(runRes.content[0]!.text)).toMatchObject({ mode: 'inline', runId: 'cm_test1', value: { ok: true } });
    expect(startedInputs[0]).toMatchObject({ originThreadId: 'thr_origin', depth: 1, waitMs: 30_000 });

    const compiled = compileStructuredSchema({
      type: 'object',
      required: ['score'],
      properties: { score: { type: 'integer' } },
      additionalProperties: false,
    });
    capturedRegistry!.register('call_1', compiled);
    capturedRegistry!.bindThread('call_1', 'thr_worker');

    const badSubmit = await fake.tools.get('bb_code_result')!.execute({ value: { score: 'nope' } }, { threadId: 'thr_worker' });
    expect(badSubmit.isError).toBe(true);
    expect(badSubmit.content[0]!.text).toContain('/score');

    const goodSubmit = await fake.tools.get('bb_code_result')!.execute({ value: { score: 9 } }, { threadId: 'thr_worker' });
    expect(goodSubmit.isError).toBeUndefined();
    expect(capturedRegistry!.accepted('call_1')).toEqual({ value: { score: 9 } });

    const rpc = fake.getRpc();
    expect(await rpc['runView']!({ runId: 'cm_test1' })).toEqual({ run: sampleRun });
    expect(await rpc['threadRuns']!({ threadId: 'thr_origin' })).toEqual({ runs: [sampleSummary] });
    expect(await rpc['stopRun']!({ runId: 'cm_test1' })).toEqual({ stopped: true });
    expect(await rpc['runJournal']!({ runId: 'cm_test1' })).toEqual({ entries: [] });
    expect(stoppedIds).toEqual(['cm_test1']);

    const validateOk = await fake.tools.get('bb_code')!.execute(
      { action: 'validate', code: 'return 1;' },
      { threadId: 'thr_origin' },
    );
    expect(validateOk.isError).toBeUndefined();
    expect(JSON.parse(validateOk.content[0]!.text)).toMatchObject({ valid: true });

    const statusRes = await fake.tools.get('bb_code')!.execute(
      { action: 'status', runId: 'cm_test1' },
      { threadId: 'thr_origin' },
    );
    expect(statusRes.isError).toBeUndefined();
    const historyRes = await fake.tools.get('bb_code')!.execute(
      { action: 'history', runId: 'cm_test1' },
      { threadId: 'thr_origin' },
    );
    expect(historyRes.isError).toBeUndefined();
    expect(historyRes.content[0]!.text).toContain('"type":"run"');
    expect(acknowledged).toEqual([
      { runId: 'cm_test1', readerThreadId: 'thr_origin' },
      { runId: 'cm_test1', readerThreadId: 'thr_origin' },
    ]);

    const cli = fake.getCli();
    const statusCli = await cli.run(['status', 'cm_test1'], {});
    expect(statusCli.exitCode).toBe(0);
    const missingCli = await cli.run(['status', 'cm_missing'], {});
    expect(missingCli.exitCode).toBe(1);
    const listCli = await cli.run(['list'], { threadId: 'thr_origin' });
    expect(listCli.exitCode).toBe(0);
    expect(listCli.stdout).toContain('cm_test1');
    const historyCli = await cli.run(['history', 'cm_test1', '--cursor', '0', '--limit', '10'], {});
    expect(historyCli.exitCode).toBe(0);
    expect(historyCli.stdout).toContain('"type":"page"');
    const validateCli = await cli.run(['validate', '--script', 'return 42;'], { threadId: 'thr_origin' });
    expect(validateCli.exitCode).toBe(0);
    const resumeCli = await cli.run(['resume', 'cm_test1', '--script', 'return 42;'], { threadId: 'thr_origin' });
    expect(resumeCli.exitCode).toBe(0);
    expect(startedInputs[1]).toMatchObject({ resumeRunId: 'cm_test1', originThreadId: 'thr_origin' });

    await fake.runReconcile();
    expect(reconciledCalls).toBe(1);

    await fake.dispose();
  });

  it('surfaces structured error reason and runId on failed bb_code and CLI resume calls', async () => {
    const fake = makeFakeBb();
    const { ScriptExecutionError } = await import('./errors.ts');
    await createPlugin({
      makeLayers: () =>
        Layer.merge(
          Layer.succeed(CodemodeEngine.Service, {
            startRun: () =>
              Effect.fail(
                new ScriptExecutionError({
                  runId: 'cm_fail_99',
                  reason: 'Codemode.UnknownMutationOutcome: mutation #1 unknown',
                }),
              ),
            stopRun: () => Effect.succeed(false),
            reconcileOnBoot: () => Effect.succeed(0),
            validateScript: () => Effect.succeed({ valid: true, bytes: 0, meta: null, errors: [], resolvedPath: null }),
            getHistory: () => Effect.succeed(null),
          }),
          Layer.succeed(Ledger, {
            createRun: () => Effect.void,
            updateRun: () => Effect.void,
            appendLog: () => Effect.void,
            upsertCall: () => Effect.void,
            getRun: () => Effect.succeed(null),
            listRunsForThread: () => Effect.succeed([]),
            listRunningRuns: () => Effect.succeed([]),
          }),
        ),
    })(fake.bb);

    const toolRes = await fake.tools.get('bb_code')!.execute(
      { code: 'throw new Error("boom")' },
      { threadId: 'thr_origin' },
    );
    expect(toolRes.isError).toBe(true);
    expect(JSON.parse(toolRes.content[0]!.text)).toEqual({
      error: 'Codemode.ScriptExecutionError',
      reason: 'Codemode.UnknownMutationOutcome: mutation #1 unknown',
      runId: 'cm_fail_99',
    });

    const cliRes = await fake.getCli().run(['resume', 'cm_fail_99', '--script', 'return 1;'], { threadId: 'thr_origin' });
    expect(cliRes.exitCode).toBe(1);
    expect(cliRes.stderr).toContain('Codemode.UnknownMutationOutcome');
    expect(cliRes.stderr).toContain('cm_fail_99');

    await fake.dispose();
  });
});
