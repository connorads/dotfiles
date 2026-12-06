export const STYLE_ATTR = 'data-bb-markdown-details-style';

const GLOBAL_STORE_KEY = '__bbMarkdownDetailsStateV1';
const MAX_STORED_ROWS = 300;
const SCROLL_ANCHOR_WINDOW_MS = 180;
const SCROLL_ANCHOR_EPSILON_PX = 0.5;
const USER_SCROLL_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'PageUp',
  'PageDown',
  'Home',
  'End',
  ' ',
]);
const INTERACTIVE_SELECTOR = [
  'a[href]',
  'button',
  'input',
  'select',
  'textarea',
  'label',
  'audio[controls]',
  'video[controls]',
  '[contenteditable]:not([contenteditable="false"])',
  '[tabindex]:not([tabindex="-1"])',
  '[role="button"]',
  '[role="link"]',
  '[role="checkbox"]',
  '[role="switch"]',
  '[role="menuitem"]',
  '[role="tab"]',
  '[role="combobox"]',
  '[role="textbox"]',
].join(', ');

const activeMounts = new WeakMap<Document, () => void>();

export const MARKDOWN_DETAILS_CSS = `
[data-markdown-preview] details {
  --md-table-start-offset: 0px;
  margin-block: 2px 4px;
}

[data-markdown-preview] details[open] {
  margin-block: 2px 12px;
}

[data-markdown-preview] details > summary:first-of-type {
  display: block;
  position: relative;
  list-style: none;
  box-sizing: border-box;
  width: 100%;
  margin-inline: 0;
  padding-block: 4px;
  padding-inline: 20px 8px;
  min-height: 29px;
  border-radius: 6px;
  font-weight: 500;
  line-height: 1.625;
  letter-spacing: -0.005em;
  color: var(--foreground);
  text-wrap-style: pretty;
  cursor: pointer;
  user-select: text;
  touch-action: manipulation;
  transition: background-color 120ms ease;
}

[data-markdown-preview] details > summary:first-of-type::-webkit-details-marker {
  display: none;
}

[data-markdown-preview] details > summary:first-of-type:has(strong) {
  font-weight: 400;
  color: var(--muted-foreground);
}

[data-markdown-preview] details > summary:first-of-type strong {
  font-weight: 600;
  color: var(--foreground);
}

[data-markdown-preview] details > summary:first-of-type::before {
  content: "";
  position: absolute;
  inset-inline-start: 0;
  top: 0.48em;
  width: 16px;
  height: 1.15em;
  background-color: var(--muted-foreground);
  -webkit-mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M4.25 2.75L7.75 6L4.25 9.25'/%3E%3C/svg%3E") center / 12px 12px no-repeat;
  mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M4.25 2.75L7.75 6L4.25 9.25'/%3E%3C/svg%3E") center / 12px 12px no-repeat;
  transition: transform 150ms cubic-bezier(0.2, 0, 0, 1), background-color 120ms ease;
}

[data-markdown-preview] details[open] > summary:first-of-type::before {
  transform: rotate(90deg);
  background-color: var(--foreground);
}

@media (hover: hover) {
  [data-markdown-preview] details > summary:first-of-type:hover {
    background: var(--state-hover, color-mix(in srgb, var(--foreground) 9%, transparent));
  }

  [data-markdown-preview] details > summary:first-of-type:hover::before {
    background-color: var(--foreground);
  }
}

[data-markdown-preview] details > summary:first-of-type:active {
  background: var(--state-active, color-mix(in srgb, var(--foreground) 15%, transparent));
}

[data-markdown-preview] details > summary:first-of-type:focus-visible {
  outline: 2px solid var(--ring, currentColor);
  outline-offset: -1px;
}

[data-markdown-preview] details[open]::details-content {
  display: block;
  margin-inline-start: 8px;
  margin-block-start: 2px;
  padding-block: 0;
  padding-inline: 12px 0;
  border-inline-start: 1px solid color-mix(in srgb, var(--foreground) 26%, transparent);
}

[data-markdown-preview] details > summary:first-of-type + * {
  margin-block-start: 0 !important;
}

[data-markdown-preview] details > :last-child:not(summary) {
  margin-block-end: 0 !important;
}

[data-markdown-preview] details > :last-child:not(summary) > :last-child {
  margin-block-end: 0 !important;
}

/* Keep BB breakout tables aligned inside the disclosure column instead of crossing the rail or clipping right. */
[data-markdown-preview] details div:has(> div > table) {
  width: 100% !important;
  max-width: 100% !important;
  margin-inline: 0 !important;
}

[data-markdown-preview] details details {
  margin-block: 4px 0;
}

[data-markdown-preview] details details[open] {
  margin-block: 4px 0;
}

[data-markdown-preview] details details > summary:first-of-type {
  font-size: 0.96em;
  color: color-mix(in srgb, var(--foreground) 86%, var(--muted-foreground));
}

@supports not selector(details::details-content) {
  [data-markdown-preview] details[open] > :not(summary) {
    margin-inline-start: 20px;
  }
}

@media (pointer: coarse) {
  [data-markdown-preview] details > summary:first-of-type {
    min-height: 44px;
    padding-block: 10px;
  }

  [data-markdown-preview] details > summary:first-of-type::before {
    top: calc(10px + 0.24em);
  }
}

@media (forced-colors: active) {
  [data-markdown-preview] details > summary:first-of-type::before,
  [data-markdown-preview] details[open] > summary:first-of-type::before,
  [data-markdown-preview] details > summary:first-of-type:hover::before {
    forced-color-adjust: none;
    background-color: ButtonText;
  }

  [data-markdown-preview] details[open]::details-content {
    border-inline-start-color: CanvasText;
  }
}

@media (prefers-reduced-motion: reduce) {
  [data-markdown-preview] details > summary:first-of-type,
  [data-markdown-preview] details > summary:first-of-type::before {
    transition: none;
  }
}
`;

