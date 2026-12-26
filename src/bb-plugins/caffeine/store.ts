// One module store shared by every header chip, the overlay and the command.
// The view arrives over realtime; the overlay holds the rpc client so the
// command, which runs outside React, can open the popover with fresh state.
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { PluginRpcClient } from '@get-bb/plugin-sdk/app';
import type { rpcContract } from './contracts.ts';
import type { ActionResult, CaffeineView } from './src/domain.ts';

export type Rpc = PluginRpcClient<typeof rpcContract>;
export type Anchor = { top: number; right: number; bottom: number; left: number } | null;
/**
 * id: one per opening, so an action closes only the popover it came from. instant: opened by keyboard, so it appears without an entrance.
 * fromChip: the chip opened it, so focus goes back to the chip on close; otherwise to wherever it was, such as the composer.
 */
export type Open = { id: number; anchor: Anchor; instant: boolean; fromChip: boolean } | null;
/** doing: the status line while it runs ("Extending"). failed: names it in a failure read later ("Extend"). */
export interface ActionLabel { doing: string; failed: string }
/** missed: it failed while no popover was open, so the reader needs to know what failed and when. */
export interface ActionError { reason: string; label: ActionLabel; at: number; missed: boolean }

/**
 * readError: why the last state read failed, shown while there is no view to show instead.
 * pending and actionError live here, not in a popover, because an action outlives the popover that started it.
 */
interface State { view: CaffeineView | null; open: Open; readError: string | null; pending: ActionLabel | null; actionError: ActionError | null }
let state: State = { view: null, open: null, readError: null, pending: null, actionError: null };
const listeners = new Set<() => void>();
const set = (patch: Partial<State>) => { state = { ...state, ...patch }; listeners.forEach(listener => listener()); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const snapshot = () => state;
export const useCaffeine = () => useSyncExternalStore(subscribe, snapshot);

let client: Rpc | null = null;
export function setClient(rpc: Rpc) { client = rpc; }
export function rpc(): Rpc {
  if (!client) throw new Error('Caffeine is still loading.');
  return client;
}

export const message = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

/** A failed read keeps the last view; the next signal, refocus or open corrects it. */
export async function refresh() {
  if (state.readError) set({ readError: null });
  try { set({ view: await rpc().call('state', {}), readError: null }); } catch (cause) { set({ readError: message(cause) }); }
}
export function receiveView(payload: unknown) { set({ view: payload as CaffeineView, readError: null }); }

const chipSelector = '[data-caffeine-chip]';
/** The chip the user can see: split panes each mount one. */
export function visibleChip(): HTMLElement | null {
  return Array.from(document.querySelectorAll<HTMLElement>(chipSelector)).find(chip => chip.getClientRects().length > 0) ?? null;
}

let opened = 0;
export function toggle(via: 'pointer' | 'keyboard', from?: HTMLElement) {
  if (state.open) { close(); return; }
  const box = (from ?? visibleChip())?.getBoundingClientRect();
  opened += 1;
  set({ open: { id: opened, anchor: box ? { top: box.top, right: box.right, bottom: box.bottom, left: box.left } : null, instant: via === 'keyboard', fromChip: from !== undefined } });
  void refresh();
}
/** An action error has been on screen once it reaches a close, so it goes with the popover. */
export function close() { set({ open: null, actionError: null }); }
export function dismissError() { if (state.actionError) set({ actionError: null }); }

/**
 * How long an action may run before the popover stops waiting for it. Longer than the server's slowest
 * bounded action, Turn off: a 20 s state read, then a 60 s host write. So it fires only when no answer
 * is coming, such as a dropped connection.
 */
export const ACTION_TIMEOUT_MS = 90_000;
class NoAnswer extends Error {}

/**
 * Runs one host action at a time, across every popover. Success closes the popover it came from
 * when closeOnSuccess, and leaves a popover opened since alone. A failure shows in the open popover,
 * or in the next one to open. An action with no answer by ACTION_TIMEOUT_MS fails, frees the popover
 * for the next action and reads the state again. Resolves true on success.
 */
export async function act(label: ActionLabel, call: () => Promise<ActionResult>, closeOnSuccess = true): Promise<boolean> {
  if (state.pending) return false;
  const from = state.open?.id;
  set({ pending: label, actionError: null });
  const fail = (reason: string) => set({ actionError: { reason, label, at: Date.now(), missed: state.open === null } });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new NoAnswer(`no answer after ${ACTION_TIMEOUT_MS / 1000} s. It may still have worked: check the state above before trying again.`)), ACTION_TIMEOUT_MS);
  });
  try {
    const result = await Promise.race([call(), timeout]);
    if (!result.ok) fail(result.reason);
    else if (closeOnSuccess && from !== undefined && state.open?.id === from) close();
    return result.ok;
  } catch (cause) {
    fail(message(cause));
    if (cause instanceof NoAnswer) void refresh();
    return false;
  } finally {
    clearTimeout(timer);
    set({ pending: null });
  }
}

export function useNow(intervalMs: number, active = true) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs, active]);
  return now;
}

/** Adaptive clock: sleeps until the next display change so idle screens do not re-render every second. */
export function useClock(nextDelay: (now: number) => number | null, refreshKey?: unknown) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { setNow(Date.now()); }, [refreshKey]);
  const delay = nextDelay(now);
  useEffect(() => {
    if (delay === null) return;
    const id = setTimeout(() => setNow(Date.now()), delay);
    return () => clearTimeout(id);
  }, [delay, now]);
  return now;
}
