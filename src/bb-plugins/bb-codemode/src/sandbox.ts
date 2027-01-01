import { stripTypeScriptTypes } from 'node:module';
import variant from '@jitl/quickjs-singlefile-cjs-release-sync';
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSWASMModule,
} from 'quickjs-emscripten-core';
import type { JsonValue } from './ports.ts';

export const DEFAULT_MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
export const DEFAULT_STACK_LIMIT_BYTES = 1024 * 1024;
export const DEFAULT_MAX_TURN_CPU_MS = 5_000;
export const DEFAULT_PRELUDE_CONCURRENCY = 6;

export class SandboxError extends Error {
  readonly tag?: string;

  constructor(message: string, options?: { readonly tag?: string; readonly cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = options?.tag ?? 'SandboxError';
    if (options?.tag !== undefined) {
      this.tag = options.tag;
    }
  }
}

export interface SandboxWorktreeInfo {
  readonly environmentId: string;
  readonly hostId: string;
  readonly path: string;
  readonly branchName: string;
}

export interface SandboxSessionHandle {
  readonly threadId: string;
  readonly worktree: SandboxWorktreeInfo | null;
  readonly send: (prompt: string, opts?: Record<string, unknown>) => Promise<unknown>;
  readonly exec: (cmd: string, opts?: Record<string, unknown>) => Promise<unknown>;
  readonly read: (path: string, opts?: unknown) => Promise<string | null>;
  readonly exists: (path: string) => Promise<boolean>;
  readonly write: (path: string, content: string) => Promise<{ readonly bytes: number }>;
  readonly diff: () => Promise<{
    readonly files: ReadonlyArray<{ readonly path: string; readonly status: string }>;
    readonly patch: string;
  }>;
  readonly close: () => Promise<void>;
}

export interface SandboxHostBindings {
  readonly agent: (...args: ReadonlyArray<unknown>) => Promise<unknown>;
  readonly session: (opts?: Record<string, unknown>) => Promise<SandboxSessionHandle>;
  readonly llm: (...args: ReadonlyArray<unknown>) => Promise<unknown>;
  readonly workflow?: (ref: unknown, subArgs?: unknown) => Promise<unknown>;
  readonly workspace: {
    readonly read: (path: string, opts?: unknown) => Promise<string | null>;
    readonly exists: (path: string) => Promise<boolean>;
    readonly write: (path: string, content: string) => Promise<{ readonly bytes: number }>;
    readonly list: (query?: string, limit?: number) => Promise<ReadonlyArray<string>>;
    readonly grep: (
      pattern: string,
      glob?: string,
      limit?: number,
    ) => Promise<{
      readonly matches: ReadonlyArray<{ readonly path: string; readonly line: number; readonly text: string }>;
      readonly truncated: boolean;
    }>;
    readonly exec: (
      cmd: string,
      opts?: Record<string, unknown>,
    ) => Promise<{
      readonly exitCode: number | null;
      readonly stdout: string;
      readonly stderr: string;
      readonly timedOut: boolean;
      readonly truncated: boolean;
    }>;
    readonly diff: () => Promise<{
      readonly files: ReadonlyArray<{ readonly path: string; readonly status: string }>;
      readonly patch: string;
    }>;
  };
  readonly mcp: {
    readonly search: (opts?: Record<string, unknown>) => Promise<JsonValue>;
    readonly describe: (opts: Record<string, unknown> | ReadonlyArray<string>) => Promise<JsonValue>;
    readonly call: (path: string, input?: JsonValue) => Promise<JsonValue>;
    readonly execute: (code: string) => Promise<JsonValue>;
  };
  readonly phase: (title: string) => void;
  readonly log: (line: string) => void;
}

export interface RunSandboxOptions {
  readonly scratch?: {
    values: Record<string, JsonValue>;
    save: (snapshot: JsonValue) => void;
    failed?: (message: string) => void;
  };
  readonly code: string;
  readonly args?: JsonValue;
  readonly inputs?: Readonly<Record<string, JsonValue>>;
  readonly bindings: SandboxHostBindings;
  readonly signal?: AbortSignal;
  readonly defaultConcurrency?: number;
  readonly memoryLimitBytes?: number;
  readonly stackLimitBytes?: number;
  readonly maxTurnCpuMs?: number;
}

let cachedModulePromise: Promise<QuickJSWASMModule> | null = null;

function getQuickJSModule(): Promise<QuickJSWASMModule> {
  if (cachedModulePromise === null) {
    cachedModulePromise = newQuickJSWASMModuleFromVariant(variant).catch((err) => {
      cachedModulePromise = null;
      throw err;
    });
  }
  return cachedModulePromise;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function coerceText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v === null || v === undefined) return '';
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') {
    return String(v);
  }
  if (typeof v === 'symbol') {
    return v.toString();
  }
  try {
    return JSON.stringify(v) ?? '';
  } catch {
    return Object.prototype.toString.call(v);
  }
}