export interface DetailsStateStore {
  has(rowId: string): boolean;
  get(rowId: string, itemKey: string): boolean | undefined;
  set(rowId: string, itemKey: string, open: boolean): void;
  size(): number;
  clear(): void;
}

export function createDetailsStateStore(maxRows = MAX_STORED_ROWS): DetailsStateStore {
  const limit = Number.isFinite(maxRows) ? Math.max(1, Math.floor(maxRows)) : MAX_STORED_ROWS;
  const rows = new Map<string, Map<string, boolean>>();

  function touch(rowId: string, create: boolean): Map<string, boolean> | undefined {
    let entry = rows.get(rowId);
    if (entry) {
      rows.delete(rowId);
      rows.set(rowId, entry);
      return entry;
    }
    if (!create) return undefined;
    entry = new Map<string, boolean>();
    rows.set(rowId, entry);
    while (rows.size > limit) {
      const oldest = rows.keys().next().value;
      if (oldest === undefined) break;
      rows.delete(oldest);
    }
    return entry;
  }

  return {
    has(rowId) {
      return rows.has(rowId);
    },
    get(rowId, itemKey) {
      return touch(rowId, false)?.get(itemKey);
    },
    set(rowId, itemKey, open) {
      touch(rowId, true)!.set(itemKey, open);
    },
    size() {
      return rows.size;
    },
    clear() {
      rows.clear();
    },
  };
}

function isValidStore(value: unknown): value is DetailsStateStore {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.has === 'function' &&
    typeof candidate.get === 'function' &&
    typeof candidate.set === 'function' &&
    typeof candidate.size === 'function' &&
    typeof candidate.clear === 'function'
  );
}

function getGlobalStore(): DetailsStateStore {
  const root = globalThis as Record<string, unknown>;
  const existing = root[GLOBAL_STORE_KEY];
  if (isValidStore(existing)) {
    return existing;
  }
  const created = createDetailsStateStore(MAX_STORED_ROWS);
  root[GLOBAL_STORE_KEY] = created;
  return created;
}

function isElementNode(node: unknown): node is Element {
  return Boolean(node && typeof node === 'object' && (node as Node).nodeType === 1);
}

function isDetailsElement(node: unknown): node is HTMLDetailsElement {
  return isElementNode(node) && node.tagName === 'DETAILS';
}

function isFirstSummary(summary: Element, details: HTMLDetailsElement): boolean {
  for (let i = 0; i < details.children.length; i += 1) {
    if (details.children[i].tagName === 'SUMMARY') {
      return details.children[i] === summary;
    }
  }
  return false;
}

