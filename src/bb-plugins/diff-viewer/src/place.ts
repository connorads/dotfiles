// Where the reader was in one panel: scroll position, collapse choices and scope. Kept for a page
// reload, and written only after the reader has paused.
import { z } from 'zod';
import { scopeSchema, type Review } from '../contracts.ts';

/** How long a place holds still before it is written. */
export const settleMs = 3_000;
/** A place that keeps moving is written at least this often. */
export const maxWaitMs = 6_000;
/** The most recent collapse choices kept, so a long session cannot fill the storage. */
export const collapsedLimit = 200;

const placeSchema = z.object({
  scope: z.enum(scopeSchema.options.map(option => option.shape.kind.value)),
  collapsed: z.array(z.tuple([z.string(), z.boolean()])),
  /** Pixels below the top of a file's card, or below the top of the scroll when `path` is null. */
  at: z.object({ path: z.string().nullable(), offset: z.number() }).nullable(),
});
export type Place = z.infer<typeof placeSchema>;

/** Names one panel tab: BB keeps one for a thread's own checkout, and one for each checkout and comparison opened from a link. */
export const panelKey = (threadId: string, review: Review | null) =>
  `bb-diff-viewer:place:${JSON.stringify(review ? [threadId, review.target.hostId, review.target.path, review.scope] : [threadId])}`;

export function parsePlace(text: string | null): Place | null {
  if (!text) return null;
  try {
    const parsed = placeSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}

export interface PlaceKeeper { touch(): void; flush(): void; dispose(): void }

/** `read` runs only when a write is due, so noticing a scroll costs no layout read. */
export function createPlaceKeeper({ read, write, now, schedule }: {
  read: () => Place;
  write: (place: Place) => void;
  now: () => number;
  /** Runs a callback after a delay. Returns its cancellation. */
  schedule: (run: () => void, delayMs: number) => () => void;
}): PlaceKeeper {
  let waiting: { since: number; cancel: () => void } | null = null;
  let written: string | null = null;
  let disposed = false;
  const flush = () => {
    if (!waiting) return;
    waiting.cancel();
    waiting = null;
    const place = read();
    const text = JSON.stringify(place);
    if (text === written) return;
    written = text;
    write(place);
  };
  return {
    touch() {
      if (disposed) return;
      waiting?.cancel();
      const since = waiting?.since ?? now();
      waiting = { since, cancel: schedule(flush, Math.max(0, Math.min(settleMs, since + maxWaitMs - now()))) };
    },
    flush,
    dispose() { flush(); disposed = true; },
  };
}
