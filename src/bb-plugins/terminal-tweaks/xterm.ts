// BB creates its xterm.js terminals with fixed options and keeps them in a
// React ref. Nothing exposes the instance, so it is read from the React fiber
// of the element the terminal opened into.

export interface Disposable { dispose(): void }

/** The slice of the xterm.js Terminal API this plugin uses. */
export interface XTerm {
  readonly element: HTMLElement | undefined;
  options: { macOptionIsMeta?: boolean; cursorBlink?: boolean; vtExtensions?: Record<string, unknown> };
  readonly parser: { registerOscHandler(ident: number, handler: (data: string) => boolean): Disposable };
}

const MAX_FIBER_DEPTH = 40;

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
}

function* refs(fiber: unknown) {
  for (let hook = field(fiber, 'memoizedState'); hook; hook = field(hook, 'next')) {
    const current = field(field(hook, 'memoizedState'), 'current');
    if (typeof current === 'object' && current !== null) yield current;
  }
}

/** Only the component holding this exact terminal can identify its source thread. */
export function terminalContext(element: HTMLElement) {
  const host = element.parentElement;
  if (!host) return null;
  const key = Object.keys(host).find(k => k.startsWith('__reactFiber$'));
  let fiber = key ? field(host, key) : null;
  let owner: { term: object; threadId: string | null } | null = null;
  for (let depth = 0; fiber && depth < MAX_FIBER_DEPTH; fiber = field(fiber, 'return'), depth++) {
    for (const ref of refs(fiber)) {
      if (!owner && field(ref, 'element') === element) {
        const session = field(field(fiber, 'memoizedProps'), 'session');
        const id = field(session, 'threadId');
        owner = { term: ref, threadId: typeof id === 'string' && id ? id : null };
      }
      const replay = field(ref, 'isDrawingOldOutput');
      if (owner && typeof replay === 'function') {
        return { ...owner, replaying: () => replay.call(ref) !== false };
      }
    }
  }
  return owner ? { ...owner, replaying: null } : null;
}

type Context = NonNullable<ReturnType<typeof terminalContext>>;

export function supportsTweaks(term: object): term is XTerm {
  return !!field(term, 'options') && typeof field(field(term, 'parser'), 'registerOscHandler') === 'function';
}

/** The host recreates the xterm element on session changes. */
export function watchTerminals(mount: (element: HTMLElement, context: Context) => () => void) {
  const attached = new Map<HTMLElement, () => void>();
  function scan() {
    for (const [element, dispose] of attached) {
      if (!element.isConnected) { dispose(); attached.delete(element); }
    }
    for (const element of Array.from(document.querySelectorAll<HTMLElement>('.xterm'))) {
      if (attached.has(element)) continue;
      const context = terminalContext(element);
      if (context) attached.set(element, mount(element, context));
    }
  }
  const observer = new MutationObserver(records => {
    if (records.some(record => Array.from(record.addedNodes).concat(Array.from(record.removedNodes)).some(node =>
      node instanceof Element && (node.matches('.xterm') || node.querySelector('.xterm'))))) scan();
  });
  observer.observe(document.body, { childList: true, subtree: true });
  scan();
  return () => {
    observer.disconnect();
    for (const dispose of attached.values()) dispose();
    attached.clear();
  };
}

/**
 * Decodes an OSC 52 clipboard write (`<selection>;<base64>`).
 * Returns null for clipboard reads (`?`), which would leak the clipboard to the program.
 */
export function parseOsc52(data: string): string | null {
  const split = data.indexOf(';');
  if (split < 0) return null;
  const payload = data.slice(split + 1);
  if (payload === '?') return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(payload), c => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

/** Applies Kitty-like behaviour to one terminal. The disposer restores BB's options. */
export function tweak(term: XTerm, writeClipboard: (text: string) => void): () => void {
  const original = { ...term.options };
  term.options.macOptionIsMeta = true;
  term.options.cursorBlink = false;
  term.options.vtExtensions = { ...original.vtExtensions, kittyKeyboard: true };

  const osc52 = term.parser.registerOscHandler(52, data => {
    const text = parseOsc52(data);
    if (text !== null) writeClipboard(text);
    return true;
  });

  return () => {
    osc52.dispose();
    term.options.macOptionIsMeta = original.macOptionIsMeta;
    term.options.cursorBlink = original.cursorBlink;
    term.options.vtExtensions = original.vtExtensions;
  };
}
