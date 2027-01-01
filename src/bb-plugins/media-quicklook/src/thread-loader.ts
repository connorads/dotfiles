/** Keeps one thread's media current: one read at a time, and changes in a burst share a read. */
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
  let timer: ReturnType<typeof setTimeout> | undefined;
  let status: ThreadMedia['status'] = 'loading';

  const show = () => { if (place) publish({ status, turns: indexTurns(loaded.rows, place, loaded.history), history: loaded.history }); };

  async function read() {
    timer = undefined;
    if (isReading) { isDirty = true; return; }
    isReading = true;
    try {
      place ??= await readPlace(signal);
      const whole = want?.reach === 'whole';
      const rows = new Set(want?.rows.filter(id => !looked.has(id)));
      rows.forEach(id => looked.add(id));
      loaded = await refreshHistory(fetchPage, loaded, { rows, whole }, { signal, onPage: page => {
        // A long first read fills the panel page by page.
        if (whole && status === 'loading') { loaded = page; show(); }
      } });
      status = 'ready';
      show();
    } catch (error) {
      if (signal.aborted) return;
      console.warn('[media-quicklook] Could not read the thread', error);
      status = 'failed';
      publish({ status, turns: place ? indexTurns(loaded.rows, place, loaded.history) : [], history: loaded.history });
    } finally {
      isReading = false;
      if (isDirty && !signal.aborted) {
        isDirty = false;
        schedule(burstMs);
      }
    }
  }
  const schedule = (delay: number) => { if (!signal.aborted) timer ??= setTimeout(() => { void read(); }, delay); };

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
    dispose() {
      lifetime.abort();
      clearTimeout(timer);
    },
  };
}
