// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { mountExternalLinks, parseStandaloneHttpUrl } from './links';

let dispose: (() => void) | undefined;
afterEach(() => { dispose?.(); document.body.replaceChildren(); vi.restoreAllMocks(); });
const settle = async () => { await new Promise(resolve => setTimeout(resolve, 0)); };

it('adds a separate accessible action without intercepting ordinary links', () => {
  document.body.innerHTML = '<div data-timeline-row-id="1"><div data-markdown-preview><a href="https://example.com">Example</a><a href="/projects/1">Thread</a><a href="file:///tmp/a">File</a></div></div><a href="https://example.org">Outside chat</a>';
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  dispose = mountExternalLinks(document);
  const buttons = document.querySelectorAll<HTMLElement>('[role="button"]');
  expect(buttons).toHaveLength(1);
  expect(buttons[0]?.getAttribute('aria-label')).toBe('Open Example in external browser');
  expect(document.querySelector('a')?.textContent).toBe('Example');
  buttons[0]?.click();
  expect(open).toHaveBeenCalledExactlyOnceWith('https://example.com/', '_blank', 'noopener,noreferrer');
});

it('decorates streamed links, follows URL edits, and cleans up on disable', async () => {
  document.body.innerHTML = '<div data-timeline-row-id="1"><div data-markdown-preview></div></div>';
  dispose = mountExternalLinks(document);
  const markdown = document.querySelector('[data-markdown-preview]')!;
  markdown.innerHTML = '<a href="https://example.com">Example</a>';
  await settle();
  expect(document.querySelectorAll('[role="button"]')).toHaveLength(1);
  const anchor = document.querySelector('a')!;
  anchor.href = 'https://example.org';
  anchor.textContent = 'Changed';
  await settle();
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  document.querySelector<HTMLElement>('[role="button"]')?.click();
  expect(open).toHaveBeenCalledWith('https://example.org/', '_blank', 'noopener,noreferrer');
  expect(document.querySelector('[role="button"]')?.getAttribute('aria-label')).toContain('Changed');
  dispose?.();
  expect(document.querySelectorAll('[role="button"]')).toHaveLength(0);
  anchor.href = 'https://example.net';
  await settle();
  expect(document.querySelectorAll('[role="button"]')).toHaveLength(0);
});

it('removes the button when a link becomes internal or disappears', async () => {
  document.body.innerHTML = '<div data-timeline-row-id="1"><div data-markdown-preview><a href="https://example.com">Example</a></div></div>';
  dispose = mountExternalLinks(document);
  document.querySelector('a')!.setAttribute('href', '/projects/1');
  await settle();
  expect(document.querySelectorAll('[role="button"]')).toHaveLength(0);
  document.querySelector('a')!.setAttribute('href', 'https://example.com');
  await settle();
  expect(document.querySelectorAll('[role="button"]')).toHaveLength(1);
  document.querySelector('a')!.remove();
  await settle();
  expect(document.querySelectorAll('[role="button"]')).toHaveLength(0);
});

it('opens once per activation from a double click or the keyboard', () => {
  document.body.innerHTML = '<div data-timeline-row-id="1"><div data-markdown-preview><a href="https://example.com">Example</a></div></div>';
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  dispose = mountExternalLinks(document);
  const button = document.querySelector<HTMLElement>('[role="button"]')!;
  expect(button.tabIndex).toBe(0);
  button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
  button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 2 }));
  expect(open).toHaveBeenCalledTimes(1);
  button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  button.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
  button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true }));
  button.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true }));
  expect(open).toHaveBeenCalledTimes(3);
});

