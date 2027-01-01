import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  experimental_scanPublicSdkOnly,
  makePluginAgentConfigurationContext,
  type FakePluginHarness,
  type FakePluginHost,
} from '@get-bb/plugin-sdk/testing';
import { Effect, Layer } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunExtras } from './extras.ts';
import type { RunView } from '../contracts.ts';
import { createPlugin } from '../server.ts';
import type { ResultRegistryInterface } from './adapters.ts';
import { CodemodeEngine, type StartRunInput, type StartRunOutcome } from './engine.ts';
import { ScriptExecutionError } from './errors.ts';
import { createSqliteLedger, type SqliteLedger } from './ledger.ts';
import { Ledger } from './ports.ts';
import { compileStructuredSchema } from './schema.ts';
import {
  createTypedHost,
  HttpError,
  makeThread,
  operationResponse,
  type Sdk,
  type TypedSdkStubs,
} from './test-support/typed-stub.ts';

type ToolResult = Awaited<ReturnType<FakePluginHarness['callAgentTool']>>;
type Metadata = Awaited<ReturnType<Sdk['threads']['getPluginMetadata']>>;

const ORIGIN = 'thr_origin';
const DONE_RUN = 'cm_done';
const LIVE_RUN = 'cm_live';

// ---------------------------------------------------------------------------
// Rig: fake host, stub engine, real SQLite ledger
// ---------------------------------------------------------------------------

interface EngineSpy {
  readonly started: StartRunInput[];
  readonly stopped: string[];
  readonly acknowledged: Array<{ readonly runId: string; readonly readerThreadId: string }>;
  reconciled: number;
}

const inlineOutcome: StartRunOutcome = {
  mode: 'inline',
  runId: 'cm_new',
  value: { ok: true },
  bytes: 11,
  spilledPath: null,
  directive: '::bb-codemode-run{id="cm_new"}',
};

const stubEngine = (spy: EngineSpy, overrides: Partial<CodemodeEngine.Interface>): CodemodeEngine.Interface => ({
  startRun: (input) =>
    Effect.sync(() => {
      spy.started.push(input);
      return inlineOutcome;
    }),
  stopRun: (runId) =>
    Effect.sync(() => {
      spy.stopped.push(runId);
      return true;
    }),
  reconcileOnBoot: () =>
    Effect.sync(() => {
      spy.reconciled += 1;
      return 0;
    }),
  validateScript: (input) =>
    Effect.succeed({
      valid: input.code?.includes('return') === true,
      bytes: input.code?.length ?? 0,
      meta: null,
      errors: input.code?.includes('return') === true ? [] : ['missing return'],
      resolvedPath: null,
    }),
  getHistory: ({ runId, seq }) =>
    Effect.succeed(
      runId.startsWith('cm_')
        ? {
            lines: [
              `{"type":"run","runId":"${runId}"}`,
              seq !== undefined
                ? `{"type":"page","seq":${seq},"nextCursor":null}`
                : '{"type":"page","nextCursor":null}',
            ],
            nextCursor: null,
            total: 0,
          }
        : null,
    ),
  acknowledgeRun: (args) =>
    Effect.sync(() => {
      spy.acknowledged.push(args);
    }),
  ...overrides,
});

const runView = (overrides: Partial<RunView> = {}): RunView => ({
  id: DONE_RUN,
  originThreadId: ORIGIN,
  projectId: 'proj_1',
  environmentId: 'env_1',
  label: 'demo',
  status: 'running',
  phase: null,
  backgrounded: false,
  startedAt: 1_000,
  updatedAt: 1_000,
  finishedAt: null,
  returnBytes: null,
  spilledPath: null,
  error: null,
  logs: ['ok'],
  calls: [],
  ...overrides,
});

const seededLedger = (): SqliteLedger => {
  const db = new DatabaseSync(':memory:');
  const ledger = createSqliteLedger(db, () => {}, { logThrottleMs: 0 });
  Effect.runSync(ledger.createRun(runView()));
  Effect.runSync(
    ledger.finishRun(DONE_RUN, { status: 'succeeded', finishedAt: 1_200, updatedAt: 1_200, error: null, returnBytes: 11 }, '{"ok":true}'),
  );
  Effect.runSync(ledger.createRun(runView({ id: LIVE_RUN, startedAt: 2_000, updatedAt: 2_000 })));
  return ledger;
};

