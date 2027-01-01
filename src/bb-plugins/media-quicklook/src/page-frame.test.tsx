// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { MediaItem, PageSource } from './media-index.ts';
import { HtmlStage } from './stage.tsx';
import { Thumb } from './thumb.tsx';

type Page = Extract<MediaItem, { kind: 'html' }>;
const url = '/api/v1/threads/thr_demo/thread-storage/files/reports/budget.html';
const item = (page: PageSource, origin: Page['origin'] = 'inline'): Page => ({ kind: 'html', id: 'p', rowId: 'r', name: 'budget.html', origin, page });
const file = item({ kind: 'url', url });
const linked = item({ kind: 'url', url }, 'linked');
const html = (text: string) => new Response(text, { headers: { 'content-type': 'text/html; charset=utf-8' } });
const budget = '<!doctype html><html lang="en"><head><title>Budget</title><style>main{background:var(--card)}body{background:var(--background)}</style></head>'
  + '<body class="wide"><main>Budget</main><img src="chart.png"><script>start()</script></body></html>';

const fetchPage = vi.fn<(url: string, init: { signal: AbortSignal; redirect?: RequestRedirect }) => Promise<Response>>();
const root = document.documentElement;
/** jsdom inherits no custom properties, so these rules name every element. */
const palette = `
  * { --background: #fafafa; --card: #ffffff; --foreground: #222222; --timeline-accent: #3355aa; --font-sans: "Demo Sans", sans-serif }
  .dark, .dark * { --background: #101010; --card: #1c1c1c; --foreground: #dddddd }`;

beforeEach(() => {
  fetchPage.mockReset().mockImplementation(() => Promise.resolve(html(budget)));
  vi.stubGlobal('fetch', fetchPage);
  document.head.innerHTML = `<style>${palette}</style>`;
  root.className = 'dark';
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); root.className = ''; document.head.replaceChildren(); });

const stage = (page: Page) => render(<HtmlStage item={page} />).container;
const thumb = (page: Page) => render(<Thumb item={page} isInView drawing={null} onSize={() => {}} />).container;
const frameIn = (container: Element): HTMLIFrameElement => {
  const frame = container.querySelector('iframe');
  if (!frame) throw new Error('no frame');
  return frame;
};
const themed = async (container: Element): Promise<HTMLIFrameElement> => {
  const frame = frameIn(container);
  await waitFor(() => expect(frame.srcdoc).not.toBe(''));
  return frame;
};
const written = (frame: HTMLIFrameElement) => new DOMParser().parseFromString(frame.srcdoc, 'text/html');
const tokensOf = (frame: HTMLIFrameElement) => written(frame).querySelector('#bb-theme')?.textContent ?? '';
const settle = () => act(async () => { await new Promise(resolve => { setTimeout(resolve, 0); }); });

