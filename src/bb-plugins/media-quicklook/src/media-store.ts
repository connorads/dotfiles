/** What the page knows of each thread's media, and what its views still want. Views subscribe, a bridge loads. */
import type { History, MediaTurn } from './media-index.ts';

export interface ThreadMedia { readonly status: 'loading' | 'ready' | 'failed'; readonly turns: readonly MediaTurn[]; readonly history: History }
/** `whole` reads the thread back to its start. */
export type Reach = 'recent' | 'whole';
export interface Want { readonly threadId: string; readonly reach: Reach; readonly rows: readonly string[] }

const unknown: ThreadMedia = { status: 'loading', turns: [], history: 'partial' };

/** BB row IDs start with their thread's ID. */
export const threadOf = (rowId: string) => rowId.split(':', 1)[0] ?? rowId;

export function createMediaStore() {
  let media: ReadonlyMap<string, ThreadMedia> = new Map();
  const watchers = new Map<string, Set<{ reach: Reach }>>();
  const missed = new Map<string, Set<string>>();
  const listeners = new Set<() => void>();
  let wants: readonly Want[] = [];
  const notify = () => listeners.forEach(listener => listener());
  const recount = () => {
    const next = [...watchers].map(([threadId, set]): Want => ({
      threadId, reach: [...set].some(({ reach }) => reach === 'whole') ? 'whole' : 'recent', rows: [...missed.get(threadId) ?? []],
    }));
    if (JSON.stringify(next) === JSON.stringify(wants)) return;
    wants = next;
    notify();
  };
  return {
    get: (threadId: string): ThreadMedia => media.get(threadId) ?? unknown,
    /** Every thread read so far, as a new map after each change. */
    all: () => media,
    wants: () => wants,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    publish(threadId: string, value: ThreadMedia) {
      media = new Map(media).set(threadId, value);
      notify();
    },
    /** Its reader has gone, so what it read can go too. Inline pages and images make it large. */
    forget(threadId: string) {
      if (!media.has(threadId)) return;
      media = new Map([...media].filter(([id]) => id !== threadId));
      notify();
    },
    watch(threadId: string, reach: Reach) {
      const set = watchers.get(threadId) ?? new Set();
      const watcher = { reach };
      watchers.set(threadId, set.add(watcher));
      recount();
      return () => {
        set.delete(watcher);
        if (set.size === 0 && watchers.get(threadId) === set) {
          watchers.delete(threadId);
          missed.delete(threadId);
        }
        recount();
      };
    },
    /** The page shows media in a row the index does not have. */
    miss(rowId: string) {
      const threadId = threadOf(rowId);
      if (!watchers.has(threadId)) return;
      missed.set(threadId, (missed.get(threadId) ?? new Set()).add(rowId));
      recount();
    },
    turnOf(rowId: string): MediaTurn | null {
      const turns = media.get(threadOf(rowId))?.turns ?? [];
      return turns.find(turn => turn.replyId === rowId || turn.items.some(item => item.rowId === rowId)) ?? null;
    },
  };
}
