import type { OpenRequest } from './decorator.ts';

/** The one open lightbox. The page's scripts and views open it, and the overlay shows it. */
export function createLightboxStore() {
  let current: OpenRequest | null = null;
  const listeners = new Set<() => void>();
  const set = (next: OpenRequest | null) => {
    current = next;
    listeners.forEach(listener => listener());
  };
  return {
    get: () => current,
    open: (request: OpenRequest) => set(request),
    clear: () => set(null),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
export type LightboxStore = ReturnType<typeof createLightboxStore>;
