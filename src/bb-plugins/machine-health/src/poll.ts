// One poll that any number of readers share, so the chip and its open dialog
// show the same sample and the dialog opens with the chip's reading.

export type Polled<T> = { value: T | null; error: string | null };
export type Poll<T> = {
  get: () => Polled<T>;
  /** The first reader starts the timer and the last one stops it. Each new reader asks for a fresh reading. */
  subscribe: (listener: () => void) => () => void;
  refresh: () => void;
};
export type Page = {
  isVisible: () => boolean;
  /** Calls `wake` on every tick and on return to visible, until the returned function runs. */
  watch: (wake: () => void) => () => void;
};

const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/** Only the latest request may set the reading, so a slow reply never overwrites a newer one. */
export function createPoll<T>(read: () => Promise<T>, page: Page): Poll<T> {
  let state: Polled<T> = { value: null, error: null };
  let latest = 0;
  let unwatch: (() => void) | null = null;
  const listeners = new Set<() => void>();
  const set = (next: Polled<T>) => { state = next; listeners.forEach(listener => listener()); };
  const refresh = () => {
    if (!page.isVisible()) return;
    const request = ++latest;
    read().then(
      value => { if (request === latest) set({ value, error: null }); },
      cause => { if (request === latest) set({ ...state, error: message(cause) }); });
  };
  return {
    get: () => state,
    refresh,
    subscribe: listener => {
      listeners.add(listener);
      unwatch ??= page.watch(refresh);
      refresh();
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        unwatch?.();
        unwatch = null;
        latest++;
        state = { value: null, error: null };
      };
    },
  };
}

/** One poll per key, shared by its readers and dropped when the last one leaves. */
export function createPolls<T>(page: Page): (key: string, read: () => Promise<T>) => Poll<T> {
  const polls = new Map<string, Poll<T>>();
  return (key, read) => {
    const known = polls.get(key);
    if (known) return known;
    const poll = createPoll(read, page);
    let readers = 0;
    const shared: Poll<T> = {
      ...poll,
      subscribe: listener => {
        readers++;
        // A reader that takes over as the last one leaves holds a dropped poll: put it back for the next reader.
        polls.set(key, shared);
        const leave = poll.subscribe(listener);
        return () => { leave(); if (--readers === 0) polls.delete(key); };
      },
    };
    polls.set(key, shared);
    return shared;
  };
}
