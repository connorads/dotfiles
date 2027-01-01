/**
 * Keeps one thread's media current: one read at a time, and changes in a burst share a read.
 * A failed read is tried again on its own a few times before the thread shows as failed.
 */
import { emptyHistory, refreshHistory, type FetchPage, type LoadedRows } from './loader.ts';
import { indexTurns } from './media-index.ts';
import type { ThreadPlace } from './media-sources.ts';
import type { ThreadMedia, Want } from './media-store.ts';

export interface ThreadLoaderPorts {
  readonly fetchPage: FetchPage;
  /** The thread's workspace, which its relative paths start from. */
  readonly readPlace: (signal: AbortSignal) => Promise<ThreadPlace>;
  readonly publish: (media: ThreadMedia) => void;
}

const burstMs = 750;
/** Waits before each automatic try of a failed read. Any change reads sooner, and uses up a try. */
const retryMs = [1_000, 3_000, 9_000] as const;

export function createThreadLoader({ fetchPage, readPlace, publish }: ThreadLoaderPorts) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  /** Rows looked for once. BB may never return them, such as a message still on its way. */
  const looked = new Set<string>();
  let want: Want | null = null;
  let loaded: LoadedRows = emptyHistory;
  let place: ThreadPlace | null = null;
  let isReading = false;
  let isDirty = false;
  /** A first read shows its pages as they come. */
  let hasRead = false;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dueAt = Infinity;
  let status: ThreadMedia['status'] = 'loading';

  const show = () => publish({ status, turns: place ? indexTurns(loaded.rows, place, loaded.history) : [], history: loaded.history });

  async function read() {
    if (isReading) { isDirty = true; return; }
    isReading = true;
    const whole = want?.reach === 'whole';
    const rows = new Set(want?.rows.filter(id => !looked.has(id)));
    rows.forEach(id => looked.add(id));
    try {
      place ??= await readPlace(signal);
      signal.throwIfAborted();
      loaded = await refreshHistory(fetchPage, loaded, { rows, whole }, { signal, onPage: page => {
        // A try after a broken read starts from the newest page again, and must not show less than before.
        if (whole && !hasRead && page.rows.length > loaded.rows.length) { loaded = page; show(); }
      } });
      // Showing a page can dispose the loader, and nothing it read may outlive that.
      signal.throwIfAborted();
      hasRead = true;
      failures = 0;
      status = 'ready';
      show();
    } catch (error) {
      if (signal.aborted) return;
      console.warn('[media-quicklook] Could not read the thread', error);
      rows.forEach(id => looked.delete(id));
      const wait = retryMs[failures];
      if (wait === undefined) {
        // The next change starts a new round.
        failures = 0;
        status = 'failed';
        show();
      } else {
        failures += 1;
        schedule(wait);
      }
    } finally {
      isReading = false;
      if (isDirty && !signal.aborted) {
        isDirty = false;
        schedule(burstMs);
      }
    }
  }
  /** The earliest read asked for wins. */
  function schedule(delay: number) {
    const at = Date.now() + delay;
    if (signal.aborted || at >= dueAt) return;
    clearTimeout(timer);
    dueAt = at;
    timer = setTimeout(() => { dueAt = Infinity; void read(); }, delay);
  }

  return {
    need(next: Want) {
      const isFirst = want === null;
      const reachesBack = next.reach === 'whole' && want?.reach !== 'whole' && loaded.history === 'partial';
      want = next;
      const known = new Set(loaded.rows.map(row => row.id));
      if (isFirst || reachesBack) schedule(0);
      else if (next.rows.some(id => !looked.has(id) && !known.has(id))) schedule(burstMs);
    },
    refresh: () => schedule(burstMs),
    /** The user asks for a failed thread again, so it reads at once and shows that it does. */
    retry() {
      if (signal.aborted) return;
      failures = 0;
      status = 'loading';
      show();
      schedule(0);
    },
    dispose() {
      lifetime.abort();
      clearTimeout(timer);
    },
  };
}
