import type { PluginRpcContract, StandardSchemaV1 } from '@get-bb/plugin-sdk';
import { isEmptyDraft, isRecord, parseDraft, type Draft } from './prompt-input.ts';

// What the server and the app say to each other.
export const STASH_CHANNEL = 'stash-changed';
export const REFUSED_CHANNEL = 'turn-refused';

export interface StashEntry { id: string; createdAt: number; draft: Draft }
// A prompt reserved for one window while its composer takes it.
export interface StashClaim { claim: string; entry: StashEntry }

export function parseStashEntry(value: unknown): StashEntry | null {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.createdAt !== 'number') return null;
  const draft = parseDraft(value.draft);
  return draft && { id: value.id, createdAt: value.createdAt, draft };
}

function schema<T>(expected: string, parse: (value: unknown) => T | null): StandardSchemaV1<T> {
  return { '~standard': { version: 1, vendor: 'composer-keys', validate: value => {
    const parsed = parse(value);
    return parsed === null ? { issues: [{ message: `Expected ${expected}` }] } : { value: parsed };
  } } };
}

const stashId = schema('a stash entry id', value => isRecord(value) && typeof value.id === 'string' ? { id: value.id } : null);
const empty = schema('an object', value => isRecord(value) ? {} : null);

export const rpcContract = {
  stash_list: {
    input: empty,
    output: schema('stash entries', value => {
      if (!isRecord(value) || !Array.isArray(value.entries)) return null;
      return { entries: value.entries.flatMap(entry => parseStashEntry(entry) ?? []) };
    }),
  },
  stash_push: {
    input: schema('a prompt with some content', value => {
      const draft = isRecord(value) ? parseDraft(value.draft) : null;
      return draft && !isEmptyDraft(draft) ? { draft } : null;
    }),
    output: schema('a stash entry', value => {
      const entry = isRecord(value) ? parseStashEntry(value.entry) : null;
      return entry && { entry };
    }),
  },
  stash_claim: {
    input: stashId,
    // null when the prompt has gone or another window holds it.
    output: schema<{ claimed: StashClaim | null }>('a claimed stash entry or null', value => {
      if (!isRecord(value)) return null;
      if (value.claimed === null) return { claimed: null };
      if (!isRecord(value.claimed) || typeof value.claimed.claim !== 'string') return null;
      const entry = parseStashEntry(value.claimed.entry);
      return entry && { claimed: { claim: value.claimed.claim, entry } };
    }),
  },
  stash_settle: {
    input: schema('a claim and whether its prompt was used', value =>
      isRecord(value) && typeof value.id === 'string' && typeof value.claim === 'string' && typeof value.used === 'boolean'
        ? { id: value.id, claim: value.claim, used: value.used } : null),
    output: empty,
  },
  stash_delete: { input: stashId, output: empty },
} satisfies PluginRpcContract;
