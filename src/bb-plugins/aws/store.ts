// Shared reactive store for the thread-header chips, the overlay picker and the Alt+W command.
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { PluginRpcClient } from '@get-bb/plugin-sdk/app';
import type { StateView, ThreadView, rpcContract } from './contracts.ts';

export type Rpc = PluginRpcClient<typeof rpcContract>;
export type Anchor = { top: number; right: number; bottom: number; left: number } | null;

/**
 * id: one per opening, so an in-flight save closes only the picker it came from.
 * instant: opened by keyboard, so it appears without an entrance animation.
 * fromChip: opened from the header chip, so focus returns to that chip on close.
 * autoSignIn: start sign-in for the thread's active profile once state loads.
 */
export interface Open {
  id: number;
  threadId: string;
  anchor: Anchor;
  instant: boolean;
  fromChip: boolean;
  autoSignIn?: boolean;
}

/** Formats remaining lifetime until an expiry timestamp, e.g. `<1m`, `14m`, `6h 42m`, `1d 2h`. */
export function formatRemaining(expiresAt: number, now: number): string {
  const ms = expiresAt - now;
  if (ms <= 0) return 'expired';
  if (ms < 60_000) return '<1m';
  const totalMins = Math.floor(ms / 60_000);
  if (totalMins < 60) return `${totalMins}m`;
  const totalHours = Math.floor(totalMins / 60);
  const remMins = totalMins % 60;
  if (totalHours < 24) return remMins > 0 ? `${totalHours}h ${remMins}m` : `${totalHours}h`;
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

/** Ticks every 30s while an expiry countdown is visible so remaining times stay live. */
export function useExpiryClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [active]);
  return active ? now : Date.now();
}

interface Store {
  state: StateView | null;
  stateError: string | null;
  threads: Map<string, ThreadView>;
  threadErrors: Map<string, string>;
  open: Open | null;
}

const empty = (): Store => ({
  state: null,
  stateError: null,
  threads: new Map(),
  threadErrors: new Map(),
  open: null,
});

