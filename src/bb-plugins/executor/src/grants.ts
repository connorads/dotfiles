export const ALWAYS_GRANT_PREFIX = "grant:always:";
export const THREAD_GRANT_PREFIX = "grant:thread:";
export const THREAD_GRANT_TTL_MS = 14 * 24 * 60 * 60_000;

export type GrantKvLike = {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix?: string): Promise<string[]>;
};

export type AlwaysGrantEntry = {
  connectionId: string;
  key: string;
  scope: "tool" | "app";
  appId: string;
  appName: string;
  tool: string | null;
  createdAt: number;
};

type StoredAlwaysRecord = {
  entries: Omit<AlwaysGrantEntry, "connectionId">[];
};

type StoredThreadRecord = {
  connectionId: string;
  keys: string[];
  updatedAt: number;
};

export const toolGrantKey = (appId: string, tool: string): string => `tool:${appId}:${tool}`;
export const appGrantKey = (appId: string): string => `app:${appId}`;

/**
 * KV-backed approval grant memory for Executor model-mode connections:
 * - Persistent always-allow grants per connection (`grant:always:<connectionId>`).
 * - Ephemeral per-thread grants (`grant:thread:<threadId>`), cleared on thread archive/delete/switch or after TTL.
 */
export class ApprovalGrantStore {
  readonly #kv: GrantKvLike;
  readonly #now: () => number;
  readonly #ttlMs: number;
  readonly #always = new Map<string, Map<string, AlwaysGrantEntry>>();
  readonly #threads = new Map<string, { connectionId: string; keys: Set<string>; updatedAt: number }>();
  readonly #queues = new Map<string, Promise<unknown>>();

  constructor(kv: GrantKvLike, options: { now?: () => number; ttlMs?: number } = {}) {
    this.#kv = kv;
    this.#now = options.now ?? Date.now;
    this.#ttlMs = options.ttlMs ?? THREAD_GRANT_TTL_MS;
  }

  async load(): Promise<void> {
    const now = this.#now();
    for (const kvKey of await this.#kv.list(ALWAYS_GRANT_PREFIX)) {
      const connectionId = kvKey.slice(ALWAYS_GRANT_PREFIX.length);
      const raw = await this.#kv.get<StoredAlwaysRecord>(kvKey);
      if (!raw || !Array.isArray(raw.entries) || raw.entries.length === 0) {
        await this.#kv.delete(kvKey).catch(() => {});
        continue;
      }
      const map = new Map<string, AlwaysGrantEntry>();
      for (const item of raw.entries) {
        if (
          item &&
          typeof item.key === "string" &&
          (item.scope === "tool" || item.scope === "app") &&
          typeof item.appId === "string" &&
          typeof item.appName === "string" &&
          (typeof item.tool === "string" || item.tool === null) &&
          typeof item.createdAt === "number"
        ) {
          map.set(item.key, { ...item, connectionId });
        }
      }
      if (map.size > 0) this.#always.set(connectionId, map);
      else await this.#kv.delete(kvKey).catch(() => {});
    }

    for (const kvKey of await this.#kv.list(THREAD_GRANT_PREFIX)) {
      const threadId = kvKey.slice(THREAD_GRANT_PREFIX.length);
      const raw = await this.#kv.get<StoredThreadRecord>(kvKey);
      if (
        !raw ||
        typeof raw.connectionId !== "string" ||
        !Array.isArray(raw.keys) ||
        typeof raw.updatedAt !== "number" ||
        now - raw.updatedAt > this.#ttlMs
      ) {
        await this.#kv.delete(kvKey).catch(() => {});
        continue;
      }
      const keys = raw.keys.filter((k): k is string => typeof k === "string" && k.length > 0);
      if (keys.length === 0) {
        await this.#kv.delete(kvKey).catch(() => {});
        continue;
      }
      this.#threads.set(threadId, { connectionId: raw.connectionId, keys: new Set(keys), updatedAt: raw.updatedAt });
    }
  }

  isAllowed(threadId: string, connectionId: string, appId: string, tool: string): boolean {
    const tKey = toolGrantKey(appId, tool);
    const aKey = appGrantKey(appId);
    const always = this.#always.get(connectionId);
    if (always && (always.has(tKey) || always.has(aKey))) return true;

    const thread = this.#threads.get(threadId);
    if (!thread) return false;
    if (this.#now() - thread.updatedAt > this.#ttlMs) {
      this.#threads.delete(threadId);
      void this.#kv.delete(THREAD_GRANT_PREFIX + threadId).catch(() => {});
      return false;
    }
    if (thread.connectionId !== connectionId) return false;
    return thread.keys.has(tKey) || thread.keys.has(aKey);
  }

