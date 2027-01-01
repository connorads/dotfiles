/** Text kept by name. Browser storage can be blocked or full; then values last as long as the panel. */
export interface Store { get(key: string): string | null; set(key: string, value: string): void }

export const browserStore = (storage: () => Storage): Store => ({
  get(key) { try { return storage().getItem(key); } catch { return null; } },
  set(key, value) { try { storage().setItem(key, value); } catch { /* blocked or full */ } },
});

export interface Stores { /** Outlives the page: the chosen view. */ lasting: Store; /** Outlives a reload: the reader's place. */ session: Store }
export const browserStores: Stores = { lasting: browserStore(() => localStorage), session: browserStore(() => sessionStorage) };
