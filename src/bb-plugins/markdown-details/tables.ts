import { isNumericColumn, isShortHeader, unitGaps } from './table-format.ts';

export const TABLE_STYLE_ATTR = 'data-bb-markdown-tables-style';

const PREVIEW_ATTR = 'data-markdown-preview';
/** Set on a table by another plugin that draws Markdown itself. */
const OPT_IN_ATTR = 'data-bb-md-table';
const TABLE_SELECTOR = `[${PREVIEW_ATTR}] table, table[${OPT_IN_ATTR}]`;
const NUMERIC_ATTR = 'data-bb-md-numeric';
const SHORT_HEADER_ATTR = 'data-bb-md-short-header';
const VERBATIM_SELECTOR = 'a, code, pre, kbd, samp, button, textarea, [contenteditable]';

// BB sets an author's `:---` alignment as an inline style, which wins over this sheet. An `align` attribute would not.
const TABLE_CSS = `
:is([${PREVIEW_ATTR}], [${OPT_IN_ATTR}]) :is(th, td)[${NUMERIC_ATTR}] {
  font-variant-numeric: tabular-nums;
}

:is([${PREVIEW_ATTR}], [${OPT_IN_ATTR}]) :is(th, td)[${NUMERIC_ATTR}]:not([align], :is(thead, tbody, tfoot, tr)[align] *) {
  text-align: right;
}

:is([${PREVIEW_ATTR}], [${OPT_IN_ATTR}]) th[${SHORT_HEADER_ATTR}] {
  white-space: nowrap;
}
`;

const SHOW_TEXT = 4;
const NO_BREAK_SPACE = '\u00A0';

function numericColumns(table: HTMLTableElement): ReadonlySet<number> {
  const rows = Array.from(table.rows);
  // `rowspan="0"` also merges, down to the last row.
  const hasMergedCells = rows.some(row => Array.from(row.cells).some(cell => cell.colSpan !== 1 || cell.rowSpan !== 1));
  if (hasMergedCells) return new Set();

  const bodyRows = rows.filter(row => row.parentElement !== table.tHead);
  const width = Math.max(0, ...bodyRows.map(row => row.cells.length));
  const columns = Array.from({ length: width }, (_, column) =>
    bodyRows.map(row => row.cells[column]?.textContent ?? ''),
  );
  return new Set(columns.flatMap((cells, column) => (isNumericColumn(cells) ? [column] : [])));
}

function isElement(node: Node): node is Element {
  return node.nodeType === 1;
}

function isText(node: Node): node is Text {
  return node.nodeType === 3;
}

function matchesWithin<T extends Element>(node: Node, selector: string): T[] {
  if (!isElement(node)) return [];
  return [...(node.matches(selector) ? [node as T] : []), ...node.querySelectorAll<T>(selector)];
}

