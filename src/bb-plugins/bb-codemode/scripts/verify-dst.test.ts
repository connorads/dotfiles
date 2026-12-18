import { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import {
  createFakePluginHost,
  makeQueueEntry,
  makeThreadResponse,
  type FakePluginHost,
  type FakeSdkOverrides,
} from '@get-bb/plugin-sdk/testing';
import { Effect, Latch, Layer, ManagedRuntime } from 'effect';
import fc from 'fast-check';
import { expect, it } from 'vitest';
import { hostContract, type RunView } from '../contracts.ts';
import { makeMcpBridgeLayer, makeResultRegistry, makeWorkersLayer, makeWorkspaceHostLayer } from '../src/adapters.ts';
import { CodemodeEngine, defaultEngineConfigLayer } from '../src/engine.ts';
import { createSqliteLedger, type SqliteLedger } from '../src/ledger.ts';
import { Ledger, Synth } from '../src/ports.ts';

const runId = 'session';
const originThreadId = 'origin';
const defaults = { originThreadId, depth: 0 };
const origin = makeThreadResponse({ id: originThreadId, environmentId: 'root', providerId: 'test' });
const root = { id: 'root', hostId: 'host', path: '/project', status: 'ready' };
const run = Effect.runPromise;

interface BootOptions {
  image?: Uint8Array;
  sdk?: FakeSdkOverrides;
  onCommit?: (db: DatabaseSync, ledger: SqliteLedger) => void;
  onWrite?: (db: DatabaseSync, path: string) => void;
  onChange?: (view: RunView) => void;
}

interface Machine {
  engine: CodemodeEngine.Interface;
  ledger: SqliteLedger;
  harness: FakePluginHost['harness'];
}

async function boot(options: BootOptions, exercise: (machine: Machine) => Promise<void>) {
  const db = new DatabaseSync(':memory:');
  if (options.image) db.deserialize(options.image);
  const { bb, harness } = createFakePluginHost({
    sdk: {
      ...options.sdk,
      threads: {
        get: async () => origin,
        defaultExecutionOptions: async () => ({ model: 'test', reasoningLevel: '', permissionMode: 'auto' }),
        ...options.sdk?.threads,
      },
      providers: { list: async () => [{ id: 'test', available: true, capabilities: { permissionModes: ['auto'] } }] },
      environments: { get: async () => root, ...options.sdk?.environments },
    },
    experimental_callHostRpc: ({ method, input }) => {
      expect(method).toBe('writeFile');
      const { path, content } = hostContract.writeFile.input.parse(input);
      options.onWrite?.(db, path);
      return { bytes: Buffer.byteLength(content) };
    },
  });
  // Observe the commit itself, even if a later transaction repairs the row before publication.
  const ledger: SqliteLedger = createSqliteLedger({
    prepare: (sql) => db.prepare(sql),
    exec: (sql) => {
      db.exec(sql);
      if (sql === 'COMMIT') options.onCommit?.(db, ledger);
    },
  }, (_, { runId }) => {
    if (!options.onChange) return;
    const view = Effect.runSync(ledger.getRun(runId));
    if (view) options.onChange(view);
  });
  const storage = Layer.succeed(Ledger, ledger);
  const services = Layer.mergeAll(
    storage,
    defaultEngineConfigLayer,
    makeWorkspaceHostLayer(bb, { worktreePoll: 0 }).pipe(Layer.provide(storage)),
    makeWorkersLayer(bb, makeResultRegistry()),
    makeMcpBridgeLayer(bb),
    Layer.succeed(Synth, { complete: () => Effect.die('Unexpected synthesis') }),
  );
  const runtime = ManagedRuntime.make(CodemodeEngine.layer.pipe(Layer.provide(services)));
  try {
    const engine = await runtime.runPromise(CodemodeEngine.Service);
    await exercise({ engine, ledger, harness });
  } finally {
    await runtime.dispose();
    ledger.flush();
    db.close();
    await harness.dispose();
  }
}

const code = `
  const first = await workspace.write('one', 'a');
  const second = await workspace.write('two', 'bb');
  return args.returnNull ? null : [first, second];
`;
const output = [{ bytes: 1 }, { bytes: 2 }];

interface Replay {
  receipts: string[];
  value: typeof output | null;
}

async function recover({ engine, ledger }: Machine, id: string, interrupted: boolean) {
  expect(await run(engine.reconcileOnBoot())).toBe(interrupted ? 1 : 0);
  const view = await run(ledger.getRun(id));
  const journal = await run(ledger.listJournalEntries(id));
  expect(await run(engine.reconcileOnBoot())).toBe(0);
  expect(await run(ledger.getRun(id))).toEqual(view);
  expect(await run(ledger.listJournalEntries(id))).toEqual(journal);
  expect(view?.status).toBe(interrupted ? 'interrupted' : 'succeeded');
  return { view, journal };
}

type Cut = 'second receipt' | 'first cache hit' | 'terminal';

function atCut(view: RunView, cut: Cut) {
  if (cut === 'terminal') return view.status === 'succeeded';
  if (cut === 'first cache hit') return view.calls.length === 1 && view.calls[0].cached;
  return view.calls[1]?.status === 'succeeded' && view.status === 'running';
}

interface Checkpoint {
  id: string;
  cut: Cut;
  image: Uint8Array;
}

async function checkpoint(id: string, cut: Cut, replay: Replay, previous?: Checkpoint): Promise<Checkpoint> {
  let image: Uint8Array | undefined;
  await boot({
    image: previous?.image,
    onWrite: (_, path) => replay.receipts.push(path),
    onCommit: (db, ledger) => {
      if (image) return;
      const view = Effect.runSync(ledger.getRun(id));
      if (view && atCut(view, cut)) image = db.serialize();
    },
  }, async (machine) => {
    if (previous) {
      const { view, journal } = await recover(machine, previous.id, previous.cut !== 'terminal');
      const expected = previous.cut === 'first cache hit' ? output.slice(0, 1) : output;
      expect(journal.map((entry) => entry.resultJson)).toEqual(expected.map((item) => JSON.stringify(item)));
      expect(view?.resultJson).toBe(previous.cut === 'terminal' ? JSON.stringify(replay.value) : null);
    }
    const args = { returnNull: replay.value === null };
    const result = await run(machine.engine.startRun({ ...defaults, runId: id, code, args, resumeRunId: previous?.id }));
    expect(result).toMatchObject({ mode: 'inline', value: replay.value });
    expect(replay.receipts).toEqual(['one', 'two']);
  });
  if (!image) throw new Error(`Run ${id} missed cut ${cut}`);
  return { id, cut, image };
}

it.each([
  ['terminal', 'first cache hit', output],
  ['second receipt', 'terminal', output],
  ['terminal', 'terminal', null],
] as const)('recovers A at %s and B at %s without repeating either write', async (first, second, value) => {
  const replay: Replay = { receipts: [], value };
  const a = await checkpoint('A', first, replay);
  const b = await checkpoint('B', second, replay, a);
  const c = await checkpoint('C', 'terminal', replay, b);
  await boot({ image: c.image }, async (machine) => {
    const { view } = await recover(machine, 'C', false);
    expect(view?.resultJson).toBe(JSON.stringify(value));
    expect(view?.calls.map((call) => call.cached)).toEqual([true, true]);
  });
});

const pendingWrite = "return workspace.write('pending', 'x')";

async function unrecordedWrite() {
  let image: Uint8Array | undefined;
  await boot({
    onWrite: (db) => {
      // The host has accepted the mutation but has not returned its receipt.
      image = db.serialize();
    },
  }, async ({ engine }) => {
    await run(engine.startRun({ ...defaults, runId: 'unsafe', code: pendingWrite }));
  });
  if (!image) throw new Error('No in-flight mutation');
  return image;
}

async function refuseResume({ engine, ledger, harness }: Machine) {
  const error = await run(Effect.flip(engine.startRun({
    ...defaults, code: pendingWrite, resumeRunId: 'unsafe', runId: 'forbidden',
  })));
  expect(error.reason).toContain('Codemode.UnknownMutationOutcome');
  expect(await run(ledger.getRun('forbidden'))).toBeNull();
  expect(harness.experimental_hostRpcCalls).toEqual([]);
}

type Profile = 'omit stop' | 'omit close' | 'omit status' | 'all enabled';
type Poll = 'history' | 'status';
type Action = 'active' | 'idle' | Poll | 'reconcile';

function schedules(profile: Profile) {
  const actions: Action[] = ['active', 'idle', 'history', 'reconcile'];
  if (profile !== 'omit status') actions.push('status');
  const ending: fc.Arbitrary<'idle' | 'archived' | 'stop'> = profile === 'omit stop'
    ? fc.constantFrom('idle', 'archived')
    : fc.constantFrom('idle', 'archived', 'stop');
  const steps = fc.array(fc.constantFrom(...actions), { maxLength: 6 });
  return fc.record({
    before: steps,
    during: steps,
    ending,
    close: profile === 'omit close' ? fc.constant(false) : fc.boolean(),
    conflicts: fc.integer({ min: 1, max: 2 }),
    delay: fc.integer({ min: 1, max: 3 }),
    active: fc.boolean(),
    fallback: fc.boolean(),
    poll: profile === 'omit status' ? fc.constant<Poll>('history') : fc.constantFrom<Poll>('history', 'status'),
    readAtCommit: fc.integer({ min: 0, max: 3 }).map((n) => n === 0),
  });
}

type Schedule = ReturnType<typeof schedules> extends fc.Arbitrary<infer T> ? T : never;

const child = makeThreadResponse({ id: 'child', environmentId: 'worktree' });
const worktree = { ...root, id: 'worktree', path: '/worktree', branchName: 'test' };
type SendResult = ReturnType<FakePluginHost['bb']['sdk']['threads']['send']>;

function actors(schedule: Schedule) {
  const spawned = Latch.makeUnsafe();
  const deleting = Latch.makeUnsafe();
  const release = Latch.makeUnsafe();
  const finished = Latch.makeUnsafe();
  const spawnedThreads: string[] = [];
  const archivedThreads: string[] = [];
  const acquiredWorktrees: string[] = [];
  const deletedWorktrees: string[] = [];
  const notifications: unknown[] = [];
  const cancellations: string[] = [];
  const queue = new Set<string>();
  const originTurn = { active: schedule.active };
  let attempts = 0;
  let polls = 0;
  const sdk: FakeSdkOverrides = {
    threads: {
      spawn: async () => {
        spawnedThreads.push(child.id);
        return child;
      },
      stop: async () => ({ ok: true }),
      archive: async ({ threadId }) => {
        archivedThreads.push(threadId);
        return { ok: true };
      },
      send: async ({ threadId, mode }): SendResult => {
        notifications.push({ threadId, mode });
        if (!originTurn.active || !schedule.fallback) return { ok: true, delivery: 'sent', messageSequence: 1 };
        const queuedMessage = makeQueueEntry({ threadId });
        queue.add(queuedMessage.id);
        return { ok: true, delivery: 'queued', queuedMessage };
      },
      queuedMessages: {
        delete: async ({ threadId, queuedMessageId }) => {
          cancellations.push(queuedMessageId);
          if (threadId === originThreadId) queue.delete(queuedMessageId);
          return { ok: true };
        },
      },
    },
    environments: {
      experimental_create: async () => {
        acquiredWorktrees.push(worktree.id);
        return worktree;
      },
      delete: async ({ environmentId }) => {
        if (environmentId !== worktree.id) throw new Error('Wrong worktree');
        attempts++;
        if (attempts <= schedule.conflicts || archivedThreads.length !== spawnedThreads.length) {
          throw Object.assign(new Error('Worktree busy'), { status: 409 });
        }
        return { ok: true };
      },
      get: async ({ environmentId }) => {
        if (environmentId === root.id) return root;
        deleting.openUnsafe();
        await run(release.await);
        if (++polls <= schedule.delay) return { ...worktree, status: 'destroying' };
        deletedWorktrees.push(environmentId);
        return { ...worktree, status: 'destroyed' };
      },
    },
  };

  function onChange(machine: Machine, view: RunView) {
    if (view.id !== runId) return;
    if (view.calls.some((call) => call.threadId === child.id)) spawned.openUnsafe();
    if (view.status === 'running') return;
    // Race the completion sender from inside the terminal ledger publication.
    if (schedule.readAtCommit) Effect.runSync(poll(machine, schedule.poll));
    finished.openUnsafe();
  }

  function check() {
    expect(spawnedThreads).toEqual([child.id]);
    expect(archivedThreads).toEqual(spawnedThreads);
    expect(acquiredWorktrees).toEqual([worktree.id]);
    expect(deletedWorktrees).toEqual(acquiredWorktrees);
    expect(attempts).toBe(schedule.conflicts + 1);
    expect(polls).toBe(schedule.delay + 1);
    const silent = schedule.ending === 'stop' || schedule.readAtCommit;
    expect(notifications).toEqual(silent ? [] : [{ threadId: originThreadId, mode: 'steer-if-active' }]);
    expect(cancellations).toHaveLength(!silent && originTurn.active && schedule.fallback ? 1 : 0);
    expect(queue.size).toBe(0);
  }

  return { sdk, onChange, spawned, deleting, release, finished, originTurn, check, cancellations };
}

function poll({ engine, ledger }: Machine, action: Poll) {
  return Effect.gen(function* () {
    const view = yield* ledger.getRun(runId);
    if (!view) throw new Error('Missing session run');
    if (action === 'history') {
      const history = yield* engine.getHistory({ runId });
      expect(history?.lines[0]).toContain(`"status":"${view.status}"`);
    }
    yield* engine.acknowledgeRun({ runId, readerThreadId: originThreadId });
    return view.status;
  });
}

async function interleave(machine: Machine, world: ReturnType<typeof actors>, steps: Action[]) {
  for (const step of steps) {
    if (step === 'active' || step === 'idle') world.originTurn.active = step === 'active';
    else if (step === 'reconcile') expect(await run(machine.engine.reconcileOnBoot())).toBe(0);
    else expect(await run(poll(machine, step))).toBe('running');
  }
  expect(world.cancellations).toEqual([]);
}

async function finishTurn(machine: Machine, ending: Schedule['ending']) {
  if (ending === 'stop') return run(machine.engine.stopRun(runId));
  const { errors } = ending === 'archived'
    ? await machine.harness.emitThreadEvent('thread.archived', { thread: child })
    : await machine.harness.emitThreadEvent('thread.idle', { thread: child, lastAssistantText: 'ready' });
  expect(errors).toEqual([]);
  return false;
}

async function duringDeletion(machine: Machine, world: ReturnType<typeof actors>, schedule: Schedule) {
  await run(world.deleting.await.pipe(Effect.timeout('500 millis')));
  await interleave(machine, world, schedule.during);
  await refuseResume(machine);
  world.release.openUnsafe();
}

async function simulate(image: Uint8Array, schedule: Schedule) {
  const world = actors(schedule);
  const options: BootOptions = { image, sdk: world.sdk };
  await boot(options, async (machine) => {
    options.onChange = (view) => world.onChange(machine, view);
    const { engine, ledger } = machine;
    const { journal } = await recover(machine, 'unsafe', true);
    expect(journal).toMatchObject([{ status: 'unknown', durability: 'mutation' }]);
    const close = schedule.close ? 'await Promise.all([s.close(), s.close()]);' : '';
    const script = `const s = await session({ label: 'child', isolation: 'worktree' }); ${close} return 42;`;
    await run(engine.startRun({ ...defaults, runId, code: script, background: true }));
    try {
      await run(world.spawned.await.pipe(Effect.timeout('500 millis')));
      await interleave(machine, world, schedule.before);
      const [stopped] = await Promise.all([
        finishTurn(machine, schedule.ending),
        duringDeletion(machine, world, schedule),
      ]);
      expect(stopped).toBe(schedule.ending === 'stop');
      await run(world.finished.await.pipe(Effect.timeout('500 millis')));
      await setImmediate();
      const expected = { stop: 'stopped', idle: 'succeeded', archived: 'failed' }[schedule.ending];
      const view = await run(ledger.getRun(runId));
      if (schedule.ending === 'archived') expect(view?.error).toMatch(/archived/);
      if (schedule.ending === 'idle') expect(view?.resultJson).toBe('42');
      expect(await run(poll(machine, schedule.poll))).toBe(expected);
      const cancelled = [...world.cancellations];
      expect(await run(poll(machine, 'history'))).toBe(expected);
      expect(await run(engine.reconcileOnBoot())).toBe(0);
      expect(world.cancellations).toEqual(cancelled);
      expect(await run(ledger.listAllWorktrees())).toEqual([]);
      expect(await run(ledger.listRunningRuns())).toEqual([]);
    } finally {
      world.release.openUnsafe();
    }
  });
  world.check();
}

it.each(['omit stop', 'omit close', 'omit status', 'all enabled'] as const)(
  'conserves resources and notifications - %s',
  async (profile) => {
    const image = await unrecordedWrite();
    await fc.assert(fc.asyncProperty(schedules(profile), (schedule) => simulate(image, schedule)), {
      seed: 0x5eed,
      numRuns: 32,
    });
  },
);
