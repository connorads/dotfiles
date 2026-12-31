const CHAT_LINKS = '[data-timeline-row-id] [data-markdown-preview] a[href]';
const CHAT_INLINE_CODE = '[data-timeline-row-id] [data-markdown-preview] code';
const CODE_ATTRIBUTES = ['role', 'tabindex', 'title', 'aria-label'] as const;
const TEMPLATE_CHARS = /[\s<>{}$`…*]/;

export function parseStandaloneHttpUrl(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed) || TEMPLATE_CHARS.test(trimmed) || trimmed.includes('...')) {
    return null;
  }
  try {
    const url = new URL(trimmed);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) return null;
    if (url.hostname.startsWith('.') || url.hostname.endsWith('.')) return null;
    return url.href;
  } catch {
    return null;
  }
}

function codeUrlTarget(code: HTMLElement): string | null {
  if (!code.matches(CHAT_INLINE_CODE) || code.closest('pre, a, button, [contenteditable="true"]')) return null;
  return parseStandaloneHttpUrl(code.textContent ?? '');
}

function setCodeAriaLabel(code: HTMLElement) {
  const label = `Open ${code.textContent?.trim() ?? ''} in external browser`;
  if (code.getAttribute('aria-label') !== label) code.setAttribute('aria-label', label);
}

export function mountExternalLinks(doc: Document): () => void {
  const buttons = new Map<HTMLAnchorElement, HTMLSpanElement>();
  const codeLinks = new Map<HTMLElement, () => void>();
  const sync = () => {
    const links = new Set(Array.from(doc.querySelectorAll<HTMLAnchorElement>(CHAT_LINKS)));
    for (const [anchor, button] of buttons) {
      if (!links.has(anchor) || !/^https?:\/\//i.test(anchor.getAttribute('href') ?? '')) {
        button.remove();
        buttons.delete(anchor);
      }
    }
    for (const anchor of links) {
      if (!/^https?:\/\//i.test(anchor.getAttribute('href') ?? '')) continue;
      let button = buttons.get(anchor);
      if (!button) {
        // An inline span, not a <button>: browsers may wrap before any atomic inline (button, svg),
        // which strands the arrow at the start of the next line. The CSS draws the icon after a word joiner.
        button = doc.createElement('span');
        button.setAttribute('role', 'button');
        button.tabIndex = 0;
        button.className = 'bb-external-link';
        const open = () => doc.defaultView?.open(anchor.href, '_blank', 'noopener,noreferrer');
        button.addEventListener('click', event => {
          event.preventDefault();
          event.stopPropagation();
          // A double click opens one tab, not two.
          if (event.detail <= 1) open();
        });
        button.addEventListener('keydown', event => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat) open();
        });
        buttons.set(anchor, button);
      }
      const label = `Open ${anchor.textContent?.trim() || anchor.href} in external browser`;
      if (button.getAttribute('aria-label') !== label) button.setAttribute('aria-label', label);
      button.title = 'Open in external browser';
      if (anchor.nextSibling !== button) anchor.after(button);
    }

    const codeCandidates = new Set(
      Array.from(doc.querySelectorAll<HTMLElement>(CHAT_INLINE_CODE)).filter(code => codeUrlTarget(code) !== null),
    );
    for (const [code, cleanup] of codeLinks) {
      if (!codeCandidates.has(code)) {
        cleanup();
        codeLinks.delete(code);
      }
    }
    for (const code of codeCandidates) {
      if (codeLinks.has(code)) {
        setCodeAriaLabel(code);
        continue;
      }
      if (code.hasAttribute('role') || code.hasAttribute('tabindex')) continue;
      const original = CODE_ATTRIBUTES.map(name => [name, code.getAttribute(name)] as const);
      const activate = (event: MouseEvent | KeyboardEvent) => {
        if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
        if ('key' in event) {
          if (event.repeat || event.key !== 'Enter') return;
        } else {
          if (event.detail > 1 || doc.getSelection()?.toString()) return;
        }
        const href = codeUrlTarget(code);
        if (!href) return;
        event.preventDefault();
        event.stopPropagation();
        doc.defaultView?.open(href, '_blank', 'noopener,noreferrer');
      };
      code.classList.add('bb-code-external-link');
      code.setAttribute('role', 'link');
      code.setAttribute('tabindex', '0');
      code.title = 'Open in external browser';
      setCodeAriaLabel(code);
      code.addEventListener('click', activate);
      code.addEventListener('keydown', activate);
      codeLinks.set(code, () => {
        code.removeEventListener('click', activate);
        code.removeEventListener('keydown', activate);
        code.classList.remove('bb-code-external-link');
        for (const [name, value] of original) {
          if (value === null) code.removeAttribute(name);
          else code.setAttribute(name, value);
        }
      });
    }
  };
  const observer = new MutationObserver(sync);
  sync();
  observer.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['href'], characterData: true });
  return () => {
    observer.disconnect();
    for (const button of buttons.values()) button.remove();
    buttons.clear();
    for (const cleanup of codeLinks.values()) cleanup();
    codeLinks.clear();
  };
}
