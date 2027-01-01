import type { ComposerAttachment, ComposerDraftSnapshot, ComposerMention } from '@get-bb/plugin-sdk/app';
import type { Span } from './mention-mapping.ts';

// Reads prompts and stored drafts, which arrive as unchecked JSON, into the composer's draft form.
export type Draft = ComposerDraftSnapshot;

export type Json = Record<string, unknown>;
export const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
export const isAgentOnly = (item: Json) => item.visibility === 'agent-only';

const oneOf = <const T extends string>(value: unknown, allowed: readonly T[]): T | null => allowed.find(option => option === value) ?? null;

type Distribute<T> = T extends unknown ? Omit<T, 'from' | 'to'> : never;
type MentionResource = Distribute<ComposerMention>;

// `itemId` is how sent prompts store a plugin mention. Drafts store its two halves.
function parsePluginResource(value: Json, label: string): MentionResource | null {
  const { pluginId, itemId, icon } = value;
  if (typeof pluginId !== 'string') return null;
  const shared = { kind: 'plugin' as const, pluginId, label, ...typeof icon === 'string' || icon === null ? { icon } : {} };
  if (typeof itemId === 'string') {
    const split = itemId.indexOf(':');
    return split < 1 ? { ...shared, provider: pluginId, id: itemId }
      : { ...shared, provider: itemId.slice(0, split), id: itemId.slice(split + 1) };
  }
  return typeof value.provider === 'string' && typeof value.id === 'string' ? { ...shared, provider: value.provider, id: value.id } : null;
}

function parseResource(value: unknown): MentionResource | null {
  if (!isRecord(value) || typeof value.label !== 'string') return null;
  const { label, projectId, path } = value;
  switch (value.kind) {
    case 'thread':
      return typeof value.threadId === 'string'
        ? { kind: 'thread', threadId: value.threadId, label, ...typeof projectId === 'string' ? { projectId } : {} } : null;
    case 'project': return typeof projectId === 'string' ? { kind: 'project', projectId, label } : null;
    case 'section': return typeof value.sectionId === 'string' ? { kind: 'section', sectionId: value.sectionId, label } : null;
    case 'attachment': return typeof path === 'string' ? { kind: 'attachment', path, label } : null;
    case 'path': {
      const source = oneOf(value.source, ['thread-storage', 'workspace']);
      const entryKind = oneOf(value.entryKind, ['directory', 'file']);
      return typeof path === 'string' && source && entryKind ? { kind: 'path', path, source, entryKind, label } : null;
    }
    case 'command': {
      const trigger = oneOf(value.trigger, ['$', '/']);
      const source = oneOf(value.source, ['command', 'skill']);
      const origin = oneOf(value.origin, ['builtin', 'project', 'user']);
      const { name, argumentHint } = value;
      return typeof name === 'string' && trigger && source && origin
        ? { kind: 'command', name, trigger, source, origin, argumentHint: typeof argumentHint === 'string' ? argumentHint : null, label } : null;
    }
    case 'plugin': return parsePluginResource(value, label);
    default: return null;
  }
}

function validRange(from: unknown, to: unknown, length: number): { from: number; to: number } | null {
  return Number.isInteger(from) && Number.isInteger(to) && Number(from) >= 0 && Number(from) < Number(to) && Number(to) <= length
    ? { from: Number(from), to: Number(to) } : null;
}

// BB refuses a draft whose mentions overlap.
function ordered(mentions: ComposerMention[]) {
  let end = 0;
  return mentions.sort((a, b) => a.from - b.from).filter(mention => {
    if (mention.from < end) return false;
    end = mention.to;
    return true;
  });
}

function parseAttachment(value: unknown): ComposerAttachment | null {
  if (!isRecord(value) || typeof value.path !== 'string') return null;
  const type = oneOf(value.type, ['localFile', 'localImage']);
  if (!type) return null;
  const { path, name, mimeType, sizeBytes, hostId, sourceProjectId } = value;
  return {
    type, path, name: typeof name === 'string' ? name : path.split('/').at(-1) || path,
    ...typeof mimeType === 'string' ? { mimeType } : {},
    ...typeof sizeBytes === 'number' ? { sizeBytes } : {},
    ...typeof hostId === 'string' ? { hostId } : typeof sourceProjectId === 'string' ? { sourceProjectId } : {},
  };
}