/** Thread graph: metadata per thread and parent links for ancestry checks. */
interface ThreadGraph {
  readonly metadata: Map<string, Metadata>;
  readonly parents: Map<string, string>;
}

const graphStubs = (graph: ThreadGraph): TypedSdkStubs => ({
  threads: {
    getPluginMetadata: async ({ threadId }) => graph.metadata.get(threadId) ?? {},
    get: async ({ threadId }) => makeThread({ id: threadId, parentThreadId: graph.parents.get(threadId) ?? null }),
  },
  environments: {
    delete: async () => operationResponse(),
    get: async () => {
      throw new HttpError(404, 'environment not found');
    },
  },
});

interface Rig {
  readonly host: FakePluginHost;
  readonly harness: FakePluginHarness;
  readonly ledger: SqliteLedger;
  readonly spy: EngineSpy;
  readonly graph: ThreadGraph;
  readonly registry: () => ResultRegistryInterface;
}

const rigs: Rig[] = [];

afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.harness.dispose();
});

const loadRig = async (
  options: { readonly engine?: Partial<CodemodeEngine.Interface>; readonly sdk?: TypedSdkStubs; seed?: (extras: RunExtras) => void } = {},
): Promise<Rig> => {
  const graph: ThreadGraph = { metadata: new Map(), parents: new Map() };
  const host = createTypedHost({ sdk: { ...graphStubs(graph), ...options.sdk }, settings: { depthLimit: 2 } });
  const ledger = seededLedger();
  const spy: EngineSpy = { started: [], stopped: [], acknowledged: [], reconciled: 0 };
  let registry: ResultRegistryInterface | null = null;
  await createPlugin({
    makeLayers: (args) => {
      registry = args.resultRegistry;
      if (args.engineConfig.extras) options.seed?.(args.engineConfig.extras);
      return Layer.merge(
        Layer.succeed(CodemodeEngine.Service, stubEngine(spy, options.engine ?? {})),
        Layer.succeed(Ledger, ledger),
      );
    },
  })(host.bb);
  const rig: Rig = {
    host,
    harness: host.harness,
    ledger,
    spy,
    graph,
    registry: () => {
      if (registry === null) throw new Error('makeLayers was not called');
      return registry;
    },
  };
  rigs.push(rig);
  return rig;
};

const textOf = (result: ToolResult): string => {
  if (typeof result === 'string') return result;
  const first = result.content[0];
  return first?.type === 'text' ? first.text : '';
};

const isErrorResult = (result: ToolResult): boolean => typeof result !== 'string' && result.isError === true;

const callCode = (rig: Rig, input: Record<string, unknown>, threadId: string) =>
  rig.harness.callAgentTool('bb_code', input, { threadId });

const configureFor = async (rig: Rig, pluginMetadata: Metadata) => {
  const resolved = await rig.harness.resolveAgentConfiguration(makePluginAgentConfigurationContext({ pluginMetadata }));
  return { tools: resolved.tools.map((tool) => tool.name).sort(), skills: resolved.skills, instructions: resolved.instructions };
};