let store: Store = empty();
const listeners = new Set<() => void>();
const notify = () => { listeners.forEach(listener => listener()); };
const set = (patch: Partial<Store>) => {
  store = { ...store, ...patch };
  notify();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
export const snapshot = () => store;
export const useAws = () => useSyncExternalStore(subscribe, snapshot);

let client: Rpc | null = null;
let stateSeq = 0;
const threadSeqs = new Map<string, number>();
/** Ref-counted threads that currently have a mounted header chip. */
const chipThreads = new Map<string, number>();
let opened = 0;

/** Binds the active RPC client from React context. */
export function setClient(rpc: Rpc) {
  client = rpc;
}

export function resetStore() {
  client = null;
  stateSeq++;
  threadSeqs.clear();
  chipThreads.clear();
  store = empty();
  notify();
}

export function rpc(): Rpc {
  if (!client) throw new Error('AWS plugin is still loading.');
  return client;
}

const describe = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

/** Registers a mounted thread-header chip so realtime and focus refreshes keep it live. */
export function registerChip(threadId: string): () => void {
  chipThreads.set(threadId, (chipThreads.get(threadId) ?? 0) + 1);
  return () => {
    const next = (chipThreads.get(threadId) ?? 1) - 1;
    if (next <= 0) chipThreads.delete(threadId);
    else chipThreads.set(threadId, next);
  };
}

/** Loads the global profile list and auth statuses. Never rejects. */
export async function loadState(): Promise<void> {
  if (!client) return;
  const seq = ++stateSeq;
  try {
    const next = await client.call('state', null);
    if (seq !== stateSeq) return;
    set({ state: next, stateError: null });
  } catch (cause) {
    if (seq !== stateSeq) return;
    set({ stateError: describe(cause) });
  }
}

/** Loads one thread's AWS choice, resolved region and last fetch. Never rejects. */
export async function loadThread(threadId: string): Promise<void> {
  if (!client) return;
  const seq = (threadSeqs.get(threadId) ?? 0) + 1;
  threadSeqs.set(threadId, seq);
  try {
    const next = await client.call('thread', { threadId });
    if (threadSeqs.get(threadId) !== seq) return;
    const threads = new Map(store.threads);
    threads.set(threadId, next);
    const threadErrors = new Map(store.threadErrors);
    threadErrors.delete(threadId);
    set({ threads, threadErrors });
  } catch (cause) {
    if (threadSeqs.get(threadId) !== seq) return;
    const threadErrors = new Map(store.threadErrors);
    threadErrors.set(threadId, describe(cause));
    set({ threadErrors });
  }
}

/** Refreshes the profile list and every mounted chip + open picker thread. */
export async function refreshActive(): Promise<void> {
  if (!client) return;
  const ids = new Set<string>(chipThreads.keys());
  if (store.open) ids.add(store.open.threadId);
  if (ids.size === 0) return;
  await Promise.all([loadState(), ...Array.from(ids, id => loadThread(id))]);
}

/** Refreshes both global state and one thread for the open picker. Never rejects. */
export async function refreshPicker(threadId: string): Promise<void> {
  if (!client) return;
  await Promise.all([loadState(), loadThread(threadId)]);
}

/** Applies a saved choice immediately so the header chip appears or disappears without waiting for realtime. */
export function applyChoice(threadId: string, choice: ThreadView['choice']) {
  const existing = store.threads.get(threadId);
  const profileRegion = choice.profile ? (store.state?.profiles.find(p => p.name === choice.profile)?.region ?? null) : null;
  const threads = new Map(store.threads);
  threads.set(threadId, {
    choice,
    region: choice.region ?? profileRegion,
    lastFetch: existing?.lastFetch ?? null,
  });
  set({ threads });
}

/** The visible header chip for this thread: split panes each mount their own header. */
export function visibleChip(threadId: string): HTMLElement | null {
  const chips = Array.from(document.querySelectorAll<HTMLElement>('[data-aws-chip]'))
    .filter(chip => chip.dataset.awsChip === threadId);
  return chips.find(chip => chip.getClientRects().length > 0) ?? null;
}

function rectOf(element: HTMLElement | null | undefined): Anchor {
  if (!element) return null;
  const box = element.getBoundingClientRect();
  return box.width > 0 || box.height > 0
    ? { top: box.top, right: box.right, bottom: box.bottom, left: box.left }
    : null;
}

function openFor(threadId: string, via: 'pointer' | 'keyboard', from?: HTMLElement, options?: { autoSignIn?: boolean }) {
  const anchor = rectOf(from ?? visibleChip(threadId));
  opened += 1;
  // Clear a previous picker's load error before starting fresh loads.
  const threadErrors = new Map(store.threadErrors);
  threadErrors.delete(threadId);
  set({
    open: {
      id: opened,
      threadId,
      anchor,
      instant: via === 'keyboard',
      fromChip: from !== undefined,
      autoSignIn: options?.autoSignIn,
    },
    stateError: null,
    threadErrors,
  });
  void refreshPicker(threadId);
}

/** Command palette / Alt+W toggle: closes any open picker, else opens for the active thread. */
export function toggleFromCommand(threadId: string | null) {
  if (store.open) { close(); return; }
  if (!threadId) return;
  openFor(threadId, 'keyboard');
}

/** Command palette Sign-in action: opens the picker and starts sign-in for the active profile. */
export function openAndSignIn(threadId: string | null) {
  if (!threadId) return;
  openFor(threadId, 'keyboard', undefined, { autoSignIn: true });
}

/** Header chip click: closes if open for this thread, else opens anchored to this chip. */
export function toggleFromChip(threadId: string, via: 'pointer' | 'keyboard', element: HTMLElement) {
  if (store.open?.threadId === threadId) { close(); return; }
  openFor(threadId, via, element);
}

export function close() {
  const closing = store.open;
  if (!closing) return;
  // Drop in-flight loads started solely by this picker so late responses cannot pollute the next open.
  if (!chipThreads.has(closing.threadId)) {
    threadSeqs.set(closing.threadId, (threadSeqs.get(closing.threadId) ?? 0) + 1);
  }
  if (chipThreads.size === 0) stateSeq++;
  const threadErrors = new Map(store.threadErrors);
  threadErrors.delete(closing.threadId);
  set({ open: null, stateError: null, threadErrors });
}
