/** The media of a thread, grouped by prompt. Pure: BB's timeline rows in, turns out. */
import { scanMessage, type MessageMedia } from './message-media.ts';
import { baseName, fileName, mediaKindOf, resolveAttachment, resolveLink, resolveMedia, storageUrl, workspacePageUrl, type ThreadPlace } from './media-sources.ts';

export type MediaKind = 'image' | 'video' | 'diagram' | 'html';
/** How the media reached the thread. BB draws `attached` and `inline` media itself. */
export type MediaOrigin = 'attached' | 'inline' | 'linked' | 'viewed' | 'generated';
interface MediaBase { readonly id: string; readonly name: string; readonly origin: MediaOrigin; readonly rowId: string }
export type PageSource = { readonly kind: 'url'; readonly url: string } | { readonly kind: 'markup'; readonly markup: string };
export type MediaItem =
  | (MediaBase & { readonly kind: 'image'; readonly src: string })
  | (MediaBase & { readonly kind: 'video'; readonly src: string })
  /** `ordinal` is its place among the `total` diagrams of its message. */
  | (MediaBase & { readonly kind: 'diagram'; readonly source: string; readonly ordinal: number; readonly total: number })
  | (MediaBase & { readonly kind: 'html'; readonly page: PageSource });

export interface MediaTurn {
  readonly key: string;
  /** Counted from the start of the thread. Null until the start is loaded. */
  readonly number: number | null;
  readonly startedAt: number;
  /** The message to jump to. */
  readonly messageSeq: number | null;
  /** The turn's last assistant message. */
  readonly replyId: string | null;
  readonly items: readonly MediaItem[];
}
/** `partial` history stops before the start of the thread. */
export type History = 'partial' | 'complete';

interface RowBase { readonly id: string; readonly turnId: string | null; readonly startedAt: number; readonly sourceSeqStart: number }
interface Attachments { readonly imageUrls: readonly string[]; readonly localImagePaths: readonly string[]; readonly localFilePaths: readonly string[] }
interface MessageRow extends RowBase { readonly kind: 'conversation'; readonly messageSeq: number; readonly text: string; readonly attachments: Attachments | null }
/** The part of BB's timeline rows this index reads. */
export type TimelineRow =
  | (MessageRow & { readonly role: 'user'; readonly turnRequest: { readonly kind: 'message' | 'steer' } })
  | (MessageRow & { readonly role: 'assistant' })
  | (RowBase & { readonly kind: 'work'; readonly workKind: string; readonly status?: string; readonly path?: string | null })
  | (RowBase & { readonly kind: 'turn'; readonly children: readonly TimelineRow[] | null })
  | (RowBase & { readonly kind: 'system' });

export type LeafRow = Exclude<TimelineRow, { kind: 'turn' }>;

/** The rows without the turns that wrap them. BB can split one turn over two pages, so a turn row's ID says little. */
export function leavesOf(rows: readonly TimelineRow[]): LeafRow[] {
  return rows.flatMap(row => (row.kind === 'turn' ? leavesOf(row.children ?? []) : [row]));
}

type Draft = MediaItem extends infer Item ? (Item extends MediaItem ? Omit<Item, 'id' | 'rowId'> : never) : never;

function fromMessage(media: MessageMedia, place: ThreadPlace, ordinal: number, total: number): Draft | null {
  switch (media.kind) {
    case 'image': case 'video': {
      const src = resolveLink(place, media.target);
      return src === null ? null : { kind: media.kind, origin: 'inline', src, name: mediaKindOf(media.target) ? fileName(media.target) : media.name || fileName(media.target) };
    }
    case 'link': {
      const kind = mediaKindOf(media.target);
      const src = kind && resolveLink(place, media.target);
      if (!kind || !src) return null;
      const name = fileName(media.target);
      return kind === 'html' ? { kind, origin: 'linked', name, page: { kind: 'url', url: src } } : { kind, origin: 'linked', name, src };
    }
    case 'diagram':
      return { kind: 'diagram', origin: 'inline', source: media.source, ordinal, total, name: diagramName(media.source) };
    case 'page': {
      const url = media.place === 'thread-storage' ? storageUrl(place, media.file) : workspacePageUrl(place, media.file);
      return url === null ? null : { kind: 'html', origin: 'inline', name: baseName(media.file), page: { kind: 'url', url } };
    }
    case 'markup':
      return { kind: 'html', origin: 'inline', name: media.name || 'Inline page', page: { kind: 'markup', markup: media.markup } };
  }
}

/** The diagram's own title, or its Mermaid type. */
function diagramName(source: string): string {
  const title = /^\s*(?:title|accTitle)\s*:?\s+(.+)$/m.exec(source)?.[1]?.trim();
  const type = /^\s*([a-z][\w-]*)/i.exec(source.replace(/^---\n[\s\S]*?\n---\n/, '').replace(/^\s*%%.*$/gm, ''))?.[1];
  return title || type || 'Diagram';
}

