import { existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { EmbedResult, EmbedderState } from '../core/domain.ts';
import { normalizeVector } from '../core/ranking.ts';
import type { EmbedderPort } from '../ports.ts';

export const DEFAULT_MODEL_PATH =
  '~/.cache/qmd/models/hf_ggml-org_embeddinggemma-300M-Q8_0.gguf';
export const DEFAULT_IDLE_MS = 5 * 60_000;

export interface LlamaEmbedderOptions {
  readonly modelPath?: string;
  readonly llamaModulePath?: string;
  readonly idleMs?: number;
  readonly log?: {
    readonly info: (message: string) => void;
    readonly warn: (message: string) => void;
  };
  readonly loadRuntime?: (modulePath: string) => Promise<unknown>;
}

interface LlamaEmbeddingContextLike {
  getEmbeddingFor(input: string): Promise<unknown>;
  dispose(): Promise<void>;
}

interface LlamaModelLike {
  createEmbeddingContext(): Promise<unknown>;
  dispose(): Promise<void>;
}

interface LlamaInstanceLike {
  loadModel(options: { modelPath: string }): Promise<unknown>;
  dispose?: () => Promise<void>;
}

interface LlamaModuleLike {
  getLlama(options?: { logLevel?: string }): Promise<unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isLlamaModule(value: unknown): value is LlamaModuleLike {
  return isRecord(value) && typeof value['getLlama'] === 'function';
}

function isLlamaInstance(value: unknown): value is LlamaInstanceLike {
  return isRecord(value) && typeof value['loadModel'] === 'function';
}

function isLlamaModel(value: unknown): value is LlamaModelLike {
  return (
    isRecord(value) &&
    typeof value['createEmbeddingContext'] === 'function' &&
    typeof value['dispose'] === 'function'
  );
}

function isLlamaEmbeddingContext(value: unknown): value is LlamaEmbeddingContextLike {
  return (
    isRecord(value) &&
    typeof value['getEmbeddingFor'] === 'function' &&
    typeof value['dispose'] === 'function'
  );
}

function extractEmbeddingVector(raw: unknown): Float32Array | null {
  if (!isRecord(raw)) {
    return null;
  }
  const vec = raw['vector'];
  if (!Array.isArray(vec) || vec.length === 0) {
    return null;
  }
  const numbers: number[] = [];
  for (const item of vec) {
    if (typeof item !== 'number' || !Number.isFinite(item)) {
      return null;
    }
    numbers.push(item);
  }
  return normalizeVector(numbers);
}

function formatErrorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function expandHomePath(rawPath: string): string {
  if (rawPath === '~') {
    return os.homedir();
  }
  if (rawPath.startsWith('~/')) {
    return path.join(os.homedir(), rawPath.slice(2));
  }
  return rawPath;
}

function findLlamaInVersionDir(versionDir: string): string | null {
  const miseDir = path.join(versionDir, 'node_modules', '.mise');
  if (existsSync(miseDir)) {
    try {
      const entries = readdirSync(miseDir)
        .filter((name) => name.startsWith('node-llama-cpp'))
        .sort()
        .reverse();
      for (const entry of entries) {
        const candidate = path.join(miseDir, entry, 'node_modules', 'node-llama-cpp', 'dist', 'index.js');
        if (existsSync(candidate)) {
          return candidate;
        }
      }
    } catch {
      // Directory unreadable; fall through to direct node_modules path.
    }
  }

  const direct = path.join(versionDir, 'node_modules', 'node-llama-cpp', 'dist', 'index.js');
  return existsSync(direct) ? direct : null;
}

export function resolveQmdLlamaModulePath(explicitPath?: string): string | null {
  if (explicitPath !== undefined && explicitPath.trim().length > 0) {
    const resolved = expandHomePath(explicitPath.trim());
    return existsSync(resolved) ? resolved : null;
  }

  const qmdBase = path.join(os.homedir(), '.local', 'share', 'mise', 'installs', 'npm-tobilu-qmd');
  if (!existsSync(qmdBase)) {
    return null;
  }

  const preferred = ['latest', 'global'];
  for (const dirName of preferred) {
    const found = findLlamaInVersionDir(path.join(qmdBase, dirName));
    if (found !== null) {
      return found;
    }
  }

  try {
    const versionDirs = readdirSync(qmdBase)
      .filter((name) => !preferred.includes(name))
      .sort()
      .reverse();
    for (const dirName of versionDirs) {
      const found = findLlamaInVersionDir(path.join(qmdBase, dirName));
      if (found !== null) {
        return found;
      }
    }
  } catch {
    return null;
  }

  return null;
}

async function defaultLoadRuntime(modulePath: string): Promise<unknown> {
  const fileUrl = pathToFileURL(modulePath).href;
  return import(fileUrl);
}

export function createLlamaEmbedder(options: LlamaEmbedderOptions = {}): EmbedderPort {
  const modelPath = expandHomePath(options.modelPath ?? DEFAULT_MODEL_PATH);
  const idleMs = Math.max(1_000, Math.floor(options.idleMs ?? DEFAULT_IDLE_MS));
  const loadRuntime = options.loadRuntime ?? defaultLoadRuntime;

  let state: EmbedderState = existsSync(modelPath) ? 'idle' : 'unavailable';
  let detail: string | null =
    state === 'unavailable' ? `Model file not found at ${modelPath}` : null;
  let disposed = false;

  let llama: LlamaInstanceLike | null = null;
  let model: LlamaModelLike | null = null;
  let context: LlamaEmbeddingContextLike | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  let queue: Promise<void> = Promise.resolve();

  const clearIdleTimer = (): void => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task, task);
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const unloadModel = async (): Promise<void> => {
    clearIdleTimer();
    const activeContext = context;
    const activeModel = model;
    context = null;
    model = null;

    if (activeContext !== null) {
      try {
        await activeContext.dispose();
      } catch (cause) {
        options.log?.warn(`Failed to dispose embedding context: ${formatErrorMessage(cause)}`);
      }
    }
    if (activeModel !== null) {
      try {
        await activeModel.dispose();
      } catch (cause) {
        options.log?.warn(`Failed to dispose embedding model: ${formatErrorMessage(cause)}`);
      }
    }
    if (!disposed && state === 'ready') {
      state = 'idle';
      detail = null;
      options.log?.info('Unloaded idle embedding model');
    }
  };

  const scheduleIdleUnload = (): void => {
    clearIdleTimer();
    if (disposed) {
      return;
    }
    idleTimer = setTimeout(() => {
      void enqueue(unloadModel);
    }, idleMs);
    idleTimer.unref?.();
  };

  const ensureContext = async (): Promise<
    | { readonly ok: true; readonly context: LlamaEmbeddingContextLike }
    | { readonly ok: false; readonly reason: 'model_missing' | 'runtime_missing' | 'failed'; readonly message: string }
  > => {
    if (disposed) {
      return { ok: false, reason: 'failed', message: 'Embedder has been disposed.' };
    }
    if (context !== null) {
      return { ok: true, context };
    }

    if (!existsSync(modelPath)) {
      const message = `Model file not found at ${modelPath}`;
      state = 'unavailable';
      detail = message;
      return { ok: false, reason: 'model_missing', message };
    }

    const modulePath = resolveQmdLlamaModulePath(options.llamaModulePath);
    if (modulePath === null) {
      const message = 'node-llama-cpp runtime not found under mise qmd installation.';
      state = 'unavailable';
      detail = message;
      return { ok: false, reason: 'runtime_missing', message };
    }

    try {
      const loadedModule: unknown = await loadRuntime(modulePath);
      if (!isLlamaModule(loadedModule)) {
        const message = `Invalid node-llama-cpp module at ${modulePath}`;
        state = 'unavailable';
        detail = message;
        return { ok: false, reason: 'runtime_missing', message };
      }

      if (llama === null) {
        const rawLlama = await loadedModule.getLlama({ logLevel: 'error' });
        if (!isLlamaInstance(rawLlama)) {
          const message = 'node-llama-cpp getLlama() returned an unexpected shape.';
          state = 'unavailable';
          detail = message;
          return { ok: false, reason: 'failed', message };
        }
        llama = rawLlama;
      }

      const rawModel = await llama.loadModel({ modelPath });
      if (!isLlamaModel(rawModel)) {
        const message = 'node-llama-cpp loadModel() returned an unexpected shape.';
        state = 'unavailable';
        detail = message;
        return { ok: false, reason: 'failed', message };
      }
      model = rawModel;

      const rawContext = await model.createEmbeddingContext();
      if (!isLlamaEmbeddingContext(rawContext)) {
        await unloadModel();
        const message = 'node-llama-cpp createEmbeddingContext() returned an unexpected shape.';
        state = 'unavailable';
        detail = message;
        return { ok: false, reason: 'failed', message };
      }
      context = rawContext;
      state = 'ready';
      detail = null;
      options.log?.info(`Loaded embedding model from ${modelPath}`);
      return { ok: true, context };
    } catch (cause) {
      await unloadModel();
      const message = `Failed to initialise embedder: ${formatErrorMessage(cause)}`;
      state = 'unavailable';
      detail = message;
      options.log?.warn(message);
      return { ok: false, reason: 'failed', message };
    }
  };

  const embedFormatted = (formattedInput: string): Promise<EmbedResult> =>
    enqueue(async () => {
      clearIdleTimer();
      const ready = await ensureContext();
      if (!ready.ok) {
        return ready;
      }
      try {
        const rawEmbedding = await ready.context.getEmbeddingFor(formattedInput);
        const vector = extractEmbeddingVector(rawEmbedding);
        if (vector === null) {
          return {
            ok: false,
            reason: 'failed',
            message: 'Embedder returned an empty or malformed embedding vector.',
          };
        }
        scheduleIdleUnload();
        return { ok: true, vector };
      } catch (cause) {
        const message = `Embedding call failed: ${formatErrorMessage(cause)}`;
        options.log?.warn(message);
        scheduleIdleUnload();
        return { ok: false, reason: 'failed', message };
      }
    });

  return {
    embedDocument(text) {
      return embedFormatted(text);
    },

    embedQuery(query) {
      return embedFormatted(`task: search result | query: ${query}`);
    },

    getState() {
      if (state === 'idle' && !existsSync(modelPath)) {
        state = 'unavailable';
        detail = `Model file not found at ${modelPath}`;
      }
      return { state, detail };
    },

    dispose() {
      disposed = true;
      clearIdleTimer();
      return enqueue(async () => {
        await unloadModel();
        const activeLlama = llama;
        llama = null;
        if (activeLlama?.dispose !== undefined) {
          try {
            await activeLlama.dispose();
          } catch (cause) {
            options.log?.warn(`Failed to dispose llama runtime: ${formatErrorMessage(cause)}`);
          }
        }
      });
    },
  };
}