const workerMeta = (depth: number, structured = false): Metadata => ({ bbCodemodeWorker: 1, runId: 'cm_parent', depth, structured });

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('bb-codemode server: agent configuration', () => {
  it('gates tools by thread metadata and depth, withholding everything from synth and invalid threads', async () => {
    const rig = await loadRig();
    expect(await configureFor(rig, {})).toMatchObject({ tools: ['bb_code'], skills: ['bb-codemode'] });
    expect(await configureFor(rig, { bbCodemodeSynth: 1, runId: 'cm_x', depth: 1 })).toMatchObject({ tools: [], skills: [] });
    expect(await configureFor(rig, { depth: 2 })).toMatchObject({ tools: [], skills: [] });
    expect(await configureFor(rig, workerMeta(1, true))).toMatchObject({
      tools: ['bb_code', 'bb_code_result'],
      skills: ['bb-codemode'],
    });
    expect(await configureFor(rig, workerMeta(2, true))).toMatchObject({ tools: ['bb_code_result'], skills: [] });
    expect(rig.harness.logEntries).toContainEqual(
      expect.objectContaining({ level: 'warn', message: expect.stringContaining('invalid metadata') }),
    );
  });

  it('applies a live depthLimit settings change to configure() without a reload', async () => {
    const rig = await loadRig();
    expect((await configureFor(rig, workerMeta(2))).tools).toEqual([]);
    await rig.harness.setSettings({ depthLimit: 3 });
    expect(await configureFor(rig, workerMeta(2))).toMatchObject({ tools: ['bb_code'], skills: ['bb-codemode'] });
  });
});

describe('bb-codemode server: bb_code run', () => {
  it('runs from an origin at depth 0 and from a worker at its own depth', async () => {
    const rig = await loadRig();
    rig.graph.metadata.set('thr_worker', workerMeta(1));
    const fromOrigin = await callCode(rig, { code: 'return { ok: true }', label: 'demo', wait: 30 }, ORIGIN);
    expect(isErrorResult(fromOrigin)).toBe(false);
    expect(JSON.parse(textOf(fromOrigin))).toMatchObject({ mode: 'inline', runId: 'cm_new', value: { ok: true } });
    await callCode(rig, { code: 'return 1' }, 'thr_worker');
    expect(rig.spy.started).toEqual([
      expect.objectContaining({ originThreadId: ORIGIN, depth: 0, waitMs: 30_000, label: 'demo' }),
      expect.objectContaining({ originThreadId: 'thr_worker', depth: 1 }),
    ]);
  });

  it('accepts script timeoutMs up to 4 hours and rejects values above 4 hours', async () => {
    const rig = await loadRig();
    const ok = await callCode(rig, { code: 'return 1', timeoutMs: 14_400_000 }, ORIGIN);
    expect(isErrorResult(ok)).toBe(false);
    expect(rig.spy.started[0]).toMatchObject({ timeoutMs: 14_400_000 });
    const invalid = await callCode(rig, { code: 'return 1', timeoutMs: 14_400_001 }, ORIGIN);
    expect(isErrorResult(invalid)).toBe(true);
    expect(textOf(invalid)).toContain('timeoutMs');
    expect(rig.spy.started).toHaveLength(1);
  });

  it('fails closed on corrupt, synth or unreadable metadata and never starts a run', async () => {
    const rig = await loadRig({
      sdk: {
        threads: {
          getPluginMetadata: async ({ threadId }): Promise<Metadata> => {
            if (threadId === 'thr_unreadable') throw new HttpError(500, 'metadata store down');
            if (threadId === 'thr_synth') return { bbCodemodeSynth: 1, runId: 'cm_x', depth: 1 };
            return { depth: 0 };
          },
        },
      },
    });
    for (const threadId of ['thr_corrupt', 'thr_synth', 'thr_unreadable']) {
      const result = await callCode(rig, { code: 'return 1' }, threadId);
      expect(isErrorResult(result)).toBe(true);
      expect(JSON.parse(textOf(result))).toMatchObject({ error: 'Codemode.RunRefused' });
    }
    expect(rig.spy.started).toEqual([]);
  });

  it('validates bb_code_result submissions against the registered schema in-turn', async () => {
    const rig = await loadRig();
    const registry = rig.registry();
    registry.register(
      'call_1',
      compileStructuredSchema({ type: 'object', required: ['score'], properties: { score: { type: 'integer' } }, additionalProperties: false }),
    );
    registry.bindThread('call_1', 'thr_worker');
    const bad = await rig.harness.callAgentTool('bb_code_result', { value: { score: 'nope' } }, { threadId: 'thr_worker' });
    expect(isErrorResult(bad)).toBe(true);
    expect(textOf(bad)).toContain('/score');
    const good = await rig.harness.callAgentTool('bb_code_result', { value: { score: 9 } }, { threadId: 'thr_worker' });
    expect(isErrorResult(good)).toBe(false);
    expect(registry.accepted('call_1')).toEqual({ value: { score: 9 } });
  });

  it('surfaces structured error reason and runId on failed bb_code calls', async () => {
    const rig = await loadRig({
      engine: {
        startRun: () =>
          Effect.fail(new ScriptExecutionError({ runId: 'cm_fail_99', reason: 'Script threw boom' })),
      },
    });
    const toolRes = await callCode(rig, { code: 'throw new Error("boom")' }, ORIGIN);
    expect(isErrorResult(toolRes)).toBe(true);
    expect(JSON.parse(textOf(toolRes))).toEqual({
      error: 'Codemode.ScriptExecutionError',
      reason: 'Script threw boom',
      runId: 'cm_fail_99',
    });
  });
});