export function formatHostError(error: unknown): {
  readonly name: string;
  readonly tag?: string;
  readonly code?: string;
  readonly detail: string;
  readonly message: string;
} {
  if (isPlainRecord(error) && typeof error['_tag'] === 'string') {
    const tag = error['_tag'];
    const name =
      typeof error['name'] === 'string' && error['name'].length > 0 ? error['name'] : tag;
    const code = tag.startsWith('Codemode.') ? tag.slice('Codemode.'.length) : tag;
    let rawDetail: string | undefined;
    if (typeof error['reason'] === 'string' && error['reason'].length > 0) {
      rawDetail = error['reason'];
    } else if (typeof error['message'] === 'string' && error['message'].length > 0) {
      rawDetail = error['message'];
    } else if (Array.isArray(error['issues'])) {
      const label = typeof error['label'] === 'string' ? error['label'] : 'output';
      rawDetail = `Schema validation failed for ${label}: ${error['issues'].map(String).join('; ')}`;
    } else if (Array.isArray(error['conflicting'])) {
      const owner = typeof error['ownerLabel'] === 'string' ? error['ownerLabel'] : 'active claim';
      rawDetail = `Ownership conflict with ${owner}: ${error['conflicting'].map(String).join(', ')}`;
    } else if (Array.isArray(error['toolsCalled'])) {
      rawDetail = `Synth attempted tool use: ${error['toolsCalled'].map(String).join(', ')}`;
    }
    const detail =
      rawDetail === undefined
        ? tag
        : rawDetail.startsWith(`${tag}: `)
          ? rawDetail.slice(tag.length + 2)
          : rawDetail;
    const message =
      rawDetail === undefined ? tag : rawDetail.startsWith(`${tag}:`) ? rawDetail : `${tag}: ${rawDetail}`;
    return { name, tag, code, detail, message };
  }

  if (error instanceof Error) {
    const tag =
      isPlainRecord(error) && typeof error['tag'] === 'string' ? error['tag'] : undefined;
    const code =
      tag !== undefined
        ? tag.startsWith('Codemode.')
          ? tag.slice('Codemode.'.length)
          : tag
        : undefined;
    const rawMessage = error.message || error.name || 'Unknown error';
    const detail =
      tag !== undefined && rawMessage.startsWith(`${tag}: `)
        ? rawMessage.slice(tag.length + 2)
        : rawMessage;
    return {
      name: error.name || 'Error',
      ...(tag !== undefined ? { tag } : {}),
      ...(code !== undefined ? { code } : {}),
      detail,
      message: rawMessage,
    };
  }

  const text = typeof error === 'string' ? error : String(error);
  return {
    name: 'Error',
    detail: text,
    message: text,
  };
}

function toVmError(vm: QuickJSContext, error: unknown): QuickJSHandle {
  const formatted = formatHostError(error);
  const code =
    isPlainRecord(error) && Object.hasOwn(error, 'code') && typeof error['code'] === 'string'
      ? error['code']
      : formatted.code;
  const handle = vm.newError({ name: formatted.name, message: formatted.detail });
  if (formatted.tag !== undefined) {
    const tagHandle = vm.newString(formatted.tag);
    vm.setProp(handle, '_tag', tagHandle);
    vm.setProp(handle, 'tag', tagHandle);
    tagHandle.dispose();
  }
  if (code !== undefined) {
    const codeHandle = vm.newString(code);
    vm.setProp(handle, 'code', codeHandle);
    codeHandle.dispose();
  }
  return handle;
}

