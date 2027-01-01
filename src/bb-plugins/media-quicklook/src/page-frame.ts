/** Shows an HTML page in a sandboxed frame, dressed in BB's theme. A frame inherits no colours, so they are written into the page. */
import { useLayoutEffect, useRef, type RefObject } from 'react';
import type { MediaItem, PageSource } from './media-index.ts';
import { fileAddress } from './media-sources.ts';

type PageItem = Extract<MediaItem, { kind: 'html' }>;
type Appearance = 'dark' | 'light';
interface PageTheme { readonly appearance: Appearance; readonly variables: Readonly<Record<string, string>> }
/** A page's text, and the address its links start from. An inline page has none. */
interface PageText { readonly markup: string; readonly address: string | null }
/** `live` pages run their scripts. `still` pages have them taken out. */
type PageMode = 'live' | 'still';
/** Every page can read BB's tokens. A `bb` page also starts from BB's colours and font, and an `own` page from the browser's. */
type PageLook = 'bb' | 'own';

/** The names BB's inline pages can use, which all have a token of that name in the app. */
const sameColours = ['--background', '--foreground', '--muted', '--muted-foreground', '--subtle-foreground', '--card', '--popover', '--popover-foreground', '--primary', '--primary-foreground',
  '--secondary', '--secondary-foreground', '--accent', '--accent-foreground', '--border', '--input', '--ring', '--destructive', '--destructive-foreground', '--destructive-text',
  '--warning', '--warning-text', '--success', '--attention', '--diff-added', '--diff-removed'];
const sameShapes = ['--shadow-xs', '--shadow-sm', '--shadow-md', '--shadow-lg', '--radius', '--font-sans', '--font-mono'];
/** The colours that BB's inline pages know by another name than the app. */
const otherColours = { '--card-foreground': '--foreground', '--surface-raised': '--surface-raised-solid', '--surface-recessed': '--surface-recessed-solid', '--brand': '--timeline-accent', '--chart-1': '--timeline-accent' };
const tokenNames: readonly (readonly [inPage: string, inApp: string])[] = [...[...sameColours, ...sameShapes].map(name => [name, name] as const), ...Object.entries(otherColours)];
/** `--chart-2` and on, as BB's inline pages have them. */
const chartColours: Record<Appearance, readonly string[]> = {
  light: ['#0d9488', '#d97706', '#9333ea', '#e11d48', '#65a30d'],
  dark: ['#2dd4bf', '#fbbf24', '#c084fc', '#fb7185', '#a3e635'],
};

/** Read at the frame, so a theme set on a part of the page counts. */
function readTheme(frame: Element): PageTheme {
  const style = getComputedStyle(frame);
  const appearance = frame.closest('.dark') ? 'dark' : 'light';
  const tokens = tokenNames.map(([inPage, inApp]) => [inPage, style.getPropertyValue(inApp).trim()]).filter(([, value]) => value !== '');
  const charts = chartColours[appearance].map((colour, index) => [`--chart-${index + 2}`, colour]);
  return { appearance, variables: Object.fromEntries([...tokens, ...charts]) };
}

/** Calls back when BB's colours or fonts change. */
function watchTheme(frame: Element, known: PageTheme, onChange: (theme: PageTheme) => void): () => void {
  let last = JSON.stringify(known);
  const observer = new MutationObserver(() => {
    const theme = readTheme(frame);
    const next = JSON.stringify(theme);
    if (next === last) return;
    last = next;
    onChange(theme);
  });
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] });
  observer.observe(document.head, { childList: true, subtree: true, characterData: true });
  return () => observer.disconnect();
}

const themeId = 'bb-theme';
const themeMethod = 'ui/notifications/host-context-changed';
const themeCss = ({ appearance, variables }: PageTheme, look: PageLook) =>
  `:root{${look === 'bb' ? `color-scheme:${appearance};` : ''}${Object.entries(variables).map(([name, value]) => `${name}:${value.replace(/[;{}<>]/g, '')};`).join('')}}`;
const baseCss = 'html{background:var(--background);color:var(--foreground);font:14px/1.5 var(--font-sans,system-ui)}body{margin:16px}code,kbd,pre,samp{font-family:var(--font-mono,monospace)}';

/** Whether the page reads one of BB's colours that it does not set itself. */
const readsColours = (markup: string) => [...sameColours, ...Object.keys(otherColours)]
  .some(name => new RegExp(`var\\(\\s*${name}\\s*[,)]`).test(markup) && !new RegExp(`(?<![\\w-])${name}\\s*:`).test(markup));