describe('bb-codemode server: run access', () => {
  const withFamily = async () => {
    const rig = await loadRig();
    rig.graph.parents.set(ORIGIN, 'thr_parent');
    rig.graph.parents.set('thr_child', ORIGIN);
    rig.graph.parents.set('thr_grandchild', 'thr_child');
    return rig;
  };

  it('lets only the origin thread stop a run', async () => {
    const rig = await withFamily();
    for (const caller of ['thr_parent', 'thr_child']) {
      const foreign = await callCode(rig, { action: 'stop', runId: LIVE_RUN }, caller);
      expect(isErrorResult(foreign)).toBe(true);
      expect(textOf(foreign)).toContain('Only its origin thread can stop it');
    }
    expect(rig.spy.stopped).toEqual([]);
    const own = await callCode(rig, { action: 'stop', runId: LIVE_RUN }, ORIGIN);
    expect(JSON.parse(textOf(own))).toEqual({ runId: LIVE_RUN, stopped: true });
    expect(rig.spy.stopped).toEqual([LIVE_RUN]);
  });

  it('lets the origin, its ancestors, and its descendants read status and history, and denies unrelated threads', async () => {
    const rig = await withFamily();
    for (const threadId of ['thr_parent', ORIGIN, 'thr_child', 'thr_grandchild']) {
      const status = await callCode(rig, { action: 'status', runId: DONE_RUN }, threadId);
      expect(isErrorResult(status)).toBe(false);
      expect(JSON.parse(textOf(status))).toMatchObject({ id: DONE_RUN, status: 'succeeded', resultJson: '{"ok":true}' });
      const history = await callCode(rig, { action: 'history', runId: DONE_RUN }, threadId);
      expect(textOf(history)).toContain('"type":"run"');
    }
    for (const action of ['status', 'history']) {
      const denied = await callCode(rig, { action, runId: DONE_RUN }, 'thr_stranger');
      expect(isErrorResult(denied)).toBe(true);
      expect(textOf(denied)).toContain('belongs to another thread');
    }
  });

  it('acknowledges only terminal runs read by their origin, never running runs or family reads', async () => {
    const rig = await withFamily();
    await callCode(rig, { action: 'history', runId: LIVE_RUN }, ORIGIN);
    await callCode(rig, { action: 'status', runId: LIVE_RUN }, ORIGIN);
    expect(rig.spy.acknowledged).toEqual([]);
    await callCode(rig, { action: 'history', runId: DONE_RUN }, 'thr_parent');
    await callCode(rig, { action: 'status', runId: DONE_RUN }, 'thr_parent');
    await callCode(rig, { action: 'history', runId: DONE_RUN }, 'thr_child');
    await callCode(rig, { action: 'status', runId: DONE_RUN }, 'thr_child');
    expect(rig.spy.acknowledged).toEqual([]);
    await callCode(rig, { action: 'history', runId: DONE_RUN }, ORIGIN);
    expect(rig.spy.acknowledged).toEqual([{ runId: DONE_RUN, readerThreadId: ORIGIN }]);
  });
});

