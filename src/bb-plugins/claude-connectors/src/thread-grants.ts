export const GRANT_PREFIX = 'grant:';
export const GRANT_TTL_MS = 14 * 24 * 60 * 60_000;

export type GrantRecord = {
  keys: string[];
  updatedAt: number;
};

export type GrantKvLike = {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix?: string): Promise<string[]>;
};

const EMPTY: ReadonlySet<string> = new Set();

/**
 * KV-backed per-thread approval grants (`This thread` button on approval cards).
 * Cleans up on thread archive/delete and lazily prunes entries older than GRANT_TTL_MS.
 */
export class ThreadGrantStore {
  readonly #grants = new Map<string, { keys: Set<string>; updatedAt: number }>();
  readonly #kv: GrantKvLike;
  readonly #now: () => number;
  readonly #ttlMs: number;
  readonly #queues = new Map<string, Promise<unknown>>();

  constructor(kv: GrantKvLike, options: { now?: () => number; ttlMs?: number } = {}) {
    this.#kv = kv;
    this.#now = options.now ?? Date.now;
    this.#ttlMs = options.ttlMs ?? GRANT_TTL_MS;
  }

  async load(): Promise<void> {
    const now = this.#now();
    for (const key of await this.#kv.list(GRANT_PREFIX)) {
      const threadId = key.slice(GRANT_PREFIX.length);
      const raw = await this.#kv.get<GrantRecord>(key);
      if (!raw || !Array.isArray(raw.keys) || typeof raw.updatedAt !== 'number' || now - raw.updatedAt > this.#ttlMs) {
        await this.#kv.delete(key).catch(() => {});
        continue;
      }
      const keys = raw.keys.filter((item): item is string => typeof item === 'string' && item.length > 0);
      if (keys.length === 0) {
        await this.#kv.delete(key).catch(() => {});
        continue;
      }
      this.#grants.set(threadId, { keys: new Set(keys), updatedAt: raw.updatedAt });
    }
  }

  get(threadId: string): ReadonlySet<string> {
    const entry = this.#grants.get(threadId);
    if (!entry) return EMPTY;
    if (this.#now() - entry.updatedAt > this.#ttlMs) {
      this.#grants.delete(threadId);
      void this.#kv.delete(GRANT_PREFIX + threadId).catch(() => {});
      return EMPTY;
    }
    return entry.keys;
  }

  #enqueue<T>(threadId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(threadId) ?? Promise.resolve();
    const task = previous.catch(() => undefined).then(fn);
    const settled = task.then(() => undefined, () => undefined).finally(() => {
      if (this.#queues.get(threadId) === settled) this.#queues.delete(threadId);
    });
    this.#queues.set(threadId, settled);
    return task;
  }

  grant(threadId: string, grantKey: string): Promise<void> {
    return this.#enqueue(threadId, async () => {
      const existing = this.#grants.get(threadId);
      const keys = new Set(existing && this.#now() - existing.updatedAt <= this.#ttlMs ? existing.keys : []);
      keys.add(grantKey);
      const updatedAt = this.#now();
      await this.#kv.set(GRANT_PREFIX + threadId, { keys: [...keys], updatedAt } satisfies GrantRecord);
      this.#grants.set(threadId, { keys, updatedAt });
    });
  }

  clear(threadId: string): Promise<void> {
    return this.#enqueue(threadId, async () => {
      if (!this.#grants.has(threadId)) return;
      await this.#kv.delete(GRANT_PREFIX + threadId);
      this.#grants.delete(threadId);
    });
  }
}
