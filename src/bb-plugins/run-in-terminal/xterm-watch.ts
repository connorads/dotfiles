export interface Disposable { dispose(): void }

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

export function terminalContext(element: HTMLElement) {
  const host = element.parentElement;
  if (!host) return null;
  const key = Object.keys(host).find(k => k.startsWith('__reactFiber$'));
  let fiber = key ? field(host, key) : null;
  for (let depth = 0; fiber && depth < MAX_FIBER_DEPTH; fiber = field(fiber, 'return'), depth++) {
    for (const ref of refs(fiber)) {
      if (field(ref, 'element') === element) {
        const session = field(field(fiber, 'memoizedProps'), 'session');
        const id = field(session, 'threadId');
        return { term: ref, threadId: typeof id === 'string' && id ? id : null };
      }
    }
  }
  return null;
}

type Context = NonNullable<ReturnType<typeof terminalContext>>;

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