function draftsOf(row: LeafRow, place: ThreadPlace): (Draft | null)[] {
  if (row.kind === 'work') {
    if ((row.workKind !== 'image-view' && row.workKind !== 'image-generation') || row.status !== 'completed' || !row.path) return [];
    const src = resolveMedia(place, row.path);
    return [src === null ? null : { kind: 'image', origin: row.workKind === 'image-view' ? 'viewed' : 'generated', src, name: baseName(row.path) }];
  }
  if (row.kind !== 'conversation') return [];
  const { imageUrls = [], localImagePaths = [], localFilePaths = [] } = row.attachments ?? {};
  const attached = [...imageUrls, ...localImagePaths, ...localFilePaths.filter(path => mediaKindOf(path) === 'video')].map((path): Draft | null => {
    const src = resolveAttachment(place, path);
    const name = path.startsWith('data:') ? 'Attached image' : /^[a-z][a-z\d+.-]*:/i.test(path) ? fileName(path) : baseName(path);
    return src === null ? null : { kind: localFilePaths.includes(path) ? 'video' : 'image', origin: 'attached', src, name };
  });
  if (row.role === 'user') return attached;
  const found = scanMessage(row.text);
  const total = found.filter(media => media.kind === 'diagram').length;
  let diagrams = 0;
  return [...attached, ...found.map(media => fromMessage(media, place, media.kind === 'diagram' ? diagrams++ : 0, total))];
}

export function indexTurns(rows: readonly LeafRow[], place: ThreadPlace, history: History): MediaTurn[] {
  type Open = { -readonly [Key in keyof MediaTurn]: MediaTurn[Key] } & { turnId: string | null; items: MediaItem[] };
  const turns: Open[] = [];
  for (const row of [...rows].sort((a, b) => a.sourceSeqStart - b.sourceSeqStart)) {
    // Setup before the first prompt belongs to no turn, and would count as one.
    if (row.kind === 'system' && row.turnId === null) continue;
    let turn = turns.at(-1);
    const isPrompt = row.kind === 'conversation' && row.role === 'user' && row.turnRequest.kind === 'message';
    const isOtherTurn = row.turnId !== null && turn !== undefined && turn.turnId !== null && row.turnId !== turn.turnId;
    // BB gives a prompt its turn ID once a provider accepts it, so a new prompt can have none.
    if (!turn || isOtherTurn || (isPrompt && (row.turnId === null || row.turnId !== turn.turnId))) {
      turn = { key: row.id, number: null, startedAt: row.startedAt, messageSeq: null, replyId: null, items: [], turnId: row.turnId };
      turns.push(turn);
    }
    turn.turnId ??= row.turnId;
    if (row.kind === 'conversation') {
      turn.messageSeq ??= row.messageSeq;
      if (row.role === 'assistant') turn.replyId = row.id;
    }
    draftsOf(row, place).forEach((draft, index) => {
      if (draft) turn.items.push({ ...draft, id: `${row.id}#${index}`, rowId: row.id });
    });
  }
  return turns.map((turn, index) => ({ key: turn.key, startedAt: turn.startedAt, messageSeq: turn.messageSeq, replyId: turn.replyId, items: turn.items, number: history === 'complete' ? index + 1 : null }));
}

export function assetKey(item: MediaItem): string {
  switch (item.kind) {
    case 'image': case 'video': return `${item.kind} ${item.src}`;
    case 'diagram': return `diagram ${item.source}`;
    case 'html': return `html ${item.page.kind === 'url' ? item.page.url : item.page.markup}`;
  }
}

/** Agents look at one screenshot many times. Its file holds one picture, so the repeats add nothing. */
export function collapseDuplicates(items: readonly MediaItem[]): { unique: readonly MediaItem[]; duplicates: number } {
  const seen = new Map<string, MediaItem>();
  for (const item of items) if (!seen.has(assetKey(item))) seen.set(assetKey(item), item);
  return { unique: [...seen.values()], duplicates: items.length - seen.size };
}

/** What the agent looked at, made or linked, without what BB already draws in the turn. */
export function quietMedia(items: readonly MediaItem[]): MediaItem[] {
  const isDrawn = (item: MediaItem) => item.origin === 'attached' || item.origin === 'inline';
  const drawn = new Set(items.filter(isDrawn).map(assetKey));
  return items.filter(item => !isDrawn(item) && !drawn.has(assetKey(item)));
}

/** Opens an item among its turn's assets. A collapsed repeat opens the one that stands for it. */
export function gallery(turn: MediaTurn, item: MediaItem): { items: readonly MediaItem[]; index: number } {
  const items = collapseDuplicates(turn.items).unique;
  return { items, index: Math.max(0, items.findIndex(other => assetKey(other) === assetKey(item))) };
}
