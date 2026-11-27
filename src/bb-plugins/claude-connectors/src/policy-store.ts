import {
  connectorPolicyKey, DEFAULT_CONNECTOR_MODE,
  type Access, type ConnectorMode, type ConnectorModes, type Overrides,
} from './policy.ts';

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
  readonly #modes: Map<string, ConnectorModes>;
  readonly #kv: KvLike;
  readonly #queues = new Map<string, Promise<unknown>>();

  constructor(policies: Map<string, Overrides>, kv: KvLike, modes: Map<string, ConnectorModes> = new Map()) {
    this.#policies = policies;
    this.#modes = modes;
    this.#kv = kv;
  }

  get(profile: string): Overrides {
    return this.#policies.get(profile) ?? {};
  }

  getModes(profile: string): ConnectorModes {
    return this.#modes.get(profile) ?? {};
  }

  getMode(profile: string, connector: string): ConnectorMode {
    return this.getModes(profile)[connectorPolicyKey(connector)] ?? DEFAULT_CONNECTOR_MODE;
  }

  #enqueue<T>(profile: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(profile) ?? Promise.resolve();
    const task = previous.catch(() => undefined).then(fn);
    const settled = task.then(() => undefined, () => undefined).finally(() => {
      if (this.#queues.get(profile) === settled) this.#queues.delete(profile);
    });
    this.#queues.set(profile, settled);
    return task;
  }

  setAccess(profile: string, key: string, access: Access): Promise<Overrides> {
    return this.#enqueue(profile, async () => {
      const next: Overrides = { ...this.get(profile), [key]: access };
      await this.#kv.set(`policy:${profile}`, next);
      this.#policies.set(profile, next);
      return next;
    });
  }

  setConnectorMode(
    profile: string,
    connector: string,
    mode: ConnectorMode,
    options: { clearOverrides?: boolean; keepOffOverrides?: boolean } = {},
  ): Promise<ConnectorModes> {
    return this.#enqueue(profile, async () => {
      const key = connectorPolicyKey(connector);
      const nextModes: ConnectorModes = { ...this.getModes(profile) };
      if (mode === DEFAULT_CONNECTOR_MODE) delete nextModes[key];
      else nextModes[key] = mode;

      if (Object.keys(nextModes).length === 0) await this.#kv.delete(`modes:${profile}`);
      else await this.#kv.set(`modes:${profile}`, nextModes);
      if (Object.keys(nextModes).length === 0) this.#modes.delete(profile);
      else this.#modes.set(profile, nextModes);

      if (options.clearOverrides) {
        const prefix = `${key}/`;
        const current = this.get(profile);
        let removed = false;
        const nextOverrides: Overrides = {};
        for (const [k, v] of Object.entries(current)) {
          if (k.startsWith(prefix) && (!options.keepOffOverrides || v !== 'off')) {
            removed = true;
            continue;
          }
          nextOverrides[k] = v;
        }
        if (removed) {
          if (Object.keys(nextOverrides).length === 0) {
            await this.#kv.delete(`policy:${profile}`);
            this.#policies.delete(profile);
          } else {
            await this.#kv.set(`policy:${profile}`, nextOverrides);
            this.#policies.set(profile, nextOverrides);
          }
        }
      }
      return nextModes;
    });
  }

  clearConnectorOverrides(profile: string, connector: string): Promise<Overrides> {
    return this.#enqueue(profile, async () => {
      const prefix = `${connectorPolicyKey(connector)}/`;
      const current = this.get(profile);
      let removed = false;
      const next: Overrides = {};
      for (const [k, v] of Object.entries(current)) {
        if (k.startsWith(prefix)) { removed = true; continue; }
        next[k] = v;
      }
      if (!removed) return current;
      if (Object.keys(next).length === 0) {
        await this.#kv.delete(`policy:${profile}`);
        this.#policies.delete(profile);
      } else {
        await this.#kv.set(`policy:${profile}`, next);
        this.#policies.set(profile, next);
      }
      return next;
    });
  }
}
