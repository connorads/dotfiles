import type { Extras } from '../contracts.ts';
import type { JsonValue } from './ports.ts';

type Snapshot = NonNullable<Extras['scratch']>;
interface Slot {
  values: Record<string, JsonValue>;
  meta: Snapshot;
  readers: number;
}

const ttl = 30 * 60_000;

export class ScratchStore {
  readonly #warm = new Map<string, Slot>();
  readonly #resets = new Map<string, string>();
  readonly #leases = new Map<string, () => void>();
  readonly #now: () => number;

  constructor(now = Date.now) {
    this.#now = now;
  }

  evictCurrent(meta: Snapshot | undefined, thread: string) {
    this.expire();
    if (!meta || meta !== this.#warm.get(thread)?.meta) return false;
    this.clear(thread);
    return true;
  }

  expire() {
    for (const [thread, slot] of this.#warm) {
      if (!slot.readers && slot.meta.expires <= this.#now()) this.clear(thread, 'expired');
    }
  }

  clear(thread: string, reason: 'cleared' | 'expired' | 'evicted' = 'cleared') {
    const slot = this.#warm.get(thread);
    if (slot) slot.meta.state = reason;
    this.#warm.delete(thread);
    this.#resets.set(thread, reason);
    if (this.#resets.size > 128) this.#resets.delete(this.#resets.keys().next().value ?? '');
  }

  release(id: string) {
    this.#leases.get(id)?.();
    this.#leases.delete(id);
  }

  acquire(id: string, thread: string, mode: 'warm' | 'clear') {
    this.expire();
    if (mode === 'clear') this.clear(thread);
    const reason = this.#resets.get(thread);
    const notice = reason && 'Scratch ' + reason + '. Previous bindings are unavailable.';
    const meta: Snapshot = { state: 'pending', expires: 0, bytes: 0, bindings: [], notice };
    const slot = this.#warm.get(thread) ?? { values: {}, readers: 0, meta };
    slot.readers++;
    this.#warm.set(thread, slot);
    this.#leases.set(id, () => {
      slot.readers--;
      if (meta.state === 'pending') meta.state = 'unsaved';
      if (!slot.readers && !slot.meta.expires && this.#warm.get(thread) === slot) this.#warm.delete(thread);
    });
    return {
      meta,
      notice,
      values: slot.values,
      get failure() { return meta.state === 'unsaved' ? meta.notice : undefined; },
      failed: (message: string) => {
        meta.state = 'unsaved';
        meta.notice = message;
        this.release(id);
      },
      save: (next: JsonValue) => {
        if (this.#warm.get(thread) !== slot) throw Error('scratch changed during this run.');
        if (!next || typeof next !== 'object' || Array.isArray(next)) throw Error('expected a scratch object.');
        const bytes = Buffer.byteLength(JSON.stringify(next));
        if (bytes > 256 * 1024 || Object.keys(next).length > 128) throw Error('exceeds 256 KiB or 128 bindings.');
        meta.bytes = bytes;
        meta.bindings = Object.entries(next).map(([name, value]) => ({
          name: name.slice(0, 100),
          type: Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value,
        }));
        meta.state = 'warm';
        meta.expires = this.#now() + ttl;
        this.#warm.delete(thread);
        this.#warm.set(thread, { values: next, meta, readers: 0 });
        this.#resets.delete(thread);
        this.release(id);
        const saved = [...this.#warm].filter(([, entry]) => entry.meta.expires);
        if (saved.length > 32) {
          const victim = saved.find(([, entry]) => !entry.readers);
          if (victim) this.clear(victim[0], 'evicted');
        }
      },
    };
  }
}