function summaryKeyFragment(details: HTMLDetailsElement): string {
  for (let i = 0; i < details.children.length; i += 1) {
    const child = details.children[i];
    if (child.tagName === 'SUMMARY') {
      return (child.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 60).toLowerCase();
    }
  }
  return '';
}

/** Returns all `<details>` owned directly by `row` (excluding nested `[data-timeline-row-id]` rows). */
function ownRowDetails(row: Element): HTMLDetailsElement[] {
  const list = row.querySelectorAll('[data-markdown-preview] details');
  const owned: HTMLDetailsElement[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const el = list[i];
    if (el.closest('[data-timeline-row-id]') === row) {
      owned.push(el as HTMLDetailsElement);
    }
  }
  return owned;
}

/**
 * Resolves a stable key scoped to the nearest `[data-timeline-row-id]` so
 * split settled+streaming previews share one monotonic ordinal sequence while
 * nested timeline rows remain isolated from outer rows.
 */
function resolveDetailsKey(details: HTMLDetailsElement): { rowId: string; itemKey: string } | null {
  if (!details.closest('[data-markdown-preview]')) return null;
  const row = details.closest('[data-timeline-row-id]');
  const rowId = row?.getAttribute('data-timeline-row-id');
  if (!row || !rowId) return null;

  const owned = ownRowDetails(row);
  const ordinal = owned.indexOf(details);
  if (ordinal < 0) return null;

  return { rowId, itemKey: `${ordinal}:${summaryKeyFragment(details)}` };
}

function directSiblingDetails(details: HTMLDetailsElement): HTMLDetailsElement[] {
  const parent = details.parentElement;
  if (!parent) return [details];
  const siblings: HTMLDetailsElement[] = [];
  for (let i = 0; i < parent.children.length; i += 1) {
    const child = parent.children[i];
    if (child.tagName === 'DETAILS') {
      siblings.push(child as HTMLDetailsElement);
    }
  }
  return siblings;
}

function hasNonCollapsedSelection(doc: Document): boolean {
  const sel = doc.getSelection?.();
  return Boolean(sel && !sel.isCollapsed && sel.rangeCount > 0);
}

function hasActiveSelectionIn(doc: Document, container: Element): boolean {
  const sel = doc.getSelection?.();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false;
  try {
    const range = sel.getRangeAt(0);
    return (
      container.contains(range.startContainer) ||
      container.contains(range.endContainer) ||
      range.intersectsNode(container)
    );
  } catch {
    return false;
  }
}

function findPrimarySummaryTarget(target: EventTarget | null): {
  summary: Element;
  details: HTMLDetailsElement;
} | null {
  if (!isElementNode(target)) return null;
  const summary = target.closest('summary');
  if (!summary) return null;
  const interactive = target.closest(INTERACTIVE_SELECTOR);
  if (interactive && summary.contains(interactive)) return null;
  const details = summary.parentElement;
  if (!isDetailsElement(details)) return null;
  if (!isFirstSummary(summary, details)) return null;
  if (!details.closest('[data-markdown-preview]')) return null;
  return { summary, details };
}

