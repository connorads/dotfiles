import type { Access, Overrides } from './policy.ts';

export type KvLike = {
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
};

/**
 * Serialises per-profile policy writes and persists to KV before updating in-memory state,
 * so a failing write never leaks an unpersisted permission and concurrent clicks never overwrite each other.
 */
export class PolicyStore {
  readonly #policies: Map<string, Overrides>;
  readonly #kv: KvLike;
  readonly #queues = new Map<string, Promise<unknown>>();

  constructor(policies: Map<string, Overrides>, kv: KvLike) {
    this.#policies = policies;
    this.#kv = kv;
  }

  get(profile: string): Overrides {
    return this.#policies.get(profile) ?? {};
  }

  setAccess(profile: string, key: string, access: Access): Promise<Overrides> {
    const previous = this.#queues.get(profile) ?? Promise.resolve();
    const task = previous.catch(() => undefined).then(async () => {
      const next: Overrides = { ...this.get(profile), [key]: access };
      await this.#kv.set(`policy:${profile}`, next);
      this.#policies.set(profile, next);
      return next;
    });
    const settled = task.then(() => undefined, () => undefined).finally(() => {
      if (this.#queues.get(profile) === settled) this.#queues.delete(profile);
    });
    this.#queues.set(profile, settled);
    return task;
  }
}