function* ownEntries(value: object): Generator<[string, unknown]> {
  if (!Array.isArray(value)) {
    yield* Object.entries(value);
    return;
  }
  for (let i = 0; i < value.length; i += 1) {
    yield [String(i), Object.hasOwn(value, i) ? value[i] : null];
  }
}

function toVmValue(
  vm: QuickJSContext,
  defineData: QuickJSHandle,
  value: unknown,
  seen: WeakSet<object> = new WeakSet(),
): QuickJSHandle {
  if (typeof value === 'boolean') return value ? vm.true : vm.false;
  if (typeof value === 'number') return Number.isFinite(value) ? vm.newNumber(value) : vm.null;
  if (typeof value === 'string') return vm.newString(value);
  if (typeof value === 'bigint') return vm.newString(value.toString());
  if (typeof value !== 'object' || value === null || seen.has(value)) return vm.null;
  if (value instanceof Error) return toVmError(vm, value);

  const obj = Array.isArray(value) ? vm.newArray() : vm.newObject();
  seen.add(value);
  try {
    for (const [key, entry] of ownEntries(value)) {
      if (!Array.isArray(value) && (typeof entry === 'function' || typeof entry === 'symbol')) {
        continue;
      }
      const item = toVmValue(vm, defineData, entry, seen);
      const prop = vm.newString(key);
      try {
        vm.unwrapResult(vm.callFunction(defineData, vm.undefined, obj, prop, item)).dispose();
      } finally {
        prop.dispose();
        item.dispose();
      }
    }
    return obj;
  } catch (error) {
    obj.dispose();
    throw error;
  } finally {
    seen.delete(value);
  }
}

