import type { QuoteOffer } from './machine.ts';
import { makeQuoteText } from './quote.ts';
import type { Box } from './place.ts';

/** Set to a note's absolute path on the element that holds its text. An embedded note's body sits inside its host's. */
const SOURCE_ATTR = 'data-obs-source';

/** Whether a range holds text past the end of `element`. A triple-click ends at the start of the next block, holding none. */
function reachesPast(range: Range, element: Element): boolean {
  const rest = range.cloneRange();
  rest.setStartAfter(element);
  return rest.toString().trim() !== '';
}

/** Whether a range that starts before `element` holds any of its text. */
function reachesInto(range: Range, element: Element): boolean {
  if (!range.intersectsNode(element)) return false;
  const inside = range.cloneRange();
  inside.setStartBefore(element);
  if (inside.comparePoint(element, element.childNodes.length) === 0) inside.setEndAfter(element);
  return inside.toString().trim() !== '';
}

/** The one note a range takes its text from, or null when it spans two. */
function sourceOf(range: Range): string | null {
  const { startContainer } = range;
  const start = startContainer instanceof Element ? startContainer : startContainer.parentElement;
  const owner = start?.closest(`[${SOURCE_ATTR}]`);
  if (!owner || reachesPast(range, owner)) return null;
  const embeds = Array.from(owner.querySelectorAll(`[${SOURCE_ATTR}]`));
  return embeds.some(embed => reachesInto(range, embed)) ? null : owner.getAttribute(SOURCE_ATTR);
}

/** The child indexes from `root` down to `node`, which survive a re-render that draws the same note. */
function pathWithin(root: Node, node: Node): string {
  const path: number[] = [];
  for (let at: Node | null = node; at && at !== root; at = at.parentNode) {
    path.unshift(at.parentNode ? Array.prototype.indexOf.call(at.parentNode.childNodes, at) : 0);
  }
  return path.join('.');
}

/** The selected range if it starts in `article`, else null. */
export function selectedRange(article: Element): Range | null {
  const selection = article.ownerDocument.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  return article.contains(range.startContainer) ? range : null;
}

export function readOffer(article: Element): QuoteOffer | null {
  const selection = article.ownerDocument.getSelection();
  const range = selectedRange(article);
  if (!selection || !range) return null;

  const source = sourceOf(range);
  const quote = makeQuoteText(selection.toString());
  if (!source || !quote.text) return null;
  const start = `${pathWithin(article, range.startContainer)}:${range.startOffset}`;
  const end = `${pathWithin(article, range.endContainer)}:${range.endOffset}`;
  return {
    ...quote,
    source,
    ident: `${start}-${end} ${quote.text}`,
    backward: selection.anchorNode !== range.startContainer || selection.anchorOffset !== range.startOffset,
  };
}

function intersect(a: Box, b: Box): Box {
  return {
    left: Math.max(a.left, b.left),
    right: Math.min(a.right, b.right),
    top: Math.max(a.top, b.top),
    bottom: Math.min(a.bottom, b.bottom),
  };
}

/** The part of the window that shows `root`, inside the element that scrolls it. */
export function visibleBounds(root: Element): Box {
  const view = root.ownerDocument.defaultView;
  const screen = { left: 0, top: 0, right: view?.innerWidth ?? 0, bottom: view?.innerHeight ?? 0 };
  for (let at = root.parentElement; at && view; at = at.parentElement) {
    if (/auto|scroll|overlay/.test(view.getComputedStyle(at).overflowY)) {
      return intersect(screen, at.getBoundingClientRect());
    }
  }
  return screen;
}

/** The box around a range. The sides follow only the lines on screen. */
export function rangeBounds(range: Range, view: Box): Box {
  const whole = range.getBoundingClientRect();
  const onScreen = Array.from(range.getClientRects()).filter(rect => rect.bottom > view.top && rect.top < view.bottom);
  const lines = onScreen.length > 0 ? onScreen : [whole];
  return {
    top: whole.top,
    bottom: whole.bottom,
    left: Math.min(...lines.map(rect => rect.left)),
    right: Math.max(...lines.map(rect => rect.right)),
  };
}
