export type MessageTime = { id: string; timestamp: number; role: 'user' | 'assistant'; previousTimestamp?: number | null };

let times = new Map<string, MessageTime>();
let wanted = new Set<string>();
const wantedCounts = new Map<string, number>();
const updates = new Set<() => void>();
const requests = new Set<() => void>();
export const getTimes = () => times;
export const getWanted = () => wanted;
export function setTimes(values: readonly MessageTime[]) {
  times = new Map(values.map(value => [value.id, value]));
  for (const listener of updates) listener();
}
export function setWanted(ids: Set<string>) {
  wantedCounts.clear();
  if (ids.size === wanted.size && [...ids].every(id => wanted.has(id))) return;
  wanted = ids;
  for (const listener of requests) listener();
}
export function wantRow(id: string) {
  const next = (wantedCounts.get(id) ?? 0) + 1;
  wantedCounts.set(id, next);
  if (next === 1 && !wanted.has(id)) {
    wanted = new Set(wanted);
    wanted.add(id);
    for (const listener of requests) listener();
  }
  return () => {
    const remaining = (wantedCounts.get(id) ?? 0) - 1;
    if (remaining > 0) {
      wantedCounts.set(id, remaining);
      return;
    }
    wantedCounts.delete(id);
    if (wanted.has(id)) {
      wanted = new Set(wanted);
      wanted.delete(id);
      for (const listener of requests) listener();
    }
  };
}
export function onTimes(listener: () => void) {
  updates.add(listener);
  return () => { updates.delete(listener); };
}
export function onWanted(listener: () => void) {
  requests.add(listener);
  return () => { requests.delete(listener); };
}
