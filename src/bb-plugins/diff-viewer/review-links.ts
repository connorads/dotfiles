import { anchorSchema, openRequestSchema, reviewSchema, type Anchor, type OpenRequest, type Review } from './contracts.ts';
import type { OpenRequests } from './src/open-requests.ts';
import { panelKey } from './src/place.ts';
export type ReviewLink = OpenRequest;
export const openReviewEvent = 'diff-viewer:open';

const hasControl = (text: string) => Array.from(text).some(char => char < ' ' || char === '\x7f');

/** Query values by name, or null for an unknown or repeated name. A `+` stays a plus, as in `c++`. */
function parameters(search: string): Map<string, string> | null {
  const found = new Map<string, string>();
  for (const part of search.replace(/^\?/, '').split('&')) {
    const split = part.indexOf('=');
    const name = split < 0 ? part : part.slice(0, split);
    if (!['scope', 'file', 'line', 'text'].includes(name) || found.has(name)) return null;
    found.set(name, split < 0 ? '' : decodeURIComponent(part.slice(split + 1)));
  }
  return found;
}

/** The place a link names: null when it names none, undefined when it is malformed. */
function parseAnchor(found: ReadonlyMap<string, string>): Anchor | null | undefined {
  const file = found.get('file'), line = found.get('line'), text = found.get('text');
  if (file === undefined) return line === undefined && text === undefined ? null : undefined;
  if (file.startsWith('/') || file.split('/').includes('..') || hasControl(file)) return undefined;
  if (line !== undefined && !/^\d+$/.test(line)) return undefined;
  return anchorSchema.safeParse({ file, line: line === undefined ? null : Number(line), text: text ?? null }).data;
}

export function parseReviewReference(text: string): Review & { anchor?: Anchor } | null {
  if (!text.startsWith('git-review://')) return null;
  try {
    const url = new URL(text);
    if (!/^host_[a-zA-Z0-9]+$/.test(url.hostname) || url.username || url.password || url.port || url.hash) return null;
    const path = decodeURIComponent(url.pathname);
    if (!path.startsWith('/') || hasControl(path)) return null;
    const found = parameters(url.search);
    const anchor = found && parseAnchor(found);
    if (!found || anchor === undefined) return null;
    const kind = found.get('scope');
    const parsed = reviewSchema.safeParse({ target: { hostId: url.hostname, path }, scope: kind === 'unpushed' ? { kind, commit: null } : { kind } });
    return parsed.success ? { ...parsed.data, ...(anchor ? { anchor } : {}) } : null;
  } catch { return null; }
}

const selector = '[data-timeline-row-id] [data-markdown-preview] code';
const attributes = ['role', 'tabindex', 'title', 'aria-label'] as const;
function target(code: HTMLElement): ReviewLink | null {
  if (!code.matches(selector) || code.closest('pre, a, button, [contenteditable="true"]')) return null;
  const checkout = parseReviewReference(code.textContent?.trim() ?? '');
  const row = code.closest('[data-timeline-row-id]')?.getAttribute('data-timeline-row-id') ?? '';
  const threadId = /^(thr_[a-zA-Z0-9]+):/.exec(row)?.[1];
  return checkout && threadId ? { ...checkout, threadId } : null;
}

export function mountReviewLinks(doc: Document, open: (request: ReviewLink) => void): () => void {
  const owned = new Map<HTMLElement, () => void>();
  const sync = () => {
    const candidates = new Set(Array.from(doc.querySelectorAll<HTMLElement>(selector)).filter(code => target(code)));
    for (const [code, cleanup] of owned) {
      if (!candidates.has(code)) { cleanup(); owned.delete(code); }
    }
    for (const code of candidates) {
      if (owned.has(code) || code.hasAttribute('role') || code.hasAttribute('tabindex')) continue;
      const original = attributes.map(name => [name, code.getAttribute(name)] as const);
      const activate = (event: MouseEvent | KeyboardEvent) => {
        if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
        if ('key' in event && (event.repeat || !['Enter', ' '].includes(event.key))) return;
        if (event.type === 'click' && doc.getSelection()?.toString()) return;
        const request = target(code);
        if (!request) return;
        event.preventDefault(); event.stopPropagation(); open(request);
      };
      code.classList.add('dv-chat-review');
      code.setAttribute('role', 'button'); code.setAttribute('tabindex', '0');
      code.title = 'Open checkout in Diff Viewer'; code.setAttribute('aria-label', code.title);
      code.addEventListener('click', activate); code.addEventListener('keydown', activate);
      owned.set(code, () => {
        code.removeEventListener('click', activate); code.removeEventListener('keydown', activate);
        code.classList.remove('dv-chat-review');
        for (const [name, value] of original) {
          if (value === null) code.removeAttribute(name); else code.setAttribute(name, value);
        }
      });
    }
  };
  const observer = new MutationObserver(sync);
  sync();
  observer.observe(doc.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['data-timeline-row-id'] });
  return () => { observer.disconnect(); for (const cleanup of owned.values()) cleanup(); owned.clear(); };
}

/** One thread's pane, as the place a review can open. */
export interface ReviewPane {
  threadId: string;
  /** A split layout shows the focused pane's side panel only. */
  isFocused: () => boolean;
  openPanel: (review: Review) => boolean;
  ask: OpenRequests['ask'];
}

/** Whether the pane opened the requested review. Null when the request is malformed or for another thread. */
export function openInPane(event: Event, { threadId, isFocused, openPanel, ask }: ReviewPane): boolean | null {
  const parsed = openRequestSchema.safeParse(event instanceof CustomEvent ? event.detail : null);
  if (!parsed.success || parsed.data.threadId !== threadId) return null;
  const { target, scope, anchor = null } = parsed.data;
  if (!isFocused() || !openPanel({ target, scope })) return false;
  event.preventDefault();
  ask(panelKey(threadId, { target, scope }), { scope, anchor });
  return true;
}