function textNodes(root: Node): Text[] {
  if (isText(root)) return [root];
  const walker = root.ownerDocument!.createTreeWalker(root, SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  return nodes;
}

/** Inserts before it deletes, because the reverse order or `replaceData` moves a selection endpoint after the character. */
function replaceCharacter(node: Text, offset: number, character: string) {
  node.insertData(offset, character);
  node.deleteData(offset + 1, 1);
}

/** Where the characters at `offsets` went when `before` became `after`. Drops those the edit replaced. */
function survivingOffsets(offsets: readonly number[], before: string, after: string): number[] {
  // Only a rewrite of the whole text reports an edit that changes nothing.
  if (before === after) return [];
  const shorter = Math.min(before.length, after.length);
  let head = 0;
  while (head < shorter && before[head] === after[head]) head += 1;
  let tail = 0;
  while (tail < shorter - head && before.at(-1 - tail) === after.at(-1 - tail)) tail += 1;
  return offsets.flatMap(offset => {
    if (offset < head) return [offset];
    return offset >= before.length - tail ? [offset + after.length - before.length] : [];
  });
}

export function mountTableReadability(doc: Document, { signal }: { signal: AbortSignal }): void {
  if (signal.aborted) return;

  const style = doc.createElement('style');
  style.setAttribute(TABLE_STYLE_ATTR, '');
  style.textContent = TABLE_CSS;
  doc.head.append(style);

  /** Where each text node holds a no-break space written here, as opposed to one the author typed. */
  const bound = new WeakMap<Text, readonly number[]>();

  const enhance = (table: HTMLTableElement) => {
    const numeric = numericColumns(table);
    for (const row of table.rows) {
      Array.from(row.cells).forEach((cell, column) => {
        cell.toggleAttribute(NUMERIC_ATTR, numeric.has(column));
        cell.toggleAttribute(SHORT_HEADER_ATTR, cell.tagName === 'TH' && isShortHeader(cell.textContent ?? ''));
      });
    }
    for (const node of textNodes(table)) {
      const gaps = unitGaps(node.data);
      if (gaps.length === 0 || node.parentElement?.closest(VERBATIM_SELECTOR)) continue;
      for (const offset of gaps) replaceCharacter(node, offset, NO_BREAK_SPACE);
      bound.set(node, [...(bound.get(node) ?? []), ...gaps]);
    }
  };

  const restore = (root: Node) => {
    for (const cell of matchesWithin(root, `[${NUMERIC_ATTR}], [${SHORT_HEADER_ATTR}]`)) {
      cell.removeAttribute(NUMERIC_ATTR);
      cell.removeAttribute(SHORT_HEADER_ATTR);
    }
    for (const node of textNodes(root)) {
      for (const offset of bound.get(node) ?? []) replaceCharacter(node, offset, ' ');
      bound.delete(node);
    }
  };

  /** Follows the host's edits to text that holds a bound space. */
  const trackEdits = (records: readonly MutationRecord[]) => {
    const versions = new Map<Text, string[]>();
    for (const { type, target, oldValue } of records) {
      if (type !== 'characterData' || !isText(target) || !bound.has(target)) continue;
      const seen = versions.get(target) ?? [];
      versions.set(target, [...seen, oldValue ?? '']);
    }
    for (const [node, before] of versions) {
      const offsets = before.reduce<readonly number[]>(
        (kept, text, index) => survivingOffsets(kept, text, before[index + 1] ?? node.data),
        bound.get(node) ?? [],
      );
      bound.set(node, offsets);
    }
  };

  /** Restores whatever left a table or its scope, then reads every table that changed. A move is both. */
  const follow = (records: readonly MutationRecord[]) => {
    trackEdits(records);
    const left = new Set<Node>();
    const changed = new Set<HTMLTableElement>();
    for (const { type, target, addedNodes, removedNodes } of records) {
      const table = (isElement(target) ? target : target.parentElement)?.closest('table');
      const readable = table?.closest<HTMLTableElement>(TABLE_SELECTOR);
      if (readable) changed.add(readable);
      // A scope attribute that changed may have let tables in or out.
      const isScopeChange = type === 'attributes';
      for (const node of isScopeChange ? [target] : removedNodes) {
        for (const part of table ? [node] : matchesWithin(node, 'table')) left.add(part);
      }
      for (const node of isScopeChange ? [target] : addedNodes) {
        for (const entered of matchesWithin<HTMLTableElement>(node, TABLE_SELECTOR)) changed.add(entered);
      }
    }
    for (const node of left) restore(node);
    for (const table of changed) {
      if (table.isConnected) enhance(table);
    }
  };

  const observer = new MutationObserver(records => {
    follow(records);
    // Drop the records of the edits above, which would otherwise start another pass.
    observer.takeRecords();
  });

  for (const table of doc.querySelectorAll<HTMLTableElement>(TABLE_SELECTOR)) enhance(table);
  observer.observe(doc.body, {
    subtree: true,
    childList: true,
    characterData: true,
    characterDataOldValue: true,
    attributeFilter: [PREVIEW_ATTR, OPT_IN_ATTR],
  });

  signal.addEventListener('abort', () => {
    follow(observer.takeRecords());
    observer.disconnect();
    for (const table of doc.querySelectorAll(TABLE_SELECTOR)) restore(table);
    style.remove();
  }, { once: true });
}