describe('bb-codemode server: rpc, cli and lifecycle', () => {
  it('serves rpc reads and stop from the ledger and engine', async () => {
    const rig = await loadRig();
    expect(await rig.harness.callRpc('runView', { runId: DONE_RUN })).toMatchObject({ run: { id: DONE_RUN, status: 'succeeded' } });
    expect(await rig.harness.callRpc('runView', { runId: 'cm_missing' })).toEqual({ run: null });
    expect(await rig.harness.callRpc('threadRuns', { threadId: ORIGIN })).toMatchObject({
      runs: [{ id: LIVE_RUN }, { id: DONE_RUN }],
    });
    expect(await rig.harness.callRpc('runJournal', { runId: DONE_RUN })).toEqual({ entries: [] });
    expect(await rig.harness.callRpc('stopRun', { runId: LIVE_RUN })).toEqual({ stopped: true });
    expect(rig.spy.stopped).toEqual([LIVE_RUN]);
  });

  it('runs CLI status, list, history, and validate', async () => {
    const rig = await loadRig();
    expect((await rig.harness.runCli(['status', DONE_RUN], {})).exitCode).toBe(0);
    expect((await rig.harness.runCli(['status', 'cm_missing'], {})).exitCode).toBe(1);
    const list = await rig.harness.runCli(['list'], { threadId: ORIGIN });
    expect(list.stdout).toContain(DONE_RUN);
    const history = await rig.harness.runCli(['history', DONE_RUN, '--cursor', '0', '--limit', '10'], {});
    expect(history.stdout).toContain('"type":"page"');
    const singleHistory = await rig.harness.runCli(['history', DONE_RUN, '--seq', '2'], {});
    expect(singleHistory.stdout).toContain('"seq":2');
    const toolSeqHistory = await callCode(rig, { action: 'history', runId: DONE_RUN, seq: 2 }, ORIGIN);
    expect(isErrorResult(toolSeqHistory)).toBe(false);
    expect(textOf(toolSeqHistory)).toContain('"seq":2');
    expect((await rig.harness.runCli(['validate', '--script', 'return 42;'], { threadId: ORIGIN })).exitCode).toBe(0);
  });

  it('reconcile reaps worktrees of terminal and missing runs but keeps those of running runs', async () => {
    const rig = await loadRig();
    const record = (environmentId: string, runId: string, createdAt: number) =>
      Effect.runSync(rig.ledger.recordWorktree({ environmentId, runId, branch: `cm/${environmentId}`, createdAt }));
    record('env_terminal', DONE_RUN, 1);
    record('env_running', LIVE_RUN, 2);
    record('env_orphan', 'cm_ghost', 3);
    await rig.harness.runService('reconcile').done;
    expect(rig.spy.reconciled).toBe(1);
    expect(Effect.runSync(rig.ledger.listAllWorktrees()).map((w) => w.environmentId)).toEqual(['env_running']);
    expect(rig.harness.sdk.callsTo('environments.delete')).toEqual([
      [expect.objectContaining({ environmentId: 'env_terminal' })],
      [expect.objectContaining({ environmentId: 'env_orphan' })],
    ]);
    expect(rig.harness.logEntries).toContainEqual(
      expect.objectContaining({ level: 'info', message: expect.stringContaining('deleted 2 orphaned') }),
    );
  });
});

describe('bb-codemode package', () => {
  it('imports only the public SDK surface and declared public dependencies', () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const scan = experimental_scanPublicSdkOnly(root, {
      allow: [
        /^effect(?:\/testing)?$/u,
        /^@effect\/vitest$/u,
        /^ajv$/u,
        /^quickjs-emscripten-core$/u,
        /^@jitl\/quickjs-singlefile-cjs-release-sync$/u,
        /^fast-check$/u,
        /^react$/u,
        /^vitest\/config$/u,
      ],
    });
    const isTestSupportImport = (violation: { readonly file: string; readonly specifier: string }) =>
      violation.file.startsWith('src/test-support/') && violation.specifier === '@get-bb/plugin-sdk/testing';
    // Only the app bundle can import sibling plugins. BB's server bundler rejects them.
    const isFrontendExecutorImport = (violation: { readonly file: string; readonly specifier: string }) =>
      ['app.tsx', 'src/run-card.tsx'].includes(violation.file) && /^(?:\.\.\/)+executor\//u.test(violation.specifier);
    expect(scan.files).toContain('server.ts');
    expect(
      scan.violations.filter((violation) => !isTestSupportImport(violation) && !isFrontendExecutorImport(violation)),
    ).toEqual([]);
    expect(scan.privateDependencies).toEqual([]);
  });
});

