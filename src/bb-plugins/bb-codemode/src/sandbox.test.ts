import { RunExtras } from './extras.ts';
import { setImmediate } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import type { JsonValue } from './ports.ts';
import { runSandbox, type RunSandboxOptions, type SandboxHostBindings } from './sandbox.ts';

function unexpected(): never {
  throw new Error('Unexpected host call');
}

const bindings: SandboxHostBindings = {
  agent: unexpected,
  session: unexpected,
  llm: unexpected,
  workspace: {
    read: unexpected,
    exists: unexpected,
    write: unexpected,
    list: unexpected,
    grep: unexpected,
    exec: unexpected,
    diff: unexpected,
  },
  mcp: { search: unexpected, describe: unexpected, call: unexpected, execute: unexpected },
  phase: unexpected,
  log: unexpected,
};

function run(code: string, options: Partial<Omit<RunSandboxOptions, 'code'>> = {}) {
  return runSandbox({ code, bindings, ...options });
}

function expectOwnProto(value: unknown) {
  expect(Object.prototype.hasOwnProperty.call(value, '__proto__')).toBe(true);
  expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
  expect(Object.getOwnPropertyDescriptor(value, '__proto__')).toEqual({
    value: { a: 1 },
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

describe('JSON marshalling', () => {
  it('keeps enumerable own keys on return and omits inherited and hidden keys', async () => {
    const result = await run(`
      const obj = Object.create({ inherited: 1 });
      Object.defineProperty(obj, 'hidden', { value: true });
      Object.defineProperty(obj, '__proto__', { value: { a: 1 }, enumerable: true });
      return obj;
    `);
    expectOwnProto(result);
    expect(Object.keys(result ?? {})).toEqual(['__proto__']);
  });

  it('round-trips args with shadowed keys without inheriting data in QuickJS', async () => {
    const args = { ['__proto__']: { a: 1 }, constructor: 2, toString: 3 };
    Object.setPrototypeOf(args, { inherited: true, _tag: 'inherited' });
    const result = await run(`
      if (Object.getPrototypeOf(args) !== Object.prototype || 'a' in args || 'inherited' in args) {
        throw new Error('Wrong prototype');
      }
      return args;
    `, { args });
    expectOwnProto(result);
    expect(result).toEqual({ ['__proto__']: { a: 1 }, constructor: 2, toString: 3 });
  });

  it('preserves own data properties on both sides of an MCP call', async () => {
    const calls: JsonValue[] = [];
    const mcp: SandboxHostBindings['mcp'] = {
      ...bindings.mcp,
      async call(_path, value = null) {
        calls.push(value);
        return value;
      },
    };
    const result = await run(`
      const value = await mcp.call('echo', JSON.parse('{"__proto__":{"a":1}}'));
      const d = Object.getOwnPropertyDescriptor(value, '__proto__');
      if (!d?.writable || !d.configurable || !d.enumerable || Object.getPrototypeOf(value) !== Object.prototype) {
        throw new Error('Wrong descriptor or prototype');
      }
      return value;
    `, { bindings: { ...bindings, mcp } });
    expectOwnProto(calls[0]);
    expectOwnProto(result);
  });
});

describe('cancellation', () => {
  it('interrupts a finite synchronous loop when a host callback aborts', async () => {
    const controller = new AbortController();
    const logs: string[] = [];
    function log(line: string) {
      logs.push(line);
      controller.abort();
    }
    await expect(run(`
      for (let i = 0; i < 1000000; i++) {
        if (i === 100) log('started');
      }
      log('finished');
    `, { bindings: { ...bindings, log }, signal: controller.signal })).rejects.toThrow('Script aborted');
    expect(logs).toEqual(['started']);
  });

  it.each([
    'for (let i = 0; i < 100000000; i++) {}',
    'for (let i = 0; i < 1000000; i++) await Promise.resolve();',
    'let n = 100000; function spin() { if (--n) return Promise.resolve().then(spin); } return spin();',
  ])('limits a busy turn in %s', async (code) => {
    await expect(run(code, { maxTurnCpuMs: 25 })).rejects.toThrow('25ms CPU limit');
  }, 1000);

  it('skips queued host calls after cancellation', async () => {
    const controller = new AbortController();
    const calls: unknown[] = [];
    const agent = async (arg: unknown) => calls.push(arg);
    const log = () => controller.abort();
    await expect(run("const p = agent(1); log('stop'); return p;", {
      bindings: { ...bindings, agent, log },
      signal: controller.signal,
    })).rejects.toThrow('Script aborted');
    expect(calls).toEqual([]);
  });

  it('reads the script result only once when two host calls settle together', async () => {
    const lines: string[] = [];
    const log = (line: string) => lines.push(line);
    const agent = async () => null;
    await expect(run(`
      await Promise.race([agent(), agent()]);
      return { get value() { log('read'); return 1; } };
    `, { bindings: { ...bindings, agent, log } })).resolves.toEqual({ value: 1 });
    expect(lines).toEqual(['read']);
  });

  it('disposes before pending calls settle and handles late rejections', async () => {
    const controller = new AbortController();
    const completions: Array<() => void> = [];
    function agent() {
      return new Promise<string>((resolve, reject) => {
        const late = completions.length % 2 === 0
          ? () => resolve('late')
          : () => reject(new Error('late'));
        completions.push(late);
        if (completions.length === 5) queueMicrotask(() => controller.abort());
      });
    }
    const unhandled: unknown[] = [];
    const record = (error: unknown) => unhandled.push(error);
    process.on('unhandledRejection', record);
    try {
      const result = run('return Promise.all(Array.from({length: 5}, () => agent()));', {
        bindings: { ...bindings, agent },
        signal: controller.signal,
      });
      await expect(result).rejects.toThrow('Script aborted');
      expect(completions).toHaveLength(5);
      for (const complete of completions) complete();
      await setImmediate();
      expect(unhandled).toEqual([]);
      await expect(run('return 42')).resolves.toBe(42);
    } finally {
      process.off('unhandledRejection', record);
    }
  }, 1000);
});

describe('prelude', () => {
  it('caps parallelism and returns settled values in task order', async () => {
    await expect(run(`
      let active = 0, peak = 0;
      const tasks = [0, 1, 2, 3].map(i => async () => {
        peak = Math.max(++active, peak);
        await Promise.resolve();
        active--;
        if (i === 1) throw new Error('failed');
        return i;
      });
      return { values: await parallel(tasks, { concurrency: 2, settle: true }), peak };
    `)).resolves.toEqual({ values: [0, { error: 'failed' }, 2, 3], peak: 2 });
  });

  it('stops dequeuing after the first failure with settle disabled', async () => {
    const calls: string[] = [];
    const log = (line: string) => calls.push(line);
    await expect(run(`
      const tasks = [
        async () => { log('first'); throw new Error('stop'); },
        async () => { log('second'); await 0; },
        () => log('queued'),
      ];
      return parallel(tasks, { concurrency: 2, settle: false });
    `, { bindings: { ...bindings, log } })).rejects.toThrow('stop');
    expect(calls).toEqual(['first', 'second']);
  });

  it('passes each stage its index and preserves input order despite reversed completion', async () => {
    await expect(run(`
      const done = [];
      const result = await pipeline([3, 7],
        async (n, i) => { if (!i) await 0; return n * 2; },
        (n, i) => { done.push(i); return n + i; });
      return { result, done };
    `)).resolves.toEqual({ result: [6, 15], done: [1, 0] });
  });

  it('propagates an asynchronous stage error', async () => {
    await expect(run(`
      return pipeline([1, 2], n => n + 1, async n => {
        if (n === 3) throw new Error('stage failed');
        return n;
      });
    `)).rejects.toThrow('stage failed');
  });
});

describe('script boundary', () => {
  const tag = 'Codemode.HostExecFailed';
  const fault = Object.assign(new Error(`${tag}: missing file`), { name: tag, _tag: tag });
  const failing = { ...bindings, agent: () => Promise.reject(fault) };

  it('keeps error metadata and renders the prefix once', async () => {
    await expect(run(`
      try { await agent(); }
      catch (err) {
        return [err.name, err._tag, err.tag, err.code, err.message, String(err)];
      }
    `, { bindings: failing })).resolves.toEqual([
      tag, tag, tag, 'HostExecFailed', 'missing file', `${tag}: missing file`,
    ]);
    await expect(run('return agent()', { bindings: failing })).rejects.toMatchObject({
      name: tag, tag, message: 'missing file',
    });
  });

  it('preserves an explicit host code alongside a custom name and tag', async () => {
    const error = Object.assign(new Error('missing'), { name: 'ReadError', _tag: tag, code: 'ENOENT' });
    const agent = () => Promise.reject(error);
    await expect(run(`
      try { await agent(); }
      catch (err) { return [err.name, err._tag, err.code, err.message]; }
    `, { bindings: { ...bindings, agent } })).resolves.toEqual(['ReadError', tag, 'ENOENT', 'missing']);
  });

  it('rejects the run if a host result throws during marshalling', async () => {
    const agent = async () => ({
      nested: {
        get value() { throw new Error('cannot read value'); },
      },
    });
    await expect(run('return agent()', { bindings: { ...bindings, agent } }))
      .rejects.toThrow('cannot read value');
  }, 1000);

  it('strips types and awaits the expression in a top-level return', async () => {
    await expect(run(`
      type Pair = { a: number, b: number };
      const sum = ({ a, b }: Pair): number => a + b;
      return await Promise.resolve(sum({ a: 2, b: 3 }));
    `)).resolves.toBe(5);
  });

  it('evaluates a bare final expression without an implicit return', async () => {
    const lines: string[] = [];
    const log = (line: string) => lines.push(line);
    await expect(run("log('last'), 42", { bindings: { ...bindings, log } })).resolves.toBeNull();
    expect(lines).toEqual(['last']);
  });

  it('protects both global bindings and nested input values', async () => {
    await expect(run(`
      return [
        Reflect.set(globalThis, 'args', null),
        Reflect.deleteProperty(globalThis, 'inputs'),
        Reflect.set(args.list, 0, 2),
        Reflect.set(inputs.data, 'text', 'changed'),
        args.list[0], inputs.data.text,
      ];
    `, { args: { list: [1] }, inputs: { data: { text: 'initial' } } }))
      .resolves.toEqual([false, false, false, false, 1, 'initial']);
  });
});

it('only exposes opt-in scratch bindings and snapshots successful QuickJS turns', async () => {
  expect(await run('return typeof scratch')).toBe('undefined');
  let saved:JsonValue = null;
  const scratch = {values:{count:2}, save:(value:JsonValue) => { saved=value; }};
  expect(await run('return ++scratch.count',{scratch})).toBe(3);
  expect(saved).toEqual({count:3});
  await expect(run('scratch.count=9;throw Error("failed")',{scratch})).rejects.toThrow();
  expect(saved).toEqual({count:3});
});

it.each([[0, 31], [29, 2]])('leases scratch across expiry after %i idle and %i active minutes', async (idle, active) => {
  let now = 0;
  const extras = new RunExtras(() => now);
  if (idle) extras.open('seed', 'thread', 'warm').save({ count: 1 });
  now = idle * 60_000;
  const scratch = extras.open('active', 'thread', 'warm');
  now += active * 60_000;
  extras.expire();
  expect(await run('scratch.count = (scratch.count ?? 0) + 1; return 42', { scratch })).toBe(42);
  expect(extras.view('active')?.scratch?.expires).toBe(now + 1_800_000);
  expect(extras.open('next', 'thread', 'warm').values.count).toBe(idle ? 2 : 1);
});

it('keeps the result and prior values when a snapshot is oversized or superseded', async () => {
  const extras = new RunExtras();
  extras.open('seed', 'thread', 'warm').save({ value: 1 });
  const scratch = extras.open('large', 'thread', 'warm');
  expect(await run('scratch.value = "x".repeat(262145); return 42', { scratch })).toBe(42);
  expect(extras.view('large')?.scratch?.notice).toMatch(/not saved.*256 KiB/i);
  const stale = extras.open('old', 'thread', 'warm');
  expect(stale.values.value).toBe(1);
  extras.open('new', 'thread', 'warm').save({ value: 2 });
  expect(await run('scratch.value = 3; return 43', { scratch: stale })).toBe(43);
  expect(extras.view('old')?.scratch?.notice).toMatch(/not saved.*changed/i);
  expect(extras.open('last', 'thread', 'warm').values.value).toBe(2);
});

it('forwards optional read opts and exists across workspace and session handles', async () => {
  const seen: Array<{ target: string; op: string; path: string; opts?: unknown }> = [];
  const workspace: SandboxHostBindings['workspace'] = {
    ...bindings.workspace,
    async read(path, opts) {
      seen.push({ target: 'workspace', op: 'read', path, opts });
      return path === 'missing' ? null : 'ok';
    },
    async exists(path) {
      seen.push({ target: 'workspace', op: 'exists', path });
      return path !== 'missing';
    },
  };
  const session: SandboxHostBindings['session'] = async () => ({
    threadId: 'thr_s',
    worktree: null,
    send: unexpected,
    exec: unexpected,
    async read(path, opts) {
      seen.push({ target: 'session', op: 'read', path, opts });
      return path === 'missing' ? null : 'session-ok';
    },
    async exists(path) {
      seen.push({ target: 'session', op: 'exists', path });
      return path !== 'missing';
    },
    write: unexpected,
    diff: unexpected,
    close: async () => {},
  });

  const out = await run(
    `
    const s = await session({ label: 'wt' });
    const result = {
      wsHit: await workspace.read('a.txt', { optional: true }),
      wsMiss: await workspace.read('missing', { optional: true }),
      wsExists: await workspace.exists('a.txt'),
      wsMissing: await workspace.exists('missing'),
      sHit: await s.read('b.txt', { optional: true }),
      sMiss: await s.read('missing', { optional: true }),
      sExists: await s.exists('b.txt'),
      sMissing: await s.exists('missing'),
    };
    await s.close();
    return result;
  `,
    { bindings: { ...bindings, workspace, session } },
  );

  expect(out).toEqual({
    wsHit: 'ok',
    wsMiss: null,
    wsExists: true,
    wsMissing: false,
    sHit: 'session-ok',
    sMiss: null,
    sExists: true,
    sMissing: false,
  });
  expect(seen).toEqual([
    { target: 'workspace', op: 'read', path: 'a.txt', opts: { optional: true } },
    { target: 'workspace', op: 'read', path: 'missing', opts: { optional: true } },
    { target: 'workspace', op: 'exists', path: 'a.txt' },
    { target: 'workspace', op: 'exists', path: 'missing' },
    { target: 'session', op: 'read', path: 'b.txt', opts: { optional: true } },
    { target: 'session', op: 'read', path: 'missing', opts: { optional: true } },
    { target: 'session', op: 'exists', path: 'b.txt' },
    { target: 'session', op: 'exists', path: 'missing' },
  ]);
});
