// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { TABLE_STYLE_ATTR, mountTableReadability } from './tables.ts';

const NUMERIC = 'data-bb-md-numeric';
const SHORT = 'data-bb-md-short-header';

let abort = new AbortController();

function mount() {
  abort = new AbortController();
  return mountTableReadability(document, { signal: abort.signal });
}

/** Mutation observers deliver in a microtask. */
const delivered = () => new Promise<void>(resolve => { setTimeout(resolve, 0); });

function tableHtml(headers: string[], rows: string[][]): string {
  return `<table><thead><tr>${headers.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows
    .map(row => `<tr>${row.map(cell => `<td>${cell}</td>`).join('')}</tr>`)
    .join('')}</tbody></table>`;
}

function preview(html: string): HTMLElement {
  const root = document.createElement('div');
  root.setAttribute('data-markdown-preview', '');
  root.innerHTML = html;
  document.body.append(root);
  return root;
}

function numericFlags(root: ParentNode): boolean[][] {
  return [...root.querySelectorAll('tr')].map(row => [...row.children].map(cell => cell.hasAttribute(NUMERIC)));
}

const BUILDS = tableHtml(['Package', 'Bundle size', 'Cold start time in seconds'], [
  ['alpha', '224 MB', '1.21 s'],
  ['beta', '98 MB', '0.84 s'],
]);

afterEach(() => {
  abort.abort();
  document.head.innerHTML = '';
  document.body.innerHTML = '';
});