function sanitizeJsonValue(value: unknown, seen: WeakSet<object> = new WeakSet()): JsonValue {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'boolean' || typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (typeof value === 'object') {
    if (seen.has(value)) {
      return null;
    }
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return Array.from({ length: value.length }, (_, i) =>
          Object.hasOwn(value, i) ? sanitizeJsonValue(value[i], seen) : null,
        );
      }
      const out: { [key: string]: JsonValue } = {};
      for (const [key, entry] of Object.entries(value)) {
        if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') {
          continue;
        }
        Object.defineProperty(out, key, {
          value: sanitizeJsonValue(entry, seen),
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return null;
}

function readVmError(vm: QuickJSContext, errHandle: QuickJSHandle): SandboxError {
  let tag: string | undefined;
  let message: string | undefined;

  if (vm.typeof(errHandle) === 'object') {
    const tagHandle = vm.getProp(errHandle, '_tag');
    const dumpedTag = vm.dump(tagHandle);
    tagHandle.dispose();
    if (typeof dumpedTag === 'string' && dumpedTag.length > 0) {
      tag = dumpedTag;
    }

    const msgHandle = vm.getProp(errHandle, 'message');
    const dumpedMsg = vm.dump(msgHandle);
    msgHandle.dispose();
    if (typeof dumpedMsg === 'string' && dumpedMsg.length > 0) {
      message = dumpedMsg;
    }
  }

  const dumped = vm.dump(errHandle);
  if (message === undefined) {
    if (typeof dumped === 'string') {
      message = dumped;
    } else if (isPlainRecord(dumped)) {
      const name = typeof dumped['name'] === 'string' ? dumped['name'] : undefined;
      const msg = typeof dumped['message'] === 'string' ? dumped['message'] : undefined;
      if (name && msg) {
        message = msg.startsWith(`${name}:`) ? msg : `${name}: ${msg}`;
      } else {
        message = msg ?? name ?? JSON.stringify(dumped);
      }
    } else {
      message = String(dumped);
    }
  }

  return new SandboxError(message, tag !== undefined ? { tag } : undefined);
}

function prepareAsyncScript(code: string): string {
  const wrapped = `(async () => {\n${code}\n})()`;
  if (typeof stripTypeScriptTypes !== 'function') {
    return wrapped;
  }
  try {
    return stripTypeScriptTypes(wrapped, { mode: 'strip' });
  } catch {
    return wrapped;
  }
}

function buildPrelude(defaultConcurrency: number): string {
  const limitDefault = Math.max(1, Math.floor(defaultConcurrency));
  return `
(() => {
  const DEFAULT_CONCURRENCY = ${limitDefault};

  function freezeInput(value) {
    if (value === null || typeof value !== 'object') return;
    for (const child of Object.values(value)) freezeInput(child);
    Object.freeze(value);
  }
  freezeInput(args);
  freezeInput(inputs);

  function toErrorString(err) {
    if (err && typeof err === 'object' && typeof err.message === 'string' && err.message.length > 0) {
      return err.message;
    }
    return String(err);
  }

  globalThis.parallel = async function parallel(thunks, opts) {
    if (!Array.isArray(thunks)) {
      throw new TypeError('parallel() expects an array of thunks');
    }
    const rawLimit = opts && (opts.limit ?? opts.concurrency);
    const limit = Math.max(1, Math.floor(typeof rawLimit === 'number' && Number.isFinite(rawLimit) ? rawLimit : DEFAULT_CONCURRENCY));
    const settle = !opts || opts.settle !== false;
    const results = new Array(thunks.length);
    let cursor = 0;
    let failed = false;

    async function worker() {
      while (!failed && cursor < thunks.length) {
        const index = cursor;
        cursor += 1;
        const thunk = thunks[index];
        if (settle) {
          try {
            results[index] = await (typeof thunk === 'function' ? thunk() : thunk);
          } catch (err) {
            results[index] = { error: toErrorString(err) };
          }
        } else {
          try {
            results[index] = await (typeof thunk === 'function' ? thunk() : thunk);
          } catch (err) {
            failed = true;
            throw err;
          }
        }
      }
    }

    const count = Math.min(limit, thunks.length);
    const workers = [];
    for (let i = 0; i < count; i += 1) {
      workers.push(worker());
    }
    await Promise.all(workers);
    return results;
  };

  globalThis.pipeline = async function pipeline(items, ...rest) {
    let stages = rest;
    let opts = undefined;
    if (stages.length > 0) {
      const last = stages[stages.length - 1];
      if (typeof last === 'object' && last !== null && !Array.isArray(last)) {
        opts = last;
        stages = stages.slice(0, -1);
      }
    }
    for (const stage of stages) {
      if (typeof stage !== 'function') {
        throw new TypeError('pipeline() stages must be functions');
      }
    }
    if (!Array.isArray(items)) {
      let current = items;
      for (const stage of stages) {
        current = await stage(current);
      }
      return current;
    }

    const rawLimit = opts && (opts.limit ?? opts.concurrency);
    const limit = Math.max(1, Math.floor(typeof rawLimit === 'number' && Number.isFinite(rawLimit) ? rawLimit : DEFAULT_CONCURRENCY));
    const settle = Boolean(opts && opts.settle === true);
    const results = new Array(items.length);
    let cursor = 0;
    let failed = false;

    async function worker() {
      while (!failed && cursor < items.length) {
        const index = cursor;
        cursor += 1;
        if (settle) {
          try {
            let current = items[index];
            for (const stage of stages) {
              current = await stage(current, index);
            }
            results[index] = current;
          } catch (err) {
            results[index] = { error: toErrorString(err) };
          }
        } else {
          try {
            let current = items[index];
            for (const stage of stages) {
              current = await stage(current, index);
            }
            results[index] = current;
          } catch (err) {
            failed = true;
            throw err;
          }
        }
      }
    }

    const count = Math.min(limit, items.length);
    const workers = [];
    for (let i = 0; i < count; i += 1) {
      workers.push(worker());
    }
    await Promise.all(workers);
    return results;
  };

  const rawLlm = globalThis.llm;
  if (typeof rawLlm === 'function') {
    rawLlm.map = async function llmMap(items, promptOrFn, opts) {
      if (!Array.isArray(items)) {
        throw new TypeError('llm.map() expects an array of items');
      }
      const rawLimit = opts && (opts.limit ?? opts.concurrency);
      const limit = Math.max(1, Math.floor(typeof rawLimit === 'number' && Number.isFinite(rawLimit) ? rawLimit : DEFAULT_CONCURRENCY));
      const settle = Boolean(opts && opts.settle === true);
      const tasks = items.map((item, index) => async () => {
        if (typeof promptOrFn === 'function') {
          const spec = await promptOrFn(item, index);
          if (typeof spec === 'string') {
            return rawLlm({ ...(opts || {}), prompt: spec, input: item });
          }
          return rawLlm({ ...(opts || {}), ...(spec || {}) });
        }
        if (typeof promptOrFn === 'string') {
          return rawLlm({ ...(opts || {}), prompt: promptOrFn, input: item });
        }
        return rawLlm({ ...(promptOrFn || {}), ...(opts || {}), input: item });
      });
      return globalThis.parallel(tasks, { limit, settle });
    };
  }

  const rawPhase = globalThis.__bb_phase;
  globalThis.phase = function phase(title, fn) {
    rawPhase(String(title));
    if (typeof fn === 'function') {
      return fn();
    }
    return undefined;
  };

  const rawLog = globalThis.__bb_log;
  globalThis.log = function log(...parts) {
    const line = parts
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part === null || part === undefined) return String(part);
        if (typeof part === 'object') {
          try {
            return JSON.stringify(part);
          } catch {
            return String(part);
          }
        }
        return String(part);
      })
      .join(' ');
    rawLog(line);
  };
})();
`;
}

function isSandboxSessionHandle(value: unknown): value is SandboxSessionHandle {
  return (
    isPlainRecord(value) &&
    typeof value['threadId'] === 'string' &&
    typeof value['send'] === 'function' &&
    typeof value['exec'] === 'function' &&
    typeof value['diff'] === 'function' &&
    typeof value['close'] === 'function'
  );
}

export async function runSandbox(options: RunSandboxOptions): Promise<JsonValue> {
  const {
    code,
    args = null,
    inputs = {},
    bindings,
    signal,
    defaultConcurrency = DEFAULT_PRELUDE_CONCURRENCY,
    memoryLimitBytes = DEFAULT_MEMORY_LIMIT_BYTES,
    stackLimitBytes = DEFAULT_STACK_LIMIT_BYTES,
    maxTurnCpuMs = DEFAULT_MAX_TURN_CPU_MS,
  } = options;

  if (signal?.aborted) {
    throw new SandboxError('Script aborted');
  }

  const mod = await getQuickJSModule();
  if (signal?.aborted) {
    throw new SandboxError('Script aborted');
  }

  const runtime = mod.newRuntime();
  runtime.setMemoryLimit(memoryLimitBytes);
  runtime.setMaxStackSize(stackLimitBytes);

  let turnDeadlineMs = Number.POSITIVE_INFINITY;
  let interruptedReason: string | null = null;
  let finished = false;

  const shouldInterrupt = () => {
    if (signal?.aborted) {
      interruptedReason = 'Script aborted';
      return true;
    }
    if (Date.now() > turnDeadlineMs) {
      interruptedReason = `Synchronous turn exceeded ${maxTurnCpuMs}ms CPU limit`;
      return true;
    }
    return false;
  };
  runtime.setInterruptHandler(shouldInterrupt);

  const enterSyncTurn = () => {
    turnDeadlineMs = Date.now() + maxTurnCpuMs;
  };
  const leaveSyncTurn = () => {
    turnDeadlineMs = Number.POSITIVE_INFINITY;
  };

  const vm = runtime.newContext();
  const pendingDeferreds = new Set<QuickJSDeferredPromise>();
  // QuickJSContext.defineProp cannot request writable data properties.
  const defineData = vm.evalCode(`
    ((define) => (obj, key, value) => define(obj, key, {
      __proto__: null, value, enumerable: true, configurable: true, writable: true
    }))(Object.defineProperty)
  `);
  const marshal = (value: unknown) => toVmValue(vm, defineData.unwrap(), value);
  let script: QuickJSHandle | undefined;
  let resolveRun: (result: JsonValue) => void;
  let rejectRun: (reason: unknown) => void;
  const completion = new Promise<JsonValue>((resolve, reject) => {
    resolveRun = (value) => {
      finished = true;
      resolve(value);
    };
    rejectRun = (error) => {
      finished = true;
      reject(error);
    };
  });
  const onAbort = () => rejectRun(new SandboxError('Script aborted'));

  const pumpJobs = () => {
    if (finished || !script) return;
    enterSyncTurn();
    try {
      while (interruptedReason === null && runtime.hasPendingJob() && !shouldInterrupt()) {
        const res = runtime.executePendingJobs(1);
        if (res.error) {
          throw res.error.consume((handle) => readVmError(vm, handle));
        }
      }
      if (interruptedReason !== null) throw new SandboxError(interruptedReason);
      if (signal?.aborted) return onAbort();

      // Inspect the async wrapper directly so an abort cannot orphan a resolved VM handle.
      const state = vm.getPromiseState(script);
      if (state.type === 'pending') return;
      if (state.type === 'rejected') {
        throw state.error.consume((handle) => readVmError(vm, handle));
      }
      const dumped: unknown = state.value.consume((handle) => vm.dump(handle));
      resolveRun(sanitizeJsonValue(dumped));
      if (options.scratch) {
        try {
          const snapshot: unknown = vm.getProp(vm.global, 'scratch').consume(h => vm.dump(h));
          options.scratch.save(sanitizeJsonValue(snapshot));
        } catch (error) {
          const reason = error instanceof Error ? error.message : 'invalid snapshot.';
          options.scratch.failed?.('Scratch not saved: ' + reason);
        }
      }
    } catch (error) {
      rejectRun(interruptedReason === null ? error : new SandboxError(interruptedReason));
    } finally {
      leaveSyncTurn();
    }
  };

  const createReadonlyWorktreeHandle = (wt: SandboxWorktreeInfo): QuickJSHandle => {
    const obj = vm.newObject();
    for (const [key, val] of Object.entries(wt)) {
      const h = vm.newString(val);
      vm.defineProp(obj, key, {
        value: h,
        enumerable: true,
        configurable: false,
      });
      h.dispose();
    }
    return obj;
  };

  const toSessionVmHandle = (sessionHandle: SandboxSessionHandle): QuickJSHandle => {
    const obj = vm.newObject();

    const threadIdHandle = vm.newString(sessionHandle.threadId);
    vm.defineProp(obj, 'threadId', {
      value: threadIdHandle,
      enumerable: true,
      configurable: false,
    });
    threadIdHandle.dispose();

    const worktreeHandle =
      sessionHandle.worktree === null
        ? vm.null
        : createReadonlyWorktreeHandle(sessionHandle.worktree);
    vm.defineProp(obj, 'worktree', {
      value: worktreeHandle,
      enumerable: true,
      configurable: false,
    });
    worktreeHandle.dispose();

    const sendFn = makeAsyncHostFn('send', async (...callArgs) => {
      const prompt = coerceText(callArgs[0]);
      const opts = isPlainRecord(callArgs[1]) ? callArgs[1] : undefined;
      return sessionHandle.send(prompt, opts);
    });
    vm.setProp(obj, 'send', sendFn);
    sendFn.dispose();

    const execFn = makeAsyncHostFn('exec', async (...callArgs) => {
      const cmd = coerceText(callArgs[0]);
      const opts = isPlainRecord(callArgs[1]) ? callArgs[1] : undefined;
      return sessionHandle.exec(cmd, opts);
    });
    vm.setProp(obj, 'exec', execFn);
    execFn.dispose();

    const readFn = makeAsyncHostFn('read', async (...callArgs) => {
      const relPath = coerceText(callArgs[0]);
      return sessionHandle.read(relPath, callArgs.length > 1 ? callArgs[1] : undefined);
    });
    vm.setProp(obj, 'read', readFn);
    readFn.dispose();

    const existsFn = makeAsyncHostFn('exists', async (...callArgs) => {
      const relPath = coerceText(callArgs[0]);
      return sessionHandle.exists(relPath);
    });
    vm.setProp(obj, 'exists', existsFn);
    existsFn.dispose();

    const writeFn = makeAsyncHostFn('write', async (...callArgs) => {
      const relPath = coerceText(callArgs[0]);
      const content = coerceText(callArgs[1]);
      return sessionHandle.write(relPath, content);
    });
    vm.setProp(obj, 'write', writeFn);
    writeFn.dispose();

    const diffFn = makeAsyncHostFn('diff', async () => sessionHandle.diff());
    vm.setProp(obj, 'diff', diffFn);
    diffFn.dispose();

    const closeFn = makeAsyncHostFn('close', async () => sessionHandle.close());
    vm.setProp(obj, 'close', closeFn);
    closeFn.dispose();

    return obj;
  };

  const makeAsyncHostFn = (
    name: string,
    handler: (...fnArgs: ReadonlyArray<unknown>) => Promise<unknown>,
  ): QuickJSHandle =>
    vm.newFunction(name, (...argHandles) => {
      const dumpedArgs = argHandles.map((handle) => vm.dump(handle));
      const deferred = vm.newPromise();
      pendingDeferreds.add(deferred);
      const cancelled = () => interruptedReason !== null || signal?.aborted;
      const settle = (value: QuickJSHandle, deliver: (handle: QuickJSHandle) => void) => {
        try {
          deliver(value);
        } finally {
          value.dispose();
        }
        pendingDeferreds.delete(deferred);
        pumpJobs();
      };

      Promise.resolve()
        .then(() => (cancelled() ? undefined : handler(...dumpedArgs)))
        .then(
          (result) => {
            if (finished || cancelled()) return;
            const value = name === 'session' && isSandboxSessionHandle(result)
              ? toSessionVmHandle(result)
              : result === undefined
                ? vm.undefined
                : marshal(result);
            settle(value, deferred.resolve);
          },
          (error: unknown) => {
            if (!finished && !cancelled()) settle(toVmError(vm, error), deferred.reject);
          },
        )
        .catch((error: unknown) => {
          if (!finished && !cancelled()) rejectRun(error);
        });

      return deferred.handle;
    });

  try {
    for (const [key, data] of Object.entries({ args, inputs, ...(options.scratch ? {scratch:options.scratch.values} : {}) })) {
      const value = marshal(data);
      vm.defineProp(vm.global, key, { value, enumerable: true, configurable: false });
      value.dispose();
    }

    // Inject agent, session, llm
    const agentFn = makeAsyncHostFn('agent', (...callArgs) => bindings.agent(...callArgs));
    vm.setProp(vm.global, 'agent', agentFn);
    agentFn.dispose();

    const sessionFn = makeAsyncHostFn('session', (...callArgs) => {
      const opts = isPlainRecord(callArgs[0]) ? callArgs[0] : {};
      return bindings.session(opts);
    });
    vm.setProp(vm.global, 'session', sessionFn);
    sessionFn.dispose();

    const llmFn = makeAsyncHostFn('llm', (...callArgs) => bindings.llm(...callArgs));
    vm.setProp(vm.global, 'llm', llmFn);
    llmFn.dispose();

    const workflowFn = makeAsyncHostFn('workflow', (...callArgs) => {
      if (bindings.workflow === undefined) {
        return Promise.reject(new SandboxError('workflow() is not available in this sandbox'));
      }
      return bindings.workflow(callArgs[0], callArgs[1]);
    });
    vm.setProp(vm.global, 'workflow', workflowFn);
    workflowFn.dispose();

    // Inject workspace namespace
    const workspaceObj = vm.newObject();
    const wsRead = makeAsyncHostFn('read', (...callArgs) =>
      bindings.workspace.read(
        coerceText(callArgs[0]),
        callArgs.length > 1 ? callArgs[1] : undefined,
      ),
    );
    vm.setProp(workspaceObj, 'read', wsRead);
    wsRead.dispose();

    const wsExists = makeAsyncHostFn('exists', (path) =>
      bindings.workspace.exists(coerceText(path)),
    );
    vm.setProp(workspaceObj, 'exists', wsExists);
    wsExists.dispose();

    const wsWrite = makeAsyncHostFn('write', (path, content) =>
      bindings.workspace.write(coerceText(path), coerceText(content)),
    );
    vm.setProp(workspaceObj, 'write', wsWrite);
    wsWrite.dispose();

    const wsList = makeAsyncHostFn('list', (query, limit) =>
      bindings.workspace.list(
        typeof query === 'string' ? query : undefined,
        typeof limit === 'number' ? limit : undefined,
      ),
    );
    vm.setProp(workspaceObj, 'list', wsList);
    wsList.dispose();

    const wsGrep = makeAsyncHostFn('grep', (pattern, glob, limit) =>
      bindings.workspace.grep(
        coerceText(pattern),
        typeof glob === 'string' ? glob : undefined,
        typeof limit === 'number' ? limit : undefined,
      ),
    );
    vm.setProp(workspaceObj, 'grep', wsGrep);
    wsGrep.dispose();

    const wsExec = makeAsyncHostFn('exec', (cmd, opts) =>
      bindings.workspace.exec(coerceText(cmd), isPlainRecord(opts) ? opts : undefined),
    );
    vm.setProp(workspaceObj, 'exec', wsExec);
    wsExec.dispose();

    const wsDiff = makeAsyncHostFn('diff', () => bindings.workspace.diff());
    vm.setProp(workspaceObj, 'diff', wsDiff);
    wsDiff.dispose();

    vm.setProp(vm.global, 'workspace', workspaceObj);
    workspaceObj.dispose();

    // Inject mcp namespace
    const mcpObj = vm.newObject();
    const mcpSearch = makeAsyncHostFn('search', (opts) =>
      bindings.mcp.search(isPlainRecord(opts) ? opts : undefined),
    );
    vm.setProp(mcpObj, 'search', mcpSearch);
    mcpSearch.dispose();

    const mcpDescribe = makeAsyncHostFn('describe', (opts) => {
      if (Array.isArray(opts)) {
        return bindings.mcp.describe(opts.map(String));
      }
      return bindings.mcp.describe(isPlainRecord(opts) ? opts : { paths: [] });
    });
    vm.setProp(mcpObj, 'describe', mcpDescribe);
    mcpDescribe.dispose();

    const mcpCall = makeAsyncHostFn('call', (path, input) =>
      bindings.mcp.call(coerceText(path), sanitizeJsonValue(input)),
    );
    vm.setProp(mcpObj, 'call', mcpCall);
    mcpCall.dispose();

    const mcpExecute = makeAsyncHostFn('execute', (scriptCode) =>
      bindings.mcp.execute(coerceText(scriptCode)),
    );
    vm.setProp(mcpObj, 'execute', mcpExecute);
    mcpExecute.dispose();

    vm.setProp(vm.global, 'mcp', mcpObj);
    mcpObj.dispose();

    // Inject phase and log primitives for prelude
    const phaseFn = vm.newFunction('__bb_phase', (titleHandle) => {
      const title = vm.dump(titleHandle);
      bindings.phase(coerceText(title));
      return vm.undefined;
    });
    vm.setProp(vm.global, '__bb_phase', phaseFn);
    phaseFn.dispose();

    const logFn = vm.newFunction('__bb_log', (lineHandle) => {
      const line = vm.dump(lineHandle);
      bindings.log(coerceText(line));
      return vm.undefined;
    });
    vm.setProp(vm.global, '__bb_log', logFn);
    logFn.dispose();

    // Evaluate JS prelude (parallel, pipeline, llm.map, phase, log)
    enterSyncTurn();
    const preludeResult = vm.evalCode(buildPrelude(defaultConcurrency), 'prelude.js');
    leaveSyncTurn();
    if (preludeResult.error) {
      const err = readVmError(vm, preludeResult.error);
      preludeResult.error.dispose();
      throw err;
    }
    preludeResult.value.dispose();

    // Evaluate user script wrapped in async IIFE
    const prepared = prepareAsyncScript(code);
    enterSyncTurn();
    const evalResult = vm.evalCode(prepared, 'script.js');
    leaveSyncTurn();

    if (evalResult.error) {
      const err = readVmError(vm, evalResult.error);
      evalResult.error.dispose();
      if (interruptedReason !== null) {
        throw new SandboxError(interruptedReason);
      }
      throw err;
    }

    script = evalResult.value;
    signal?.addEventListener('abort', onAbort, { once: true });
    pumpJobs();
    return await completion;
  } finally {
    finished = true;
    signal?.removeEventListener('abort', onAbort);
    script?.dispose();
    if (defineData.alive) defineData.dispose();
    for (const deferred of pendingDeferreds) {
      if (deferred.alive) {
        deferred.dispose();
      }
    }
    pendingDeferreds.clear();
    if (vm.alive) {
      vm.dispose();
    }
    if (runtime.alive) {
      runtime.dispose();
    }
  }
}