it('repairs bb_code options before parsing and propagates warm opt-in', async () => {
  const rig = await loadRig();
  const result = await callCode(rig,{code:'return 2',wait:'5',background:'false',scratch:'warm'},ORIGIN);
  expect(textOf(result)).toMatch(/^<tool-repair>/);
  expect(rig.spy.started[0]).toMatchObject({waitMs:5000,background:false,scratch:'warm'});
});

it('only sends transient card evidence to directives in the run thread', async () => {
  const rig = await loadRig({ engine: { startRun: () => Effect.succeed({ ...inlineOutcome, runId: DONE_RUN }) } });
  await callCode(rig, { code: 'return 1', wait: '2' }, ORIGIN);
  const load = (threadId: string) => rig.harness.callRpc('runView', { runId: DONE_RUN, threadId });
  expect(await load(ORIGIN)).toHaveProperty('run.extras.repair.after.wait', 2);
  expect(await load('other')).not.toHaveProperty('run.extras');
});

it('formats invalid options before starting a run', async () => {
  const rig = await loadRig();
  const result = await callCode(rig, { code: 'return 1', wait: '121' }, ORIGIN);
  expect(isErrorResult(result)).toBe(true);
  expect(JSON.parse(textOf(result))).toMatchObject({ error: 'ZodError', reason: expect.stringContaining('wait') });
  expect(rig.spy.started).toHaveLength(0);
});

it('scopes lazy evidence to the run thread and keeps app data and patch text out of refreshes', async () => {
  const patch = 'diff --git a/example b/example\n@@ -1 +1 @@\n-x\n+y\n';
  const app = {
    id: '00000000-0000-4000-8000-000000000001', name: 'example', uri: 'ui://example',
    input: { count: 2 }, tools: ['action'], result: { content: [] },
  };
  const { harness } = await loadRig({ seed(extras) {
    extras.diff(DONE_RUN, 'workspace', patch);
    extras.capture(DONE_RUN, { apps: [app] });
  } });
  const key = { runId: DONE_RUN, threadId: ORIGIN };
  const file = { ...key, branch: 'workspace', path: 'example' };
  const response = await harness.callRpc('runView', key);
  expect(response).toHaveProperty('run.extras.apps', [{ id: app.id }]);
  expect(response).not.toHaveProperty('run.extras.files.0.patch');
  expect(await harness.callRpc('runPatch', file)).toBe(patch);
  expect(await harness.callRpc('runApps', key)).toEqual([app]);
  expect(await harness.callRpc('runPatch', { ...file, threadId: 'other' })).toBeNull();
  expect(await harness.callRpc('runApps', { ...key, threadId: 'other' })).toEqual([]);
  expect(await harness.callRpc('runPatch', { ...file, branch: 'other' })).toBeNull();
});

it('returns scratchNotice alongside successful values and on subsequent status requests', async () => {
  const rig = await loadRig({
    engine: { startRun: () => Effect.succeed({ ...inlineOutcome, runId: DONE_RUN }) },
    seed(extras) {
      extras.open(DONE_RUN, ORIGIN, 'warm').failed('Scratch not saved: exceeds 256 KiB.');
    },
  });
  for (const input of [{ code: 'return 1' }, { action: 'status', runId: DONE_RUN }]) {
    const reply = await callCode(rig, input, ORIGIN);
    expect(isErrorResult(reply)).toBe(false);
    expect(JSON.parse(textOf(reply))).toMatchObject({ scratchNotice: 'Scratch not saved: exceeds 256 KiB.' });
  }
});