describe.each([['the lightbox', stage], ['a panel row', thumb]])('a page from a file, in %s', (_, show) => {
  test('gets the tokens it is written against, in dark mode', async () => {
    const frame = await themed(show(file));
    expect(tokensOf(frame)).toContain('color-scheme:dark');
    expect(tokensOf(frame)).toContain('--card:#1c1c1c;');
    expect(tokensOf(frame)).toContain('--background:#101010;');
    expect(tokensOf(frame)).toContain('--font-sans:"Demo Sans", sans-serif;');
    expect(written(frame).documentElement.classList.contains('dark')).toBe(true);
    expect(frame.hasAttribute('src')).toBe(false);
  });

  test('gets the tokens under the names BB gives them in chat', async () => {
    const tokens = tokensOf(await themed(show(file)));
    expect(tokens).toContain('--brand:#3355aa;');
    expect(tokens).toContain('--card-foreground:#dddddd;');
    expect(tokens).toContain('--chart-2:#2dd4bf;');
  });

  test('in light mode is not marked dark', async () => {
    root.className = '';
    const frame = await themed(show(file));
    expect(tokensOf(frame)).toContain('color-scheme:light');
    expect(tokensOf(frame)).toContain('--card:#ffffff;');
    expect(written(frame).documentElement.classList.contains('dark')).toBe(false);
  });

  test('keeps its own markup, and its styles win over BB\'s', async () => {
    const page = written(await themed(show(file)));
    expect(page.documentElement.lang).toBe('en');
    expect(page.body.className).toBe('wide');
    const styles = [...page.querySelectorAll('style')].map(style => style.textContent);
    expect(styles.at(-1)).toContain('main{background:var(--card)}');
  });

  test('finds the files beside it', async () => {
    const page = written(await themed(show(file)));
    expect(page.querySelector('base')?.getAttribute('href')).toBe(new URL(url, location.href).href);
  });

  test('keeps the base it sets, read from where it is', async () => {
    fetchPage.mockResolvedValue(html('<base href="assets/"><p>Budget</p>'));
    const page = written(await themed(show(file)));
    expect([...page.querySelectorAll('base')].map(base => base.getAttribute('href'))).toEqual([new URL('assets/', new URL(url, location.href)).href]);
  });

  test.each([
    ['cannot be reached', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['is refused', () => Promise.resolve(new Response('no', { status: 404 }))],
    ['is not a page', () => Promise.resolve(Response.json({ note: '<script>start()</script>' }))],
    ['has no type', () => Promise.resolve(new Response(new Blob([budget])))],
    ['is somewhere else', (_url: string, { redirect }: { redirect?: RequestRedirect }) => (redirect === 'error' ? Promise.reject(new TypeError('Failed to fetch')) : Promise.resolve(html(budget)))],
  ])('loads by its address when its text %s', async (_reason, answer) => {
    fetchPage.mockImplementation(answer);
    const frame = frameIn(show(file));
    await waitFor(() => expect(frame.getAttribute('src')).toBe(url));
    expect(frame.hasAttribute('srcdoc')).toBe(false);
  });

  test('stops reading once it is closed, and then shows nothing', async () => {
    let answer = (_response: Response) => {};
    fetchPage.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
    const frame = frameIn(show(file));
    const signal = fetchPage.mock.calls[0]?.[1].signal;
    expect(signal?.aborted).toBe(false);
    cleanup();
    expect(signal?.aborted).toBe(true);
    answer(html(budget));
    await settle();
    expect(frame.hasAttribute('srcdoc')).toBe(false);
    expect(frame.hasAttribute('src')).toBe(false);
  });

  test('is read once, however often its turn is indexed again', async () => {
    const view = render(show === stage ? <HtmlStage item={file} /> : <Thumb item={file} isInView drawing={null} onSize={() => {}} />);
    await themed(view.container);
    const again = item({ kind: 'url', url });
    view.rerender(show === stage ? <HtmlStage item={again} /> : <Thumb item={again} isInView drawing={null} onSize={() => {}} />);
    await settle();
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });
});

describe('the sandbox', () => {
  test('never lets a page into BB\'s origin', async () => {
    expect((await themed(stage(file))).getAttribute('sandbox')).toBe('allow-scripts');
    cleanup();
    expect((await themed(stage(item({ kind: 'markup', markup: '<p>Budget</p>' })))).getAttribute('sandbox')).toBe('allow-scripts allow-forms');
    cleanup();
    const small = await themed(thumb(file));
    expect(small.getAttribute('sandbox')).toBe('');
    expect(small.srcdoc).not.toContain('<script');
  });

  test('a token cannot end the style it is written in', async () => {
    document.head.innerHTML = '<style>* { --card: "<b>{x}</b>" }</style>';
    const frame = await themed(stage(item({ kind: 'markup', markup: '<p>Budget</p>' })));
    expect(tokensOf(frame)).toContain('--card:"bx/b";');
  });

  test.each([
    ['another site\'s page', 'https://example.com/api/v1/threads/thr_demo/host-files/budget.html'],
    ['an answer of BB\'s API', '/api/v1/threads/thr_demo?view=demo.html'],
    ['a path that leaves the files', '/api/v1/threads/thr_demo/host-files/../timeline?view=demo.html'],
  ])('%s loads by its address, and its text is not asked for', (_what, other) => {
    expect(frameIn(stage(item({ kind: 'url', url: other }, 'linked'))).getAttribute('src')).toBe(other);
    cleanup();
    expect(thumb(item({ kind: 'url', url: other }, 'linked')).querySelector('iframe')).toBeNull();
    expect(fetchPage).not.toHaveBeenCalled();
  });
});

describe('when BB changes its theme', () => {
  const themeMessage = (appearance: 'dark' | 'light', card: string) => expect.objectContaining({
    jsonrpc: '2.0', method: 'ui/notifications/host-context-changed',
    params: { theme: appearance, styles: { variables: expect.objectContaining({ '--card': card }) } },
  });

  test('an open page is told, and not loaded again', async () => {
    const frame = await themed(stage(file));
    const before = frame.srcdoc;
    const post = vi.spyOn(frame.contentWindow ?? window, 'postMessage').mockImplementation(() => {});
    root.className = '';
    await waitFor(() => expect(post).toHaveBeenLastCalledWith(themeMessage('light', '#ffffff'), '*'));
    expect(frame.srcdoc).toBe(before);
  });

  test('a page that was still loading is told once it can listen', async () => {
    const frame = await themed(stage(file));
    root.className = '';
    await settle();
    const post = vi.spyOn(frame.contentWindow ?? window, 'postMessage').mockImplementation(() => {});
    fireEvent.load(frame);
    expect(post).toHaveBeenLastCalledWith(themeMessage('light', '#ffffff'), '*');
  });

  test('a small page, which runs no scripts, is drawn again without being read again', async () => {
    const frame = await themed(thumb(file));
    root.className = '';
    await waitFor(() => expect(tokensOf(frame)).toContain('--card:#ffffff;'));
    expect(written(frame).documentElement.classList.contains('dark')).toBe(false);
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  test('a palette swapped in a stylesheet counts too', async () => {
    const frame = await themed(thumb(file));
    document.head.append(Object.assign(document.createElement('style'), { textContent: '.dark, .dark * { --card: #203040 }' }));
    await waitFor(() => expect(tokensOf(frame)).toContain('--card:#203040;'));
  });

  test('a change that leaves the tokens alone does nothing', async () => {
    const frame = await themed(stage(file));
    const post = vi.spyOn(frame.contentWindow ?? window, 'postMessage').mockImplementation(() => {});
    root.className = 'dark is-resizing';
    await settle();
    expect(post).not.toHaveBeenCalled();
  });

  test('a closed page is left alone', async () => {
    const frame = await themed(thumb(file));
    const before = frame.srcdoc;
    cleanup();
    root.className = '';
    await settle();
    expect(frame.srcdoc).toBe(before);
  });
});

describe('inside the page', () => {
  /** Runs the page as written. jsdom ignores `srcdoc`. */
  async function run(markup: string, page: Page = item({ kind: 'markup', markup })) {
    const { srcdoc } = await themed(stage(page));
    const inner = document.body.appendChild(document.createElement('iframe')).contentWindow;
    if (!inner) throw new Error('no window');
    inner.document.open();
    inner.document.write(srcdoc);
    inner.document.close();
    const tell = (source: Window | null, appearance: string, variables: Record<string, string>) => {
      const event = inner.document.createEvent('MessageEvent');
      event.initMessageEvent('message', false, false, { jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { theme: appearance, styles: { variables } } }, '', '', source);
      inner.dispatchEvent(event);
    };
    return { page: inner.document, inner, tell };
  }
  afterEach(() => document.body.replaceChildren());

  test('a new theme from BB replaces the old one', async () => {
    const { page, inner, tell } = await run('<p>Budget</p>');
    tell(inner.parent, 'light', { '--card': '#fff', 'x}body{': 'red', '--evil': '1}body{display:none' });
    expect(page.querySelector('#bb-theme')?.textContent).toBe(':root{color-scheme:light;--card:#fff;--evil:1bodydisplay:none;}');
    expect(page.documentElement.classList.contains('dark')).toBe(false);
    tell(inner.parent, 'dark', { '--card': '#111' });
    expect(page.documentElement.classList.contains('dark')).toBe(true);
  });

  test('nobody but BB can change the theme', async () => {
    const { page, inner, tell } = await run('<p>Budget</p>');
    const before = page.querySelector('#bb-theme')?.textContent;
    tell(inner, 'light', { '--card': '#fff' });
    expect(page.querySelector('#bb-theme')?.textContent).toBe(before);
  });

  test('a page that is always dark stays so', async () => {
    const { page, inner, tell } = await run('<html class="dark"><body><p>Budget</p></body></html>');
    tell(inner.parent, 'light', { '--card': '#fff' });
    expect(page.documentElement.classList.contains('dark')).toBe(true);
  });

  test('a link to a heading moves within the page', async () => {
    const { page, inner } = await run('<a href="#costs"><b>Costs</b></a><h2 id="costs">Costs</h2>');
    const click = page.createEvent('MouseEvent');
    click.initEvent('click', true, true);
    page.querySelector('b')?.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(inner.location.hash).toBe('#costs');
  });

  describe.each(['dark', 'light'] as const)('a linked page, while BB is %s,', appearance => {
    beforeEach(() => { root.className = appearance; });
    const runLinked = (markup: string) => {
      fetchPage.mockResolvedValue(html(markup));
      return run(markup, linked);
    };
    /** What the page's styles set, without the tokens, which colour nothing on their own. */
    const painted = (page: Document) => [...page.styleSheets].flatMap(sheet => [...sheet.cssRules])
      .flatMap(rule => ('style' in rule ? Array.from(rule.style as CSSStyleDeclaration) : [])).filter(name => !name.startsWith('--'));
    const card = appearance === 'dark' ? '#1c1c1c' : '#ffffff';

    test.each([
      ['its text', 'body{color:#111}', ['color']],
      ['its background', 'body{background-color:#fff}', ['background-color']],
      ['neither', '', []],
    ])('that colours only %s keeps the browser\'s other colours', async (_what, css, own) => {
      const { page } = await runLinked(`<style>${css}</style><p>Budget</p>`);
      expect(painted(page)).toEqual(own);
      expect(page.documentElement.classList.contains('dark')).toBe(false);
      expect(page.querySelector('#bb-theme')?.textContent).toContain(`--card:${card};`);
      expect(document.querySelector('iframe')?.dataset.look).toBe('own');
    });

    test('that reads BB\'s colours gets the rest of them', async () => {
      const { page } = await runLinked('<style>main{background:var(--card, #fff)}</style><main>Budget</main>');
      expect(painted(page)).toEqual(expect.arrayContaining(['color-scheme', 'background', 'color']));
      expect(page.documentElement.classList.contains('dark')).toBe(appearance === 'dark');
      expect(document.querySelector('iframe')?.dataset.look).toBe('bb');
    });

    test.each([
      ['colours of its own under the same names', ':root{--card:#fff}main{background:var(--card)}'],
      ['only BB\'s font', 'main{font-family:var(--font-sans, system-ui)}'],
    ])('that reads %s keeps its own look', async (_what, css) => {
      await runLinked(`<style>${css}</style><main>Budget</main>`);
      expect(document.querySelector('iframe')?.dataset.look).toBe('own');
    });

    test('keeps its own look when BB\'s theme changes', async () => {
      const { page, inner, tell } = await runLinked('<style>body{color:#111}</style><p>Budget</p>');
      tell(inner.parent, 'dark', { '--card': '#123456' });
      expect(page.querySelector('#bb-theme')?.textContent).toBe(':root{--card:#123456;}');
      expect(page.documentElement.classList.contains('dark')).toBe(false);
    });

    test('shown as part of the reply gets BB\'s colours, as it does in chat', async () => {
      fetchPage.mockResolvedValue(html('<style>body{color:#111}</style><p>Budget</p>'));
      expect(tokensOf(await themed(stage(file)))).toContain(`color-scheme:${appearance}`);
    });
  });
});
