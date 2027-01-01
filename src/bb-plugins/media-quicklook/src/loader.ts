/** Reads a thread's timeline newest first, and only as far back as the page needs. */
import { leavesOf, type History, type LeafRow, type TimelineRow } from './media-index.ts';

export interface Cursor { readonly anchorId: string; readonly anchorSeq: number }
export type FetchPage = (cursor: Cursor | null, signal: AbortSignal) => Promise<{ readonly rows: readonly TimelineRow[]; readonly olderCursor: Cursor | null }>;
/** Rows in order, unbroken up to the latest. */
export interface LoadedRows { readonly rows: readonly LeafRow[]; readonly older: Cursor | null; readonly history: History }
export interface Need { readonly rows: ReadonlySet<string>; readonly whole: boolean }

export const emptyHistory: LoadedRows = { rows: [], older: null, history: 'partial' };
/** How far to look for one row on screen. */
const rowPages = 10;
const wholePages = 100;

export async function refreshHistory(fetchPage: FetchPage, known: LoadedRows, need: Need,
  opts: { signal: AbortSignal; onPage?: (loaded: LoadedRows) => void }): Promise<LoadedRows> {
  const { signal, onPage } = opts;
  const limit = need.whole ? wholePages : rowPages;
  const knownIds = new Set(known.rows.map(row => row.id));
  let loaded = emptyHistory;
  let joined = known.rows.length === 0;
  for (let page = 0; page < limit; page++) {
    const { rows: nested, olderCursor } = await fetchPage(loaded.older, signal);
    signal.throwIfAborted();
    const rows = leavesOf(nested);
    loaded = { rows: [...rows, ...loaded.rows], older: olderCursor, history: olderCursor ? 'partial' : 'complete' };
    if (!joined && rows.some(row => knownIds.has(row.id))) {
      // The fetched rows are the truth from their first one on: BB drops rows when a prompt is edited.
      const fetched = new Set(loaded.rows.map(row => row.id));
      const from = rows[0].sourceSeqStart;
      const before = known.rows.filter(row => row.sourceSeqStart <= from && !fetched.has(row.id));
      if (before.length > 0) loaded = { rows: [...before, ...loaded.rows], older: known.older, history: known.history };
      joined = true;
    }
    onPage?.(loaded);
    if (!loaded.older) break;
    if (joined && !need.whole) {
      const ids = new Set(loaded.rows.map(row => row.id));
      if ([...need.rows].every(id => ids.has(id))) break;
    }
  }
  return loaded;
}
