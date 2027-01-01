import { isDeepStrictEqual } from 'node:util';
import type { Dirt, Worktree } from '../contracts.ts';
import { singleFlight } from './single-flight.ts';

const freshMs = 5_000;
const firstReadMs = 3_000;
const pollMs = 30_000;

interface Entry {
  row: Worktree;
  checkedAt: number | null;
  refreshing: boolean;
  checkoutKey: string | null;
  flight: ReturnType<typeof singleFlight>;
}

interface Dependencies {
  /** Null means the environment is ineligible. A failed read rejects. */
  probe: (id: string) => Promise<{ key: string; dirt: Dirt } | null>;
  changed: (id: string) => void;
}

function classify(dirt: Dirt): Worktree {
  return dirt.files || dirt.operation ? { state: 'dirty', dirt } : { state: 'clean' };
}

export function createWorktrees({ probe, changed }: Dependencies) {
  const entries = new Map<string, Entry>();

  async function update(id: string, entry: Entry) {
    if (entries.get(id) !== entry) return;
    entry.refreshing = true;
    const previous = entry.row;
    try {
      const result = await probe(id);
      entry.checkoutKey = result?.key ?? null;
      entry.row = result ? classify(result.dirt) : { state: 'unknown' };
    } catch {
      // An unreachable host cannot confirm that a dirty worktree has been cleaned.
      if (previous.state === 'clean') entry.row = { state: 'unknown' };
    }
    entry.refreshing = false;
    entry.checkedAt = Date.now();
    if (entries.get(id) === entry && !isDeepStrictEqual(previous, entry.row)) changed(id);
  }

  function get(id: string): Entry {
    const cached = entries.get(id);
    if (cached) return cached;
    const entry: Entry = {
      row: { state: 'unknown' }, checkedAt: null, refreshing: false, checkoutKey: null,
      flight: singleFlight(() => update(id, entry)),
    };
    entries.set(id, entry);
    return entry;
  }

  return {
    async read(ids: readonly string[]): Promise<Record<string, Worktree>> {
      const rows = new Map<string, Entry>();
      const first: Promise<void>[] = [];
      for (const id of new Set(ids)) {
        const entry = get(id);
        rows.set(id, entry);
        if (!entry.refreshing && (entry.checkedAt === null || Date.now() - entry.checkedAt > freshMs)) entry.flight.trigger();
        if (entry.checkedAt === null) first.push(entry.flight.idle());
      }
      if (first.length) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<void>(resolve => { timer = setTimeout(resolve, firstReadMs); });
        try { await Promise.race([Promise.all(first), timeout]); }
        finally { clearTimeout(timer); }
      }
      return Object.fromEntries([...rows].map(([id, entry]) => [id, entry.row]));
    },
    refresh(id: string) { entries.get(id)?.flight.trigger(); },
    refreshCheckout(key: string) {
      for (const entry of entries.values()) if (entry.checkoutKey === key) entry.flight.trigger();
    },
    watch(id: string, signal: AbortSignal) {
      const entry = get(id);
      const timer = setInterval(() => entry.flight.trigger(), pollMs);
      signal.addEventListener('abort', () => {
        clearInterval(timer);
        entries.delete(id);
      }, { once: true });
    },
  };
}
