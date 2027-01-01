// Folders that several reads share. A folder that is retired goes once the last read of it ends.
import { rm } from 'node:fs/promises';

const users = new Map<string, number>();
const retired = new Set<string>();
const remove = (folder: string) => rm(folder, { recursive: true, force: true });

/** Keep a folder until the returned release runs. */
export function hold(folder: string): () => Promise<void> {
  users.set(folder, (users.get(folder) ?? 0) + 1);
  return async () => {
    const left = users.get(folder)! - 1;
    if (left > 0) { users.set(folder, left); return; }
    users.delete(folder);
    if (retired.delete(folder)) await remove(folder);
  };
}

/** Remove a folder now, or when its last user releases it. */
export async function retire(folder: string): Promise<void> {
  if (users.has(folder)) retired.add(folder);
  else await remove(folder);
}

/** A retired folder that is wanted again stays. */
export const keep = (folder: string) => { retired.delete(folder); };

const queues = new Map<string, Promise<unknown>>();
/** Run tasks for one key in turn. */
export function serial<T>(key: string, task: () => Promise<T>): Promise<T> {
  const next = (queues.get(key) ?? Promise.resolve()).then(task, task);
  queues.set(key, next);
  const clear = () => { if (queues.get(key) === next) queues.delete(key); };
  next.then(clear, clear);
  return next;
}
