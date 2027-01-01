export const refreshIntervalMs = 500;

export interface Refresher {
  /** Something changed. Runs within the interval, however many requests arrive. */
  request(): void;
  /** Runs now, or as soon as the current run ends. */
  flush(): void;
  dispose(): void;
}
/** At most one run at a time and one per interval. The run owns its own error reporting. */
export function createRefresher(run: () => Promise<void>, intervalMs = refreshIntervalMs): Refresher {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let again = false;
  let disposed = false;
  const start = () => {
    if (timer !== null) { clearTimeout(timer); timer = null; }
    if (disposed) return;
    if (running) { again = true; return; }
    running = true;
    void run().catch(() => {}).then(() => {
      running = false;
      if (again) { again = false; start(); }
    });
  };
  return {
    request() { if (!disposed && timer === null) timer = setTimeout(start, intervalMs); },
    flush: start,
    dispose() { disposed = true; if (timer !== null) clearTimeout(timer); timer = null; },
  };
}

/** A string that is equal for equal content, whatever the key order. */
export function computeContentSig(value: unknown): string {
  return JSON.stringify(value, (_, entry: unknown) => entry !== null && typeof entry === 'object' && !Array.isArray(entry)
    ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a < b ? -1 : 1)) : entry) ?? '';
}
/** The previous object when nothing in it changed, so memoised children skip their render. */
export function keepIdentity<T>(previous: T, next: T): T {
  return computeContentSig(previous) === computeContentSig(next) ? previous : next;
}