describe('mountTableReadability', () => {
  it('marks numeric columns with their header, short headers, and binds units', () => {
    const root = preview(BUILDS);
    mount();

    expect(numericFlags(root)).toEqual([[false, true, true], [false, true, true], [false, true, true]]);
    expect([...root.querySelectorAll('th')].map(th => th.hasAttribute(SHORT))).toEqual([true, true, false]);
    expect(root.querySelector('td:nth-child(2)')?.textContent).toBe('224\u00A0MB');
  });

  it('right-aligns with tabular figures and keeps short headers unbroken', () => {
    const root = preview(BUILDS);
    mount();

    const cell = getComputedStyle(root.querySelector(`td[${NUMERIC}]`)!);
    expect(cell.textAlign).toBe('right');
    expect(document.head.querySelector(`style[${TABLE_STYLE_ATTR}]`)?.textContent).toContain('font-variant-numeric: tabular-nums');
    expect(getComputedStyle(root.querySelector(`th[${SHORT}]`)!).whiteSpace).toBe('nowrap');
  });

  it('keeps an alignment the author chose', () => {
    const root = preview('<table><thead><tr><th style="text-align: center">Count</th></tr></thead><tbody><tr><td style="text-align: center">12</td></tr></tbody></table>');
    mount();
    expect(getComputedStyle(root.querySelector('td')!).textAlign).toBe('center');
  });

  it.each([
    ['a cell', '<tr><td align="center">12</td></tr>'],
    ['a row', '<tr align="center"><td>12</td></tr>'],
  ])('keeps an align attribute on %s', (_, row) => {
    const root = preview(`<table><tbody>${row}</tbody></table>`);
    mount();
    const cell = root.querySelector('td')!;
    expect(cell.hasAttribute(NUMERIC)).toBe(true);
    expect(getComputedStyle(cell).textAlign).not.toBe('right');
  });

  it('binds a unit after an emoji', () => {
    const root = preview(tableHtml(['Name', 'Total'], [['alpha', '🚀 12 MB']]));
    mount();
    expect(root.querySelector('td:nth-child(2)')!.textContent).toBe('🚀 12\u00A0MB');
    abort.abort();
    expect(root.querySelector('td:nth-child(2)')!.textContent).toBe('🚀 12 MB');
  });

  it('leaves code and links as written', () => {
    const root = preview(tableHtml(['Item', 'Note'], [['<code>224 MB</code>', '<a href="#x">10 ms</a> then 5 ms']]));
    mount();
    expect(root.querySelector('code')?.textContent).toBe('224 MB');
    expect(root.querySelector('a')?.textContent).toBe('10 ms');
    expect(root.querySelector('td:nth-child(2)')?.textContent).toBe('10 ms then 5\u00A0ms');
  });

  it.each(['colspan="2"', 'rowspan="2"', 'rowspan="0"'])('does not align a table with a %s cell', span => {
    const root = preview(`<table><tbody><tr><td ${span}>12</td></tr><tr><td>1</td><td>2</td></tr></tbody></table>`);
    mount();
    expect(root.querySelector(`[${NUMERIC}]`)).toBeNull();
  });

  it('ignores tables outside Markdown and accepts ones that opt in', () => {
    document.body.innerHTML = `<div id="plain">${BUILDS}</div><div id="opted">${BUILDS.replace('<table>', '<table data-bb-md-table>')}</div>`;
    mount();
    expect(document.querySelector(`#plain [${NUMERIC}]`)).toBeNull();
    expect(document.querySelector(`#opted [${NUMERIC}]`)).not.toBeNull();
  });

  it('follows a table while it streams', async () => {
    mount();
    const root = preview(tableHtml(['Name', 'Total'], [['alpha', '12 MB']]));
    await delivered();
    expect(numericFlags(root)).toEqual([[false, true], [false, true]]);

    const text = root.querySelector('td:nth-child(2)')!.firstChild!;
    text.nodeValue = '12 MB and rising quickly';
    await delivered();
    expect(numericFlags(root)).toEqual([[false, false], [false, false]]);
    expect(text.nodeValue).toBe('12\u00A0MB and rising quickly');

    root.querySelector('tbody')!.insertAdjacentHTML('beforeend', '<tr><td>beta</td><td>9 MB</td></tr><tr><td>gamma</td><td>7 MB</td></tr>');
    await delivered();
    expect(numericFlags(root)[3]).toEqual([false, true]);
  });

  it('keeps a selection inside a cell it edits', () => {
    const root = preview(BUILDS);
    const text = root.querySelector('td:nth-child(2)')!.firstChild!;
    document.getSelection()!.setBaseAndExtent(text, 0, text, 6);
    mount();
    expect(document.getSelection()!.toString()).toBe('224\u00A0MB');
  });

  it.each([0, 2, 3, 4, 6])('keeps a selection endpoint at offset %i when it binds and restores a unit', offset => {
    const root = preview(BUILDS);
    const text = root.querySelector('td:nth-child(2)')!.firstChild!;
    const selection = document.getSelection()!;
    selection.setBaseAndExtent(text, offset, text, 6);
    mount();
    expect([selection.anchorOffset, selection.focusOffset]).toEqual([offset, 6]);
    abort.abort();
    expect([selection.anchorOffset, selection.focusOffset]).toEqual([offset, 6]);
  });

  it('settles instead of reacting to its own edits', async () => {
    const root = preview(BUILDS);
    mount();
    await delivered();
    let changes = 0;
    const watcher = new MutationObserver(records => { changes += records.length; });
    watcher.observe(root, { subtree: true, childList: true, characterData: true, attributes: true });
    await delivered();
    watcher.disconnect();
    expect(changes).toBe(0);
  });

  it('restores the original table when disposed', async () => {
    const root = preview(BUILDS);
    const before = root.innerHTML;
    mount();
    expect(root.innerHTML).not.toBe(before);

    abort.abort();
    expect(root.innerHTML).toBe(before);
    expect(document.head.querySelector(`style[${TABLE_STYLE_ATTR}]`)).toBeNull();

    const later = preview(BUILDS);
    await delivered();
    expect(later.querySelector(`[${NUMERIC}]`)).toBeNull();
  });

  describe('restores only the no-break spaces it wrote', () => {
    const cellText = (root: ParentNode) => root.querySelector('td:nth-child(2)')!.firstChild as Text;
    const mountWithCell = (cell: string) => {
      const root = preview(tableHtml(['Name', 'Total'], [['alpha', cell]]));
      const text = cellText(root);
      mount();
      return text;
    };

    it.each<[string, string, (text: Text) => void, string]>([
      ['an append', '12 MB', text => text.appendData(' and 45 ms'), '12 MB and 45 ms'],
      ['an insertion before it', '12 MB', text => text.insertData(0, 'about 3 s, '), 'about 3 s, 12 MB'],
      ['edits on both sides', '12 MB', text => { text.insertData(0, '~'); text.appendData(' used'); }, '~12 MB used'],
      ['an append after an authored one', '9\u00A0ms', text => text.appendData(' to 12 MB'), '9\u00A0ms to 12 MB'],
      ['the host writing the same text', '12 MB', text => { text.data = '12\u00A0MB'; }, '12\u00A0MB'],
      ['the host writing other text', '12 MB', text => { text.data = 'Total 7\u00A0GB'; }, 'Total 7\u00A0GB'],
    ])('after %s', async (_, before, edit, restored) => {
      const text = mountWithCell(before);
      edit(text);
      await delivered();
      abort.abort();
      expect(text.data).toBe(restored);
    });

    it('when disposed before an edit is delivered', () => {
      const text = mountWithCell('12 MB');
      text.data = '12\u00A0MB';
      abort.abort();
      expect(text.data).toBe('12\u00A0MB');
    });
  });

  describe('restores what leaves its scope', () => {
    it('for a table moved outside its preview, and decorates it again on return', async () => {
      const root = preview(BUILDS);
      const before = root.innerHTML;
      const plain = document.body.appendChild(document.createElement('div'));
      mount();
      const table = root.querySelector('table')!;

      plain.append(table);
      await delivered();
      expect(plain.innerHTML).toBe(before);

      root.append(table);
      await delivered();
      expect(root.querySelector(`[${NUMERIC}]`)).not.toBeNull();
      abort.abort();
      expect(root.innerHTML).toBe(before);
    });

    it('for a removed subtree that holds a table', async () => {
      const root = preview(`<div>${BUILDS}</div>`);
      const before = root.innerHTML;
      mount();
      const wrapper = root.firstElementChild!;
      wrapper.remove();
      await delivered();
      expect(wrapper.outerHTML).toBe(before);
    });

    it('for a cell moved out of its table', async () => {
      const root = preview(BUILDS);
      mount();
      const cell = root.querySelector('td:nth-child(2)')!;
      cell.remove();
      await delivered();
      expect(cell.outerHTML).toBe('<td>224 MB</td>');
    });

    it('for a table that opts in and out', async () => {
      document.body.innerHTML = BUILDS;
      const table = document.querySelector('table')!;
      const before = table.innerHTML;
      mount();
      table.setAttribute('data-bb-md-table', '');
      await delivered();
      expect(table.querySelector(`[${NUMERIC}]`)).not.toBeNull();
      table.removeAttribute('data-bb-md-table');
      await delivered();
      expect(table.innerHTML).toBe(before);
    });
  });
});
