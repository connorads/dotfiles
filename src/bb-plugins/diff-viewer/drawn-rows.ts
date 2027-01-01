// BB's diff component documents no row markup. Everything here can find nothing, and callers must cope.
import type { RowLayout } from './src/hunks.ts';

/** The element and every shadow root inside it, where rows can be. */
export const diffRoots = (element: Element): (Element | ShadowRoot)[] =>
  [element, ...Array.from(element.querySelectorAll('*')).flatMap(node => node.shadowRoot ?? [])];

export const isRemovedRow = (row: HTMLElement) => row.dataset.lineType === 'change-deletion' || row.closest('[data-deletions]') !== null;

/** Each row's offset in a unified diff whose long lines wrap, or undefined unless every line is drawn. */
export function measureTops(diff: HTMLElement, { rows }: RowLayout): number[] | undefined {
  const drawn = new Map<string, DOMRect>();
  for (const root of diffRoots(diff)) {
    for (const row of Array.from(root.querySelectorAll<HTMLElement>('[data-line]'))) {
      const key = `${isRemovedRow(row) ? 'old' : 'new'}:${row.dataset.line}`;
      if (!drawn.has(key)) drawn.set(key, row.getBoundingClientRect());
    }
  }
  const base = diff.getBoundingClientRect().top;
  const tops: number[] = [];
  let end = 0;
  for (const { oldLine, newLine } of rows) {
    // A separator fills the space after the row above it.
    if (oldLine === null && newLine === null) { tops.push(end); continue; }
    const box = drawn.get(newLine === null ? `old:${oldLine}` : `new:${newLine}`);
    if (!box) return undefined;
    tops.push(box.top - base);
    end = box.bottom - base;
  }
  return tops;
}