  listAlways(): AlwaysGrantEntry[] {
    const entries: AlwaysGrantEntry[] = [];
    for (const map of this.#always.values()) {
      for (const entry of map.values()) entries.push({ ...entry });
    }
    entries.sort((a, b) =>
      a.connectionId.localeCompare(b.connectionId)
      || a.appName.localeCompare(b.appName)
      || (a.tool ?? "").localeCompare(b.tool ?? ""),
    );
    return entries;
  }

  grantAlways(input: {
    connectionId: string;
    appId: string;
    appName: string;
    tool?: string;
    scope: "tool" | "app";
  }): Promise<void> {
    return this.#enqueue(`always:${input.connectionId}`, async () => {
      const key = input.scope === "app" ? appGrantKey(input.appId) : toolGrantKey(input.appId, input.tool ?? "");
      const map = new Map(this.#always.get(input.connectionId));
      map.set(key, {
        connectionId: input.connectionId,
        key,
        scope: input.scope,
        appId: input.appId,
        appName: input.appName,
        tool: input.scope === "app" ? null : (input.tool ?? null),
        createdAt: this.#now(),
      });
      await this.#saveAlways(input.connectionId, map);
    });
  }

  revokeAlways(connectionId: string, key: string): Promise<void> {
    return this.#enqueue(`always:${connectionId}`, async () => {
      const existing = this.#always.get(connectionId);
      if (!existing || !existing.has(key)) return;
      const next = new Map(existing);
      next.delete(key);
      await this.#saveAlways(connectionId, next);
    });
  }

  grantThread(threadId: string, connectionId: string, key: string): Promise<void> {
    return this.#enqueue(`thread:${threadId}`, async () => {
      const existing = this.#threads.get(threadId);
      const valid = existing && existing.connectionId === connectionId && this.#now() - existing.updatedAt <= this.#ttlMs;
      const keys = new Set(valid ? existing.keys : []);
      keys.add(key);
      const updatedAt = this.#now();
      await this.#kv.set(THREAD_GRANT_PREFIX + threadId, {
        connectionId,
        keys: [...keys],
        updatedAt,
      } satisfies StoredThreadRecord);
      this.#threads.set(threadId, { connectionId, keys, updatedAt });
    });
  }

  clearThread(threadId: string): Promise<void> {
    return this.#enqueue(`thread:${threadId}`, async () => {
      if (!this.#threads.has(threadId)) return;
      await this.#kv.delete(THREAD_GRANT_PREFIX + threadId);
      this.#threads.delete(threadId);
    });
  }

  async clearConnection(connectionId: string): Promise<void> {
    await this.#enqueue(`always:${connectionId}`, async () => {
      if (this.#always.has(connectionId)) {
        await this.#kv.delete(ALWAYS_GRANT_PREFIX + connectionId);
        this.#always.delete(connectionId);
      }
    });
    const matchingThreads = [...this.#threads.entries()]
      .filter(([, entry]) => entry.connectionId === connectionId)
      .map(([threadId]) => threadId);
    await Promise.all(matchingThreads.map((threadId) => this.clearThread(threadId)));
  }

  async #saveAlways(connectionId: string, map: Map<string, AlwaysGrantEntry>): Promise<void> {
    if (map.size === 0) {
      await this.#kv.delete(ALWAYS_GRANT_PREFIX + connectionId);
      this.#always.delete(connectionId);
      return;
    }
    const entries = [...map.values()].map(({ connectionId: _cid, ...rest }) => rest);
    await this.#kv.set(ALWAYS_GRANT_PREFIX + connectionId, { entries } satisfies StoredAlwaysRecord);
    this.#always.set(connectionId, map);
  }

  #enqueue<T>(queueKey: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(queueKey) ?? Promise.resolve();
    const task = previous.catch(() => undefined).then(fn);
    const settled = task.then(() => undefined, () => undefined).finally(() => {
      if (this.#queues.get(queueKey) === settled) this.#queues.delete(queueKey);
    });
    this.#queues.set(queueKey, settled);
    return task;
  }
}
