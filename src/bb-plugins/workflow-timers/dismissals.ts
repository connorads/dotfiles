import { z } from 'zod';
import type { Activity } from './activity';
import { failureWindow } from './snapshot';

const storageKey = 'bb-plugin-workflow-timers:dismissed-failures';
const stored = z.record(z.string(), z.number());

/** When each failure was dismissed in this browser, by row ID. */
export type Dismissals = Readonly<Record<string, number>>;

/** Holds the choice for this session when the browser refuses to store it. */
let unsaved: Dismissals | null = null;

/** Other windows write here too, so read it again before each change. */
export function readDismissals(): Dismissals {
  if (unsaved) return unsaved;
  try {
    return stored.catch({}).parse(JSON.parse(localStorage.getItem(storageKey) ?? '{}'));
  } catch {
    return {};
  }
}

export function saveDismissals(dismissals: Dismissals) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(dismissals));
    unsaved = null;
  } catch {
    unsaved = dismissals;
  }
}

/** Every ID a failure has had. Reading the run behind an automation summary gives the same failure a second one. */
const idsOf = ({ id, summaryId }: Activity) => summaryId ? [id, summaryId] : [id];

/**
 * A failure dismissed under one of its IDs is dismissed under all of them.
 * It leaves the activity within the window, and only a call in a long run is still listed after that, so the rest can go.
 * An incomplete reading may have missed it, so nothing goes until a complete one arrives.
 */
export function settleDismissals(dismissals: Dismissals, items: readonly Activity[], { now, complete }: { now: number; complete: boolean }): Dismissals {
  const shared = items.flatMap(item => {
    const ids = idsOf(item);
    const at = ids.map(id => dismissals[id]).find(time => time !== undefined);
    return at === undefined ? [] : ids.map(id => [id, dismissals[id] ?? at] as const);
  });
  const listed = new Set(shared.map(([id]) => id));
  const all = Object.entries({ ...dismissals, ...Object.fromEntries(shared) });
  return Object.fromEntries(all.filter(([id, at]) => !complete || now - at < failureWindow || listed.has(id)));
}

/** Brings back the failures with these row IDs. */
export function withoutDismissed(dismissals: Dismissals, items: readonly Activity[], ids: readonly string[]): Dismissals {
  const restored = new Set(items.filter(({ id }) => ids.includes(id)).flatMap(idsOf));
  return Object.fromEntries(Object.entries(dismissals).filter(([id]) => !restored.has(id)));
}