/** Runs in the page. It takes new themes from BB, in the form BB's own inline pages do, and keeps `#` links in the page, as a `srcdoc` has no address. */
const bridge = (look: PageLook, isAlwaysDark: boolean) => `(() => {
  const root = document.documentElement;
  addEventListener('message', ({ data, source }) => {
    const variables = data?.params?.styles?.variables;
    if (source !== parent || data.method !== '${themeMethod}' || !variables) return;
    const isDark = data.params.theme === 'dark';
    const tokens = Object.entries(variables).filter(([name]) => /^--[a-z0-9-]+$/.test(name)).map(([name, value]) => name + ':' + String(value).replace(/[;{}<>]/g, '') + ';');
    document.getElementById('${themeId}').textContent = ':root{' + ${look === 'bb' ? "'color-scheme:' + (isDark ? 'dark;' : 'light;') + " : ''}tokens.join('') + '}';
    ${look === 'own' || isAlwaysDark ? '' : "root.classList.toggle('dark', isDark);"}
  });
  addEventListener('click', event => {
    const href = event.target.closest?.('a[href]')?.getAttribute('href');
    if (event.defaultPrevented || !href?.startsWith('#')) return;
    event.preventDefault();
    location.hash = href;
  });
})()`;

function dress({ markup, address }: PageText, theme: PageTheme, mode: PageMode, look: PageLook): string {
  const page = new DOMParser().parseFromString(markup, 'text/html');
  const { documentElement: root, head } = page;
  const added: Element[] = [];
  const add = (name: 'style' | 'script', text: string) => {
    const element = page.createElement(name);
    element.textContent = text;
    added.push(element);
    return element;
  };
  if (address !== null) {
    const base = page.querySelector('base[href]') ?? page.createElement('base');
    const own = base.getAttribute('href') ?? '';
    base.setAttribute('href', URL.canParse(own, address) ? new URL(own, address).href : address);
    added.push(base);
  }
  add('style', themeCss(theme, look)).id = themeId;
  if (look === 'bb') add('style', baseCss);
  // The frame blocks scripts anyway. Taking them out keeps the console quiet.
  if (mode === 'still') page.querySelectorAll('script').forEach(script => script.remove());
  else add('script', bridge(look, root.classList.contains('dark')));
  if (look === 'bb' && theme.appearance === 'dark') root.classList.add('dark');
  // First, so the page's own styles win.
  head.prepend(...added);
  return `<!doctype html>${root.outerHTML}`;
}

/** Whether BB has the page's text. Nobody else must hear of a page the user did not open. */
export function isOwnPage(page: PageSource): boolean {
  return page.kind === 'markup' || fileAddress(page.url, location.href) !== null;
}

/** Null for anything but a page, as its text would run as one. BB's files do not redirect, so a redirect leads to something else. */
async function readPage(url: string, signal: AbortSignal): Promise<string | null> {
  try {
    const response = await fetch(url, { signal, redirect: 'error' });
    const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    return response.ok && type === 'text/html' ? await response.text() : null;
  } catch { return null; }
}

/** Fills the frame until the returned function is called. A page whose text cannot be read loads by its address, without BB's theme. */
function showPage(frame: HTMLIFrameElement, { page, origin }: PageItem, mode: PageMode): () => void {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const showText = (text: PageText) => {
    // The rest are part of a reply, and written for BB.
    const look = origin === 'linked' && !readsColours(text.markup) ? 'own' : 'bb';
    frame.dataset.look = look;
    let theme = readTheme(frame);
    const draw = () => { frame.srcdoc = dress(text, theme, mode, look); };
    // A new document would lose what the user did in the page. Its origin is opaque, so no narrower target can be named.
    const tell = () => frame.contentWindow?.postMessage({ jsonrpc: '2.0', method: themeMethod, params: { theme: theme.appearance, styles: { variables: theme.variables } } }, '*');
    draw();
    if (mode === 'live') frame.addEventListener('load', tell, { signal });
    const unwatch = watchTheme(frame, theme, next => {
      theme = next;
      if (mode === 'live') tell(); else draw();
    });
    signal.addEventListener('abort', unwatch);
  };
  const showAddress = (url: string) => {
    frame.dataset.look = 'own';
    frame.removeAttribute('srcdoc');
    frame.src = url;
  };
  const address = page.kind === 'url' ? fileAddress(page.url, location.href) : null;
  if (page.kind === 'markup') showText({ markup: page.markup, address: null });
  else if (address === null) showAddress(page.url);
  else {
    void readPage(address, signal).then(markup => {
      if (signal.aborted) return;
      if (markup === null) showAddress(page.url);
      else showText({ markup, address });
    });
  }
  return () => lifetime.abort();
}

/** The frame to show a page in. */
export function usePageFrame(item: PageItem, mode: PageMode): RefObject<HTMLIFrameElement | null> {
  const frame = useRef<HTMLIFrameElement>(null);
  const { page, origin } = item;
  // The text or address stands for the page. Its object is a new one each time the thread is indexed.
  useLayoutEffect(() => (frame.current ? showPage(frame.current, item, mode) : undefined), [page.kind === 'url' ? page.url : page.markup, origin]);
  return frame;
}
