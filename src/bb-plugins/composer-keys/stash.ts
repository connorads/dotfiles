import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { parseStashEntry, type StashClaim, type StashEntry } from './contracts.ts';
import type { Draft } from './prompt-input.ts';

export const STASH_LIMIT = 100;
// Long enough for a composer to take the prompt, short enough that a lost reply frees it again soon.
export const CLAIM_MS = 15_000;
const PREFIX = 'stash:';
const KEY = /^stash:(\d{15}):(.+)$/;

interface StashRow { key: string; id: string; createdAt: number }
const keyOf = (id: string, createdAt: number) => `${PREFIX}${String(createdAt).padStart(15, '0')}:${id}`;

interface StashOptions { kv: BbPluginApi['storage']['kv']; now: () => number; newId: () => string }

// One stored row per prompt, keyed by time. Changes run one at a time, so two windows cannot
// claim the same prompt. A claimed prompt stays stored until the window that took it says it has it.
export function createStash({ kv, now, newId }: StashOptions) {
  // A restart forgets claims, which frees their prompts early rather than losing them.
  const claims = new Map<string, { claim: string; expiresAt: number }>();
  let queue: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(change: () => Promise<T>): Promise<T> => {
    const result = queue.then(change);
    queue = result.catch(() => undefined);
    return result;
  };

  // Newest first.
  const rows = async (): Promise<StashRow[]> => (await kv.list(PREFIX)).flatMap(key => {
    const [, createdAt, id] = KEY.exec(key) ?? [];
    return createdAt !== undefined && id !== undefined ? [{ key, id, createdAt: Number(createdAt) }] : [];
  }).sort((a, b) => b.createdAt - a.createdAt);
  const read = async ({ key }: StashRow) => parseStashEntry(await kv.get<unknown>(key));

  const remove = async (id: string) => {
    claims.delete(id);
    const row = (await rows()).find(candidate => candidate.id === id);
    if (row) await kv.delete(row.key);
    return row !== undefined;
  };

  return {
    list: async (): Promise<StashEntry[]> => (await Promise.all((await rows()).map(read))).flatMap(entry => entry ?? []),
    push: (draft: Draft) => exclusive(async () => {
      const stored = await rows();
      if (stored.length >= STASH_LIMIT) throw new Error(`The stash is full (${STASH_LIMIT} prompts). Delete one first.`);
      // Two pushes in one millisecond still get distinct, ordered times.
      const entry: StashEntry = { id: newId(), createdAt: Math.max(now(), (stored[0]?.createdAt ?? 0) + 1), draft };
      await kv.set(keyOf(entry.id, entry.createdAt), entry);
      return entry;
    }),
    // null when the prompt has gone or another window holds it.
    claim: (id: string) => exclusive(async (): Promise<StashClaim | null> => {
      if ((claims.get(id)?.expiresAt ?? 0) > now()) return null;
      const row = (await rows()).find(candidate => candidate.id === id);
      const entry = row ? await read(row) : null;
      if (!entry) return null;
      const claim = newId();
      claims.set(id, { claim, expiresAt: now() + CLAIM_MS });
      return { claim, entry };
    }),
    // Ends a claim. `used` removes the prompt. A claim that another window has since replaced changes nothing.
    settle: (id: string, claim: string, used: boolean) => exclusive(async () => {
      if (claims.get(id)?.claim !== claim) return false;
      if (used) return remove(id);
      claims.delete(id);
      return false;
    }),
    remove: (id: string) => exclusive(() => remove(id)),
  };
}
