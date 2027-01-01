// Hands each accepted open to the panel tab it opens or reuses. BB reuses a tab whose parameters
// match and tells it nothing, and opens another tab for each distinct set of parameters, so a
// linked place travels here instead.
import type { Anchor, Scope } from '../contracts.ts';

export interface Opening { scope: Scope; anchor: Anchor | null }
export interface OpenRequests {
  ask(panel: string, opening: Opening): void;
  /** What a panel that is not listening yet was opened for. */
  waiting(panel: string): Opening | null;
  /** Take the opening that waits, if any, and every later one. */
  listen(panel: string, receive: (opening: Opening) => void): () => void;
}

export function createOpenRequests(): OpenRequests {
  const waiting = new Map<string, Opening>();
  const listeners = new Map<string, Set<(opening: Opening) => void>>();
  return {
    ask(panel, opening) {
      const open = listeners.get(panel);
      if (open) for (const receive of open) receive(opening);
      else waiting.set(panel, opening);
    },
    waiting: panel => waiting.get(panel) ?? null,
    listen(panel, receive) {
      const open = listeners.get(panel) ?? new Set();
      listeners.set(panel, open.add(receive));
      const first = waiting.get(panel);
      waiting.delete(panel);
      if (first) receive(first);
      return () => { open.delete(receive); if (open.size === 0) listeners.delete(panel); };
    },
  };
}
