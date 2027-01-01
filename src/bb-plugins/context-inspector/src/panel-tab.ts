import type { ComponentType } from 'react';

/**
 * The thread's Context tab. BB renders `experimental_tab` and `openTab`, but the pinned SDK types predate both, so
 * each call checks that the running BB has them. Bump the SDK past 0.6.132 to type these and drop the checks.
 */
const contextTab = { id: 'context', context: { kind: 'thread' }, availability: 'action' } as const;
type Method = (...args: unknown[]) => unknown;
const method = (owner: object, name: string): Method | null => {
  const value: unknown = Reflect.get(owner, name);
  return typeof value === 'function' ? (...args) => Reflect.apply(value, owner, args) : null;
};

/** False on a BB without thread tabs. */
export function registerContextTab(app: { slots: object }, component: ComponentType<{ threadId: string }>): boolean {
  const register = method(app.slots, 'experimental_tab');
  register?.({ ...contextTab, title: 'Context', icon: 'Layers', layout: 'flush', component });
  return register !== null;
}
/** Opens or re-selects the Context tab, and returns false when BB declines. Null on a BB that cannot open tabs. */
export function contextTabOpener(panel: object): (() => boolean) | null {
  const open = method(panel, 'openTab');
  return open && (() => open({ tab: contextTab }) === true);
}

const open = new Map<string, number>();
const listeners = new Set<() => void>();
const change = (threadId: string, by: number) => {
  const count = (open.get(threadId) ?? 0) + by;
  if (count > 0) open.set(threadId, count); else open.delete(threadId);
  for (const listener of listeners) listener();
};
/** Which threads show the Context tab now, so another entry point can go there instead of repeating it. */
export const openPanels = {
  track(threadId: string) { change(threadId, 1); return () => change(threadId, -1); },
  has: (threadId: string | null) => threadId !== null && open.has(threadId),
  subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
};