function findScrollContainer(details: HTMLDetailsElement): HTMLElement | null {
  const viewport = details.closest('[data-page-scroll-viewport]');
  if (isElementNode(viewport)) {
    return viewport as HTMLElement;
  }

  const preview = details.closest('[data-markdown-preview]');
  const view = details.ownerDocument.defaultView;
  let cur: Element | null = preview?.parentElement ?? details.parentElement;
  while (
    cur &&
    cur !== details.ownerDocument.body &&
    cur !== details.ownerDocument.documentElement
  ) {
    if (view) {
      const style = view.getComputedStyle(cur);
      const overflowY = style.overflowY;
      if (
        (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') &&
        (cur.scrollHeight > cur.clientHeight || style.maxHeight !== 'none')
      ) {
        return cur as HTMLElement;
      }
    }
    cur = cur.parentElement;
  }
  return null;
}

function findDirectScrollChild(scrollEl: HTMLElement, descendant: Element): Element | null {
  let cur: Element | null = descendant;
  while (cur && cur.parentElement !== scrollEl) {
    cur = cur.parentElement;
  }
  return cur;
}

function notifyScrollInputSession(scrollEl: HTMLElement): void {
  const view = scrollEl.ownerDocument.defaultView;
  const WheelCtor = view?.WheelEvent ?? (typeof WheelEvent !== 'undefined' ? WheelEvent : null);
  const event = WheelCtor
    ? new WheelCtor('wheel', { bubbles: false, cancelable: false, deltaY: 0 })
    : new Event('wheel', { bubbles: false, cancelable: false });
  scrollEl.dispatchEvent(event);
}

interface ScrollAnchorHandle {
  restore: () => void;
  stop: () => void;
}

export interface MountOptions {
  signal?: AbortSignal;
  store?: DetailsStateStore;
}

export function mountMarkdownDetails(doc: Document, options: MountOptions = {}): () => void {
  if (options.signal?.aborted) {
    return () => {};
  }

  activeMounts.get(doc)?.();

  const store = options.store ?? getGlobalStore();
  // Tracks programmatic open flips across async HTML <details> toggle events.
  const programmaticOpen = new WeakMap<HTMLDetailsElement, boolean>();
  // Tracks user-initiated interactions so mount-time `<details open>` toggle events never pollute LRU.
  const userInteracted = new WeakSet<HTMLDetailsElement>();
  let activeAnchor: ScrollAnchorHandle | null = null;
  let disposed = false;

  const styleHost = doc.head ?? doc.documentElement;
  const existingStyle = styleHost?.querySelector(`style[${STYLE_ATTR}]`);
  if (existingStyle) existingStyle.remove();

  const style = doc.createElement('style');
  style.setAttribute(STYLE_ATTR, 'true');
  style.textContent = MARKDOWN_DETAILS_CSS;
  styleHost?.appendChild(style);

  const setOpenProgrammatically = (el: HTMLDetailsElement, nextOpen: boolean) => {
    if (el.open === nextOpen) return;
    programmaticOpen.set(el, nextOpen);
    el.open = nextOpen;
  };

  /** Linear O(D) restoration scoped to one timeline row, skipped when row has no stored state. */
  const restoreRow = (row: Element) => {
    const rowId = row.getAttribute('data-timeline-row-id');
    if (!rowId || !store.has(rowId)) return;
    const owned = ownRowDetails(row);
    for (let i = 0; i < owned.length; i += 1) {
      const el = owned[i];
      const itemKey = `${i}:${summaryKeyFragment(el)}`;
      const saved = store.get(rowId, itemKey);
      if (saved !== undefined) {
        setOpenProgrammatically(el, saved);
      }
    }
  };

  const restoreAllRows = () => {
    if (store.size() === 0) return;
    const rows = doc.querySelectorAll('[data-timeline-row-id]');
    for (let i = 0; i < rows.length; i += 1) {
      restoreRow(rows[i]);
    }
  };

  const startScrollAnchor = (
    summary: Element,
    details: HTMLDetailsElement,
  ): ScrollAnchorHandle | null => {
    activeAnchor?.stop();
    activeAnchor = null;

    const scrollEl = findScrollContainer(details);
    if (!scrollEl) return null;

    const targetTop = summary.getBoundingClientRect().top;
    if (!Number.isFinite(targetTop)) return null;

    const win = doc.defaultView ?? globalThis;
    let stopped = false;
    let applying = false;
    let rafId: number | null = null;
    let resizeObserver: ResizeObserver | null = null;

    const restore = () => {
      if (stopped || applying || !summary.isConnected || !scrollEl.isConnected) return;
      const currentTop = summary.getBoundingClientRect().top;
      const delta = currentTop - targetTop;
      if (Math.abs(delta) < SCROLL_ANCHOR_EPSILON_PX) return;

      const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
      const clamped = Math.min(Math.max(0, scrollEl.scrollTop + delta), maxScroll);
      if (Math.abs(clamped - scrollEl.scrollTop) < SCROLL_ANCHOR_EPSILON_PX) return;

      applying = true;
      try {
        // Open BB positionKeeper's input-session window so restoring scrollTop detaches cleanly from bottom.
        notifyScrollInputSession(scrollEl);
        scrollEl.scrollTop = clamped;
      } finally {
        applying = false;
      }
    };

    const onScroll = () => {
      restore();
    };

    const onUserCancel = () => {
      if (applying) return;
      stop();
    };

    const onKeyCancel = (event: KeyboardEvent) => {
      if (applying) return;
      if (!USER_SCROLL_KEYS.has(event.key)) return;
      if (isElementNode(event.target) && summary.contains(event.target)) return;
      stop();
    };

    const timeoutId = win.setTimeout(() => {
      stop();
    }, SCROLL_ANCHOR_WINDOW_MS);

    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (activeAnchor === handle) {
        activeAnchor = null;
      }
      win.clearTimeout(timeoutId);
      if (rafId !== null && typeof win.cancelAnimationFrame === 'function') {
        win.cancelAnimationFrame(rafId);
        rafId = null;
      }
      resizeObserver?.disconnect();
      resizeObserver = null;
      scrollEl.removeEventListener('scroll', onScroll);
      scrollEl.removeEventListener('wheel', onUserCancel, true);
      scrollEl.removeEventListener('pointerdown', onUserCancel, true);
      scrollEl.removeEventListener('touchstart', onUserCancel, true);
      doc.removeEventListener('keydown', onKeyCancel, true);
    };

    const handle: ScrollAnchorHandle = { restore, stop };
    activeAnchor = handle;

    scrollEl.addEventListener('scroll', onScroll, { passive: true });
    scrollEl.addEventListener('wheel', onUserCancel, { passive: true, capture: true });
    scrollEl.addEventListener('pointerdown', onUserCancel, { passive: true, capture: true });
    scrollEl.addEventListener('touchstart', onUserCancel, { passive: true, capture: true });
    doc.addEventListener('keydown', onKeyCancel, true);

    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        restore();
      });
      resizeObserver.observe(details);
      const contentChild = findDirectScrollChild(scrollEl, details);
      if (contentChild && contentChild !== details) {
        resizeObserver.observe(contentChild);
      }
    }

    if (typeof win.requestAnimationFrame === 'function') {
      rafId = win.requestAnimationFrame(() => {
        rafId = null;
        restore();
        if (!stopped && typeof win.requestAnimationFrame === 'function') {
          rafId = win.requestAnimationFrame(() => {
            rafId = null;
            restore();
          });
        }
      });
    }

    return handle;
  };

  const toggleSiblings = (details: HTMLDetailsElement) => {
    const nextOpen = !details.open;
    const siblings = directSiblingDetails(details);
    const row = details.closest('[data-timeline-row-id]');
    const rowId = row?.getAttribute('data-timeline-row-id') ?? null;
    const owned = row && rowId ? ownRowDetails(row) : null;
    const ordinalByEl = owned ? new Map(owned.map((el, i) => [el, i])) : null;

    for (const sibling of siblings) {
      setOpenProgrammatically(sibling, nextOpen);
      if (rowId && ordinalByEl) {
        const ordinal = ordinalByEl.get(sibling);
        if (ordinal !== undefined) {
          store.set(rowId, `${ordinal}:${summaryKeyFragment(sibling)}`, nextOpen);
        }
      }
    }
  };

  const handleMouseDown = (event: MouseEvent) => {
    if (event.defaultPrevented || !event.shiftKey || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const hit = findPrimarySummaryTarget(event.target);
    if (!hit) return;
    // Prevent Shift+Click from extending a prior collapsed caret anchor into a giant text selection.
    if (!hasNonCollapsedSelection(doc)) {
      event.preventDefault();
    }
  };

  const handleClick = (event: MouseEvent) => {
    if (event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;

    const hit = findPrimarySummaryTarget(event.target);
    if (!hit) return;

    // Never toggle when user is dragging or extending an active text selection inside <summary>.
    if (hasActiveSelectionIn(doc, hit.summary)) {
      event.preventDefault();
      return;
    }

    const anchor = startScrollAnchor(hit.summary, hit.details);

    if (event.shiftKey) {
      event.preventDefault();
      toggleSiblings(hit.details);
      anchor?.restore();
      return;
    }

    userInteracted.add(hit.details);
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key !== 'Enter' && event.key !== ' ') return;

    const hit = findPrimarySummaryTarget(event.target);
    if (!hit) return;

    if (event.shiftKey) {
      event.preventDefault();
      if (!event.repeat) {
        const anchor = startScrollAnchor(hit.summary, hit.details);
        toggleSiblings(hit.details);
        anchor?.restore();
      }
      return;
    }

    userInteracted.add(hit.details);
  };

  const handleBeforeMatch = (event: Event) => {
    const target = event.target;
    if (!isElementNode(target)) return;
    const details = target.closest('details');
    if (isDetailsElement(details)) {
      userInteracted.add(details);
    }
  };

  const handleToggle = (event: Event) => {
    const target = event.target;
    if (!isDetailsElement(target)) return;

    const expected = programmaticOpen.get(target);
    if (expected !== undefined && expected === target.open) {
      programmaticOpen.delete(target);
      return;
    }
    programmaticOpen.delete(target);

    // Ignore mount-time `<details open>` toggle events that were never user-initiated.
    if (!userInteracted.has(target)) return;

    const identity = resolveDetailsKey(target);
    if (!identity) return;
    store.set(identity.rowId, identity.itemKey, target.open);
  };

  doc.addEventListener('mousedown', handleMouseDown);
  doc.addEventListener('click', handleClick);
  doc.addEventListener('keydown', handleKeyDown);
  doc.addEventListener('beforematch', handleBeforeMatch, true);
  doc.addEventListener('toggle', handleToggle, true);

  let observer: MutationObserver | null = null;
  const observeRoot = doc.body ?? doc.documentElement;
  if (typeof MutationObserver !== 'undefined' && observeRoot) {
    observer = new MutationObserver(mutations => {
      if (store.size() === 0) return;
      const dirtyRows = new Set<Element>();
      const addIfTracked = (row: Element) => {
        const id = row.getAttribute('data-timeline-row-id');
        if (id && store.has(id)) {
          dirtyRows.add(row);
        }
      };

      for (const mutation of mutations) {
        if (mutation.type === 'attributes') {
          if (isElementNode(mutation.target) && mutation.target.hasAttribute('data-timeline-row-id')) {
            addIfTracked(mutation.target);
          }
          continue;
        }
        if (mutation.addedNodes.length === 0) continue;

        const parentRow = isElementNode(mutation.target)
          ? mutation.target.closest('[data-timeline-row-id]')
          : null;
        const parentRowId = parentRow?.getAttribute('data-timeline-row-id') ?? null;
        const parentTracked = Boolean(parentRow && parentRowId && store.has(parentRowId));

        for (let i = 0; i < mutation.addedNodes.length; i += 1) {
          const node = mutation.addedNodes[i];
          if (!isElementNode(node)) continue;

          if (node.hasAttribute('data-timeline-row-id')) {
            addIfTracked(node);
          }
          if (node.childElementCount > 0) {
            const nestedRows = node.querySelectorAll('[data-timeline-row-id]');
            for (let j = 0; j < nestedRows.length; j += 1) {
              addIfTracked(nestedRows[j]);
            }
          }

          if (
            parentTracked &&
            parentRow &&
            (node.tagName === 'DETAILS' ||
              node.hasAttribute('data-markdown-preview') ||
              (node.childElementCount > 0 && node.querySelector('details') !== null))
          ) {
            dirtyRows.add(parentRow);
          }
        }
      }
      for (const row of dirtyRows) {
        restoreRow(row);
      }
    });
    observer.observe(observeRoot, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-timeline-row-id'],
    });
  }

  restoreAllRows();

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (activeMounts.get(doc) === dispose) {
      activeMounts.delete(doc);
    }
    options.signal?.removeEventListener('abort', dispose);
    doc.removeEventListener('mousedown', handleMouseDown);
    doc.removeEventListener('click', handleClick);
    doc.removeEventListener('keydown', handleKeyDown);
    doc.removeEventListener('beforematch', handleBeforeMatch, true);
    doc.removeEventListener('toggle', handleToggle, true);
    observer?.disconnect();
    observer = null;
    activeAnchor?.stop();
    activeAnchor = null;
    style.remove();
  };

  activeMounts.set(doc, dispose);
  options.signal?.addEventListener('abort', dispose, { once: true });
  return dispose;
}
