import { draftFromInput, isEmptyDraft, withAttachmentProject, type Draft } from './prompt-input.ts';

// What the prompt lists show, find and select.
const LEAD = 16;
const WINDOW = 90;

export interface Snippet { text: string; match: [from: number, to: number] | null }

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const chars = (text: string) => Array.from(text);
const flat = (text: string) => text.trim().split(/\s+/).join(' ');

// One line of the prompt, centred on the match. Lengths count characters, so an emoji is one.
export function snippet(source: string, query: string): Snippet | null {
  const text = flat(source);
  const needle = flat(query);
  const found = needle === '' ? null : new RegExp(escapeRegExp(needle), 'iu').exec(text);
  if (needle !== '' && !found) return null;
  const all = chars(text);
  const at = found ? chars(text.slice(0, found.index)).length : 0;
  const matched = found ? chars(found[0]).length : 0;
  let start = Math.max(0, at - LEAD);
  if (start > 0) {
    const space = all.indexOf(' ', start);
    if (space !== -1 && space < at) start = space + 1;
  }
  const end = Math.min(all.length, Math.max(start + WINDOW, at + matched + LEAD));
  const before = (start > 0 ? '…' : '') + all.slice(start, at).join('');
  const shown = before + all.slice(at, end).join('') + (end < all.length ? '…' : '');
  return { text: shown, match: found ? [before.length, before.length + found[0].length] : null };
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export function relativeTime(at: number, now: number) {
  const age = now - at;
  if (age < MINUTE) return 'just now';
  if (age < HOUR) return `${Math.floor(age / MINUTE)}m ago`;
  if (age < DAY) return `${Math.floor(age / HOUR)}h ago`;
  if (age < 7 * DAY) return `${Math.floor(age / DAY)}d ago`;
  const date = new Date(at);
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', ...sameYear ? {} : { year: 'numeric' } }).format(date);
}

export interface OutlinePrompt { seq: number; text: string; createdAt: number | null }
export interface OutlineRow { seq: number; createdAt: number | null; snippet: Snippet }

export function outlineRows(prompts: readonly OutlinePrompt[], query: string): OutlineRow[] {
  return prompts.flatMap(({ seq, text, createdAt }) => {
    const found = text.trim() === '' ? null : snippet(text, query);
    return found ? [{ seq, createdAt, snippet: found }] : [];
  }).reverse();
}

export interface HistoryEntry { id: string; createdAt: number; draft: Draft }

export interface HistoryRow { id: string; createdAt: number; projectId: string; input: unknown }

// Newest first, as BB returns them. Prompts that only look alike, such as two mentions with one label, stay apart.
export function historyEntries(rows: readonly HistoryRow[]): HistoryEntry[] {
  const seen = new Set<string>();
  return rows.flatMap(({ id, createdAt, projectId, input }) => {
    const draft = withAttachmentProject(draftFromInput(input), projectId);
    const key = JSON.stringify(draft);
    if (isEmptyDraft(draft) || seen.has(key)) return [];
    seen.add(key);
    return [{ id, createdAt, draft }];
  });
}

export const matchingEntries = (entries: readonly HistoryEntry[], query: string) => entries.flatMap(entry => {
  const found = snippet(entry.draft.text, query);
  return found ? [{ ...entry, snippet: found }] : [];
});

export const activeAfter = (ids: readonly string[], active: string | null) =>
  active !== null && ids.includes(active) ? active : ids[0] ?? null;

export function step(ids: readonly string[], active: string | null, move: number) {
  const at = active === null ? 0 : Math.max(0, ids.indexOf(active));
  return ids[Math.min(Math.max(at + move, 0), ids.length - 1)] ?? null;
}

export const firstLine = (text: string) => text.split(/\r?\n/).find(line => line.trim() !== '')?.trim() ?? '';
export const lineCount = (text: string) => text.split(/\r?\n/).length;
