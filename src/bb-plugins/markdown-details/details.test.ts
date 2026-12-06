// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  STYLE_ATTR,
  createDetailsStateStore,
  mountMarkdownDetails,
} from './details.ts';

let activeDispose: (() => void) | null = null;

function mount(options: Parameters<typeof mountMarkdownDetails>[1] = {}) {
  const dispose = mountMarkdownDetails(document, options);
  activeDispose = dispose;
  return dispose;
}

function renderMessage(doc: Document, rowId: string, bodyHtml: string): HTMLElement {
  const row = doc.createElement('div');
  row.setAttribute('data-timeline-row-id', rowId);
  const preview = doc.createElement('div');
  preview.setAttribute('data-markdown-preview', 'true');
  preview.innerHTML = bodyHtml;
  row.appendChild(preview);
  doc.body.appendChild(row);
  return row;
}

function simulateUserToggle(details: HTMLDetailsElement, nextOpen: boolean) {
  details.querySelector('summary')!.dispatchEvent(
    new MouseEvent('click', { bubbles: true, cancelable: true }),
  );
  details.open = nextOpen;
  details.dispatchEvent(new Event('toggle'));
}

describe('mountMarkdownDetails', () => {
  afterEach(() => {
    activeDispose?.();
    activeDispose = null;
    document.head.innerHTML = '';
    document.body.innerHTML = '';
    window.getSelection()?.removeAllRanges();
  });

  it('injects scoped stylesheet with forced-colors open-state and coarse-pointer rules, and disposes cleanly', () => {
    const dispose = mount({ store: createDetailsStateStore() });
    const style = document.head.querySelector(`style[${STYLE_ATTR}]`);
    expect(style).not.toBeNull();
    expect(style?.textContent).toContain('[data-markdown-preview] details');
    expect(style?.textContent).toContain('--md-table-start-offset: 0px');
    expect(style?.textContent).toContain('summary:first-of-type:has(strong)');
    expect(style?.textContent).toContain('forced-colors: active');
    expect(style?.textContent).toContain('details[open] > summary:first-of-type::before');
    expect(style?.textContent).toContain('min-height: 44px');

    dispose();
    activeDispose = null;
    expect(document.head.querySelector(`style[${STYLE_ATTR}]`)).toBeNull();
  });

  it('Shift+Click, Shift+Enter and Shift+Space toggle direct siblings and ignore key repeat', () => {
    const store = createDetailsStateStore();
    mount({ store });

    const msg1 = renderMessage(
      document,
      'msg-1',
      `
        <details id="a"><summary>First</summary><p>A</p><details id="nested"><summary>Nested</summary><p>N</p></details></details>
        <details id="b"><summary>Second</summary><p>B</p></details>
      `,
    );
    const msg2 = renderMessage(
      document,
      'msg-2',
      `<details id="other"><summary>Other</summary><p>O</p></details>`,
    );

    const a = msg1.querySelector('#a') as HTMLDetailsElement;
    const b = msg1.querySelector('#b') as HTMLDetailsElement;
    const nested = msg1.querySelector('#nested') as HTMLDetailsElement;
    const other = msg2.querySelector('#other') as HTMLDetailsElement;

    // mousedown prevents browser from starting a range selection on Shift+Click when selection is collapsed.
    const md = new MouseEvent('mousedown', { bubbles: true, cancelable: true, shiftKey: true });
    a.querySelector('summary')!.dispatchEvent(md);
    expect(md.defaultPrevented).toBe(true);

    a.querySelector('summary')!.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }),
    );
    expect(a.open).toBe(true);
    expect(b.open).toBe(true);
    expect(nested.open).toBe(false);
    expect(other.open).toBe(false);

    // Held Shift+Enter repeat must not strobe siblings.
    b.querySelector('summary')!.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
        shiftKey: true,
        repeat: true,
      }),
    );
    expect(a.open).toBe(true);
    expect(b.open).toBe(true);

    b.querySelector('summary')!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, shiftKey: true }),
    );
    expect(a.open).toBe(false);
    expect(b.open).toBe(false);

    a.querySelector('summary')!.dispatchEvent(
      new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true, shiftKey: true }),
    );
    expect(a.open).toBe(true);
    expect(b.open).toBe(true);
  });

  it('ignores interactive descendants inside summary while still working inside clickable outer wrappers', () => {
    mount({ store: createDetailsStateStore() });

    const wrapper = document.createElement('div');
    wrapper.setAttribute('role', 'button');
    document.body.appendChild(wrapper);

    const row = document.createElement('div');
    row.setAttribute('data-timeline-row-id', 'msg-links');
    const preview = document.createElement('div');
    preview.setAttribute('data-markdown-preview', 'true');
    preview.innerHTML = `
      <details id="a"><summary>See <a id="lnk" href="#docs">docs</a></summary><p>A</p></details>
      <details id="b"><summary>Second</summary><p>B</p></details>
    `;
    row.appendChild(preview);
    wrapper.appendChild(row);

    const a = row.querySelector('#a') as HTMLDetailsElement;
    const b = row.querySelector('#b') as HTMLDetailsElement;
    const lnk = row.querySelector('#lnk')!;

    const linkClick = new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true });
    lnk.dispatchEvent(linkClick);
    expect(linkClick.defaultPrevented).toBe(false);
    expect(b.open).toBe(false);

    // Clicking the summary text itself still works even inside an outer [role="button"] ancestor.
    a.querySelector('summary')!.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }),
    );
    expect(a.open).toBe(true);
    expect(b.open).toBe(true);
  });

  it('prevents toggling on both plain click and Shift+Click when text inside summary is selected', () => {
    mount({ store: createDetailsStateStore() });
    const msg = renderMessage(
      document,
      'msg-sel',
      `
        <details id="a"><summary>Selectable heading text</summary><p>Body</p></details>
        <details id="b"><summary>Second</summary><p>Body</p></details>
      `,
    );
    const summary = msg.querySelector('#a > summary')!;
    const b = msg.querySelector('#b') as HTMLDetailsElement;
    const range = document.createRange();
    range.setStart(summary.firstChild!, 0);
    range.setEnd(summary.firstChild!, 10);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);

    const plainClick = new MouseEvent('click', { bubbles: true, cancelable: true });
    summary.dispatchEvent(plainClick);
    expect(plainClick.defaultPrevented).toBe(true);

    const shiftClick = new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true });
    summary.dispatchEvent(shiftClick);
    expect(shiftClick.defaultPrevented).toBe(true);
    expect(b.open).toBe(false);
  });

  it('ignores mount-time <details open> toggle events so store stays empty until user interacts', () => {
    const store = createDetailsStateStore();
    mount({ store });
    const row = renderMessage(
      document,
      'msg-mount-open',
      `<details id="o" open><summary>Open by default</summary><p>Body</p></details>`,
    );
    const o = row.querySelector('#o') as HTMLDetailsElement;
    // Simulate Blink parse-time toggle event fired without user click/keydown.
    o.dispatchEvent(new Event('toggle'));
    expect(store.size()).toBe(0);

    // Now user actually closes it -> recorded in store.
    simulateUserToggle(o, false);
    expect(store.size()).toBe(1);
    expect(store.get('msg-mount-open', '0:open by default')).toBe(false);
  });

  it('suppresses programmatic async toggle writes (verified via spy) and restores closed <details open>', async () => {
    const store = createDetailsStateStore();
    const setSpy = vi.spyOn(store, 'set');
    mount({ store });

    const markup = `<details id="d1" open><summary>Spec</summary><p>Body</p></details>`;
    const row1 = renderMessage(document, 'msg-async', markup);
    simulateUserToggle(row1.querySelector('#d1') as HTMLDetailsElement, false);
    expect(setSpy).toHaveBeenCalledTimes(1);

    row1.remove();
    const row2 = renderMessage(document, 'msg-async', markup);
    await new Promise(resolve => setTimeout(resolve, 0));

    const restored = row2.querySelector('#d1') as HTMLDetailsElement;
    expect(restored.open).toBe(false);

    // Queued async toggle from programmatic restoration must NOT write back to store.
    restored.dispatchEvent(new Event('toggle'));
    expect(setSpy).toHaveBeenCalledTimes(1);
  });

  it('isolates nested [data-timeline-row-id] rows and preserves ordinals across in-place stream merge', async () => {
    const store = createDetailsStateStore();
    mount({ store });

    // Outer row containing a split streaming preview AND a nested timeline row.
    const outer = document.createElement('div');
    outer.setAttribute('data-timeline-row-id', 'outer-row');
    const settled = document.createElement('div');
    settled.setAttribute('data-markdown-preview', 'true');
    settled.innerHTML = `<details id="o0"><summary>Check</summary><p>Settled</p></details>`;
    const tail = document.createElement('div');
    tail.setAttribute('data-markdown-preview', 'true');
    tail.innerHTML = `<details id="o1"><summary>Check</summary><p>Tail</p></details>`;
    const inner = document.createElement('div');
    inner.setAttribute('data-timeline-row-id', 'inner-row');
    const innerPreview = document.createElement('div');
    innerPreview.setAttribute('data-markdown-preview', 'true');
    innerPreview.innerHTML = `<details id="i0"><summary>Check</summary><p>Nested row</p></details>`;
    inner.appendChild(innerPreview);
    outer.append(settled, inner, tail);
    document.body.appendChild(outer);

    simulateUserToggle(outer.querySelector('#o1') as HTMLDetailsElement, true);
    simulateUserToggle(inner.querySelector('#i0') as HTMLDetailsElement, true);

    expect(store.get('outer-row', '1:check')).toBe(true);
    expect(store.get('inner-row', '0:check')).toBe(true);

    // Simulate stream finish in-place: merge tail into settled, remove tail, remount nested row.
    tail.remove();
    settled.innerHTML = `
      <details id="m0"><summary>Check</summary><p>Settled</p></details>
      <details id="m1"><summary>Check</summary><p>Tail</p></details>
    `;
    inner.remove();
    const inner2 = document.createElement('div');
    inner2.setAttribute('data-timeline-row-id', 'inner-row');
    inner2.innerHTML = `<div data-markdown-preview="true"><details id="i0-new"><summary>Check</summary><p>Nested row</p></details></div>`;
    outer.appendChild(inner2);

    await new Promise(resolve => setTimeout(resolve, 0));

    expect((settled.querySelector('#m0') as HTMLDetailsElement).open).toBe(false);
    expect((settled.querySelector('#m1') as HTMLDetailsElement).open).toBe(true);
    expect((inner2.querySelector('#i0-new') as HTMLDetailsElement).open).toBe(true);
  });

  it('handles NaN limit, true LRU recency, already-aborted signal, double-mount and clean listener stop', () => {
    const nanStore = createDetailsStateStore(Number.NaN);
    nanStore.set('r1', '0:a', true);
    expect(nanStore.size()).toBe(1);

    const store = createDetailsStateStore(2);
    store.set('r1', '0:a', true);
    store.set('r2', '0:b', true);
    expect(store.get('r1', '0:a')).toBe(true);
    store.set('r3', '0:c', true);
    expect(store.has('r1')).toBe(true);
    expect(store.has('r2')).toBe(false);

    const aborted = new AbortController();
    aborted.abort();
    mountMarkdownDetails(document, { signal: aborted.signal, store });
    expect(document.head.querySelector(`style[${STYLE_ATTR}]`)).toBeNull();

    const c1 = new AbortController();
    const c2 = new AbortController();
    mountMarkdownDetails(document, { signal: c1.signal, store });
    mountMarkdownDetails(document, { signal: c2.signal, store });

    const msg = renderMessage(
      document,
      'msg-dbl',
      `<details id="x"><summary>X</summary><p>1</p></details><details id="y"><summary>Y</summary><p>2</p></details>`,
    );
    const x = msg.querySelector('#x') as HTMLDetailsElement;
    const y = msg.querySelector('#y') as HTMLDetailsElement;

    x.querySelector('summary')!.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }),
    );
    expect(x.open).toBe(true);
    expect(y.open).toBe(true);

    c2.abort();
    expect(document.head.querySelector(`style[${STYLE_ATTR}]`)).toBeNull();
    const afterAbort = new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true });
    x.querySelector('summary')!.dispatchEvent(afterAbort);
    expect(afterAbort.defaultPrevented).toBe(false);
    expect(y.open).toBe(true);
  });

  it('pins clicked summary and detaches a bottom-attached BB viewport when expanding', async () => {
    mount({ store: createDetailsStateStore() });

    const viewport = document.createElement('div');
    viewport.setAttribute('data-page-scroll-viewport', '');
    const content = document.createElement('div');
    content.setAttribute('data-scroll-attached', '');
    const row = document.createElement('div');
    row.setAttribute('data-timeline-row-id', 'msg-scroll');
    const preview = document.createElement('div');
    preview.setAttribute('data-markdown-preview', 'true');
    preview.innerHTML = `<details id="d"><summary>Section</summary><p>Long body</p></details>`;
    row.appendChild(preview);
    content.appendChild(row);
    viewport.appendChild(content);
    document.body.appendChild(viewport);

    const details = preview.querySelector('#d') as HTMLDetailsElement;
    const summary = details.querySelector('summary')!;

    // Simulate BB bottom-attached scroll controller:
    // - scrollHeight grows by 600px when details opens
    // - BB snaps scrollTop to maxScrollTop unless detached via an input-session scroll
    const clientHeight = 600;
    let scrollHeight = 1600;
    let scrollTop = 1000;
    let attached = true;
    let inputSessionActive = false;
    const summaryDocTop = 1180; // viewport Y = summaryDocTop - scrollTop

    Object.defineProperty(viewport, 'clientHeight', { get: () => clientHeight, configurable: true });
    Object.defineProperty(viewport, 'scrollHeight', { get: () => scrollHeight, configurable: true });
    Object.defineProperty(viewport, 'scrollTop', {
      get: () => scrollTop,
      set: (value: number) => {
        const prev = scrollTop;
        const clamped = Math.max(0, Math.min(scrollHeight - clientHeight, value));
        scrollTop = clamped;
        viewport.dispatchEvent(new Event('scroll'));
        if (attached && clamped < prev) {
          if (inputSessionActive) {
            attached = false;
            content.removeAttribute('data-scroll-attached');
          } else {
            // BB rejects non-input scroll when bottom-attached and snaps back.
            scrollTop = scrollHeight - clientHeight;
          }
        }
      },
      configurable: true,
    });
    viewport.addEventListener('wheel', () => {
      inputSessionActive = true;
    });
    summary.getBoundingClientRect = () =>
      ({ top: summaryDocTop - scrollTop, bottom: summaryDocTop - scrollTop + 29 }) as DOMRect;

    const summaryTopBefore = summary.getBoundingClientRect().top;
    expect(summaryTopBefore).toBe(180);

    summary.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    details.open = true;
    scrollHeight = 2200;
    // Simulate BB ResizeObserver snapping to new maxScrollTop right after layout.
    scrollTop = scrollHeight - clientHeight;
    viewport.dispatchEvent(new Event('scroll'));

    await new Promise(resolve => setTimeout(resolve, 30));

    expect(attached).toBe(false);
    expect(scrollTop).toBe(1000);
    expect(summary.getBoundingClientRect().top).toBe(summaryTopBefore);
  });

  it('pins clicked summary when Shift+Click expands a sibling above it', () => {
    mount({ store: createDetailsStateStore() });

    const viewport = document.createElement('div');
    viewport.setAttribute('data-page-scroll-viewport', '');
    const row = document.createElement('div');
    row.setAttribute('data-timeline-row-id', 'msg-siblings');
    const preview = document.createElement('div');
    preview.setAttribute('data-markdown-preview', 'true');
    preview.innerHTML = `
      <details id="a"><summary>First</summary><p>A</p></details>
      <details id="b"><summary>Second</summary><p>B</p></details>
    `;
    row.appendChild(preview);
    viewport.appendChild(row);
    document.body.appendChild(viewport);

    const a = preview.querySelector('#a') as HTMLDetailsElement;
    const b = preview.querySelector('#b') as HTMLDetailsElement;
    const summaryB = b.querySelector('summary')!;

    let scrollTop = 500;
    const clientHeight = 600;
    const getScrollHeight = () => 1400 + (a.open ? 300 : 0) + (b.open ? 400 : 0);
    const getSummaryBDocTop = () => 720 + (a.open ? 300 : 0);

    Object.defineProperty(viewport, 'clientHeight', { get: () => clientHeight, configurable: true });
    Object.defineProperty(viewport, 'scrollHeight', { get: getScrollHeight, configurable: true });
    Object.defineProperty(viewport, 'scrollTop', {
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = Math.max(0, Math.min(getScrollHeight() - clientHeight, value));
      },
      configurable: true,
    });
    summaryB.getBoundingClientRect = () =>
      ({ top: getSummaryBDocTop() - scrollTop, bottom: getSummaryBDocTop() - scrollTop + 29 }) as DOMRect;

    const topBefore = summaryB.getBoundingClientRect().top;
    expect(topBefore).toBe(220);

    summaryB.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }));

    expect(a.open).toBe(true);
    expect(b.open).toBe(true);
    expect(scrollTop).toBe(800);
    expect(summaryB.getBoundingClientRect().top).toBe(topBefore);
  });

  it('cancels scroll anchoring immediately when the user scrolls manually after toggling', async () => {
    mount({ store: createDetailsStateStore() });

    const viewport = document.createElement('div');
    viewport.setAttribute('data-page-scroll-viewport', '');
    const row = document.createElement('div');
    row.setAttribute('data-timeline-row-id', 'msg-cancel');
    const preview = document.createElement('div');
    preview.setAttribute('data-markdown-preview', 'true');
    preview.innerHTML = `<details id="d"><summary>Section</summary><p>Body</p></details>`;
    row.appendChild(preview);
    viewport.appendChild(row);
    document.body.appendChild(viewport);

    const details = preview.querySelector('#d') as HTMLDetailsElement;
    const summary = details.querySelector('summary')!;

    let scrollTop = 400;
    const scrollHeight = 2000;
    const clientHeight = 600;
    const summaryDocTop = 580;

    Object.defineProperty(viewport, 'clientHeight', { get: () => clientHeight, configurable: true });
    Object.defineProperty(viewport, 'scrollHeight', { get: () => scrollHeight, configurable: true });
    Object.defineProperty(viewport, 'scrollTop', {
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = Math.max(0, Math.min(scrollHeight - clientHeight, value));
      },
      configurable: true,
    });
    summary.getBoundingClientRect = () =>
      ({ top: summaryDocTop - scrollTop, bottom: summaryDocTop - scrollTop + 29 }) as DOMRect;

    summary.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    details.open = true;

    // User immediately wheels down to read; anchor must not snap them back.
    viewport.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 120 }));
    scrollTop = 520;
    viewport.dispatchEvent(new Event('scroll'));

    await new Promise(resolve => setTimeout(resolve, 30));

    expect(scrollTop).toBe(520);
  });
});