it('parses only complete standalone non-template http(s) URLs', () => {
  expect(parseStandaloneHttpUrl('https://example.com/docs?a=1#top')).toBe('https://example.com/docs?a=1#top');
  expect(parseStandaloneHttpUrl('  http://localhost:4319/compare/showcase.html  ')).toBe('http://localhost:4319/compare/showcase.html');
  expect(parseStandaloneHttpUrl('HTTPS://Example.COM/Path')).toBe('https://example.com/Path');
  for (const rejected of [
    '',
    'example.com',
    'localhost:4319',
    'file:///tmp/example.txt',
    'git-checkout://host_abc/tmp/repo',
    'mailto:user@example.com',
    'javascript:alert(1)',
    'curl https://example.com',
    'https://example.com/path extra',
    'https://<host>/health',
    'https://example.com/{id}',
    'https://example.com/...',
    'https://example.com/…',
    'https://example.com/$id',
    'https://*.example.com/app',
    'https://',
  ]) {
    expect(parseStandaloneHttpUrl(rejected), rejected).toBeNull();
  }
});

it('upgrades standalone inline-code HTTP(S) URLs without touching fences, links or existing interactive code', () => {
  document.body.innerHTML = [
    '<div data-timeline-row-id="thr_abc:1"><div data-markdown-preview>',
    '<code>https://example.com/pr/1</code>',
    '<code>https://&lt;host&gt;/template</code>',
    '<code>example.com</code>',
    '<pre><code>https://example.com/fenced</code></pre>',
    '<a href="https://example.com/outer"><code>https://example.com/inner</code></a>',
    '<button><code>https://example.com/btn</code></button>',
    '<code role="button" tabindex="0">https://example.com/owned</code>',
    '</div></div>',
    '<div data-markdown-preview><code>https://example.com/outside-timeline</code></div>',
  ].join('');
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  dispose = mountExternalLinks(document);

  const rescued = document.querySelectorAll<HTMLElement>('.bb-code-external-link');
  expect(rescued).toHaveLength(1);
  const code = rescued[0]!;
  expect(code.getAttribute('role')).toBe('link');
  expect(code.tabIndex).toBe(0);
  expect(code.getAttribute('aria-label')).toBe('Open https://example.com/pr/1 in external browser');
  expect(document.querySelectorAll('[role="button"]')).toHaveLength(2); // outer <a> arrow + pre-existing owned code

  code.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
  code.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 2 }));
  code.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, metaKey: true }));
  code.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  code.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true }));
  code.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
  expect(open).toHaveBeenCalledTimes(2);
  expect(open).toHaveBeenNthCalledWith(1, 'https://example.com/pr/1', '_blank', 'noopener,noreferrer');
  expect(open).toHaveBeenNthCalledWith(2, 'https://example.com/pr/1', '_blank', 'noopener,noreferrer');
});

it('tracks streamed inline-code URL edits, skips text selection clicks, and cleans up on disable', async () => {
  document.body.innerHTML = '<div data-timeline-row-id="thr_abc:1"><div data-markdown-preview><code>https://example.com</code></div></div>';
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  dispose = mountExternalLinks(document);
  const code = document.querySelector('code')!;
  expect(code.classList.contains('bb-code-external-link')).toBe(true);

  const selection = vi.spyOn(document, 'getSelection').mockReturnValue({ toString: () => 'example.com' } as Selection);
  code.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
  expect(open).not.toHaveBeenCalled();
  selection.mockRestore();

  code.textContent = 'https://example.org/updated';
  await settle();
  expect(code.getAttribute('aria-label')).toBe('Open https://example.org/updated in external browser');
  code.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
  expect(open).toHaveBeenCalledExactlyOnceWith('https://example.org/updated', '_blank', 'noopener,noreferrer');

  code.textContent = 'https://example.org/updated --flag';
  await settle();
  expect(code.classList.contains('bb-code-external-link')).toBe(false);
  expect(code.hasAttribute('role')).toBe(false);
  expect(code.hasAttribute('tabindex')).toBe(false);

  code.textContent = 'https://example.net';
  await settle();
  expect(code.classList.contains('bb-code-external-link')).toBe(true);
  dispose?.();
  expect(code.classList.contains('bb-code-external-link')).toBe(false);
  expect(code.hasAttribute('role')).toBe(false);
  expect(code.hasAttribute('tabindex')).toBe(false);
  expect(code.hasAttribute('aria-label')).toBe(false);
});
