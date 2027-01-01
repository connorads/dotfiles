/**
 * Connects the images, videos and Mermaid diagrams BB draws in a thread to the lightbox. It listens on the
 * document and writes nothing to BB's rows, so a redraw loses nothing. Media in rows the index does not know
 * is reported once the page is quiet.
 */
import { prefersReducedMotion } from '@bb-plugins/chip/motion';
import { canQuickLook, diagramSelector } from './diagram-quicklook.ts';
import { previewOnRest, type HoverPreview } from './hover-preview.ts';
import { dueAt, openGate, stepGate, type GateState } from './idle-gate.ts';
import { viaOf, type Via } from './lightbox-machine.ts';
import { gallery, type MediaItem, type MediaTurn } from './media-index.ts';
import { fileName, sameSource } from './media-sources.ts';

export interface OpenRequest { readonly items: readonly MediaItem[]; readonly index: number; readonly from: Element | null; readonly via: Via }
export interface DecoratorPorts {
  turnOf(rowId: string): MediaTurn | null;
  miss(rowId: string): void;
  open(request: OpenRequest): void;
  /** Whether the main pointer can hover. */
  hasMouse(): boolean;
}

type Found = { readonly rowId: string; readonly element: Element } & (
  | { readonly kind: 'image' | 'video'; readonly src: string }
  | { readonly kind: 'diagram'; readonly ordinal: number });

const rowSelector = '[data-timeline-row-id]';
/** Attachments, and the pictures of an open work row, are buttons that BB opens its own viewer from. */
const buttonSelector = 'button.cursor-zoom-in, button[aria-label^="Open image preview"]';
const mediaSelector = `img[data-markdown-image], ${buttonSelector.split(', ').map(button => `${button} img, ${button} video`).join(', ')}, video[controls], ${diagramSelector}`;
/** Chrome's control bar. A click there is for the player. */
const controlBarPx = 72;

function mediaAt(target: EventTarget | null): Found | null {
  if (!(target instanceof Element) || target.closest('[data-mq-root]')) return null;
  const element = target.closest(mediaSelector) ?? target.closest(buttonSelector)?.querySelector('img, video');
  const row = element?.closest<HTMLElement>(rowSelector);
  const rowId = row?.dataset.timelineRowId;
  if (!element || !row || rowId === undefined) return null;
  if (element instanceof HTMLImageElement) return { kind: 'image', rowId, element, src: element.currentSrc || element.src };
  if (element instanceof HTMLVideoElement) return { kind: 'video', rowId, element, src: element.currentSrc || element.src };
  return { kind: 'diagram', rowId, element, ordinal: [...row.querySelectorAll(`${diagramSelector}, pre code.language-mermaid`)].indexOf(element) };
}

function matches(item: MediaItem, found: Found): boolean {
  if (found.kind === 'diagram') return item.kind === 'diagram' && item.rowId === found.rowId && item.ordinal === found.ordinal;
  return item.kind === found.kind && sameSource(item.src, found.src, location.href);
}

function describe(found: Found): MediaItem {
  const base = { id: `${found.rowId}#page`, rowId: found.rowId, origin: 'inline' } as const;
  if (found.kind === 'diagram') return { ...base, kind: 'diagram', name: 'Diagram', source: '', ordinal: found.ordinal, total: found.ordinal + 1 };
  const label = found.element.getAttribute('alt') || (found.src.startsWith('data:') ? '' : fileName(found.src));
  return { ...base, kind: found.kind, name: label || found.kind, src: found.src };
}

export function decorate(page: Document, ports: DecoratorPorts): () => void {
  const lifetime = new AbortController();
  const listen = { capture: true, signal: lifetime.signal };
  let hoveredDiagram: Found | null = null;
  let preview: { video: Element; hover: HoverPreview } | null = null;

  const open = (found: Found, via: Via) => {
    const turn = ports.turnOf(found.rowId);
    const item = turn?.items.find(candidate => matches(candidate, found));
    if (preview?.video === found.element) {
      preview.hover.keep();
      preview = null;
    }
    ports.open({ ...(turn && item ? gallery(turn, item) : { items: [describe(found)], index: 0 }), from: found.element, via });
  };
  const take = (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
  };

  page.addEventListener('click', event => {
    if (event.button !== 0 || event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const found = mediaAt(event.target);
    if (!found || (event.target instanceof Element && event.target.closest('a'))) return;
    if (found.kind === 'diagram' && page.getSelection()?.isCollapsed === false) return;
    if (found.element.matches('video[controls]') && event.clientY > found.element.getBoundingClientRect().bottom - controlBarPx) return;
    take(event);
    open(found, viaOf(event));
  }, listen);

  page.addEventListener('pointerover', event => {
    const found = event.pointerType === 'touch' || !ports.hasMouse() ? null : mediaAt(event.target);
    hoveredDiagram = found?.kind === 'diagram' ? found : null;
    if (preview?.video === found?.element) return;
    preview?.hover.leave();
    preview = null;
    if (found?.element instanceof HTMLVideoElement && !prefersReducedMotion()) {
      preview = { video: found.element, hover: previewOnRest(found.element) };
    }
  }, listen);
  page.addEventListener('pointermove', () => preview?.hover.move(), { ...listen, passive: true });
  page.documentElement.addEventListener('pointerleave', () => {
    hoveredDiagram = null;
    preview?.hover.leave();
    preview = null;
  }, { signal: lifetime.signal });
  // The user took the player over, so the preview must not stop it.
  page.addEventListener('pointerdown', event => {
    if (preview && event.target === preview.video) preview.hover.keep();
  }, listen);

  page.addEventListener('keydown', event => {
    if (!hoveredDiagram?.element.isConnected || !ports.hasMouse() || !canQuickLook(event)) return;
    take(event);
    open(hoveredDiagram, 'key');
  }, listen);

  /** Media on the page that the index does not have. What leaves the page leaves this too. */
  let missing: ReadonlySet<string> = new Set();
  const report = () => {
    const still = new Set<string>();
    for (const element of page.querySelectorAll(mediaSelector)) {
      const found = mediaAt(element);
      if (!found) continue;
      const key = found.kind === 'diagram' ? `${found.rowId} ${found.ordinal}` : `${found.rowId} ${found.src}`;
      if (still.has(key) || ports.turnOf(found.rowId)?.items.some(item => matches(item, found))) continue;
      still.add(key);
      if (!missing.has(key)) ports.miss(found.rowId);
    }
    missing = still;
  };
  let gate: GateState = openGate;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = () => {
    timer = undefined;
    const wait = (dueAt(gate) ?? 0) - Date.now();
    if (wait > 0) { timer = setTimeout(run, wait); return; }
    gate = stepGate(gate, { type: 'ran' });
    report();
  };
  const observer = new MutationObserver(() => {
    gate = stepGate(gate, { type: 'mutation', now: Date.now() });
    timer ??= setTimeout(run, (dueAt(gate) ?? 0) - Date.now());
  });
  observer.observe(page.body, { childList: true, subtree: true });
  report();

  return () => {
    lifetime.abort();
    observer.disconnect();
    clearTimeout(timer);
    preview?.hover.leave();
    preview = null;
    hoveredDiagram = null;
  };
}