const list = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : [];
const present = <T>(value: T | null): T[] => value === null ? [] : [value];

export interface TextMention extends Span { [key: string]: unknown }

const visibleItems = (input: unknown) => list(input).filter(isRecord).filter(item => !isAgentOnly(item));

// The text the user saw. Blocks become paragraphs, with mention ranges into the joined text.
export function visibleText(input: unknown): { text: string; mentions: TextMention[] } {
  let text: string | null = null;
  const mentions: TextMention[] = [];
  for (const item of visibleItems(input)) {
    if (item.type !== 'text' || typeof item.text !== 'string') continue;
    const before: string = text === null ? '' : `${text}\n\n`;
    text = before + item.text;
    for (const mention of list(item.mentions)) {
      const range = isRecord(mention) && validRange(mention.start, mention.end, item.text.length);
      if (range) mentions.push({ ...mention, start: range.from + before.length, end: range.to + before.length });
    }
  }
  return { text: text ?? '', mentions };
}

export function draftFromInput(input: unknown): Draft {
  const { text, mentions } = visibleText(input);
  return {
    text,
    mentions: ordered(mentions.flatMap(({ start, end, resource }): ComposerMention[] => {
      const parsed = parseResource(resource);
      return parsed ? [{ ...parsed, from: start, to: end }] : [];
    })),
    attachments: visibleItems(input).flatMap(item => present(parseAttachment(item))),
  };
}

export function parseDraft(value: unknown): Draft | null {
  if (!isRecord(value) || typeof value.text !== 'string' || !Array.isArray(value.mentions) || !Array.isArray(value.attachments)) return null;
  const { text } = value;
  const mentions = value.mentions.flatMap((mention): ComposerMention[] => {
    if (!isRecord(mention)) return [];
    const range = validRange(mention.from, mention.to, text.length);
    const resource = parseResource(mention);
    return range && resource ? [{ ...resource, ...range }] : [];
  });
  return { text, mentions: ordered(mentions), attachments: value.attachments.flatMap(item => present(parseAttachment(item))) };
}

export const isEmptyDraft = (draft: Draft) => draft.text.trim() === '' && draft.mentions.length === 0 && draft.attachments.length === 0;

// An uploaded file's path is relative to its project, and BB names no owner for the composer's own project.
const ownerOf = ({ hostId, sourceProjectId, path }: ComposerAttachment, projectId: string | null) =>
  hostId ?? sourceProjectId ?? (path.startsWith('/') ? null : projectId);

// `projectId` is the composer's. BB finds an attachment by its path alone, so a draft cannot
// hold two different files that share one. Throws rather than dropping either.
export function mergeAttachments(current: readonly ComposerAttachment[], added: readonly ComposerAttachment[], projectId: string | null) {
  const extra = added.filter(item => {
    const twin = current.find(candidate => candidate.path === item.path);
    if (twin && ownerOf(twin, projectId) !== ownerOf(item, projectId)) {
      throw new Error(`Both prompts attach a different ${item.name}. Remove it from the composer first.`);
    }
    return !twin;
  });
  return [...current, ...extra];
}

// Adds a draft below the current one, as its own paragraph.
export function appendDraft(current: Draft, added: Draft, projectId: string | null): Draft {
  if (isEmptyDraft(current)) return added;
  const base = current.text.trim() === '' || added.text === '' ? current.text : `${current.text}\n\n`;
  return {
    text: base + added.text,
    mentions: [...current.mentions, ...added.mentions.map(mention => ({ ...mention, from: mention.from + base.length, to: mention.to + base.length }))],
    attachments: mergeAttachments(current.attachments, added.attachments, projectId),
  };
}

// Names the project of each uploaded file, so another project's composer can find it.
export function withAttachmentProject(draft: Draft, projectId: string | null): Draft {
  if (projectId === null) return draft;
  return { ...draft, attachments: draft.attachments.map(item =>
    item.hostId !== undefined || item.sourceProjectId !== undefined || item.path.startsWith('/') ? item : { ...item, sourceProjectId: projectId }) };
}

// BB hands out the same draft as different objects, so identity cannot tell whether it changed.
export const sameText = (a: Draft, b: Draft) => a.text === b.text && JSON.stringify(a.mentions) === JSON.stringify(b.mentions);
export const sameDraft = (a: Draft, b: Draft) => sameText(a, b) && JSON.stringify(a.attachments) === JSON.stringify(b.attachments);
