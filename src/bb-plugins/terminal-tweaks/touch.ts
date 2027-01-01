type Latch = { kind: 'off' | 'locked' } | { kind: 'once'; at: number };
const off = { kind: 'off' } as const;

export function tapCtrl(state: Latch, now: number): Latch {
  if (state.kind === 'off') return { kind: 'once', at: now };
  if (state.kind === 'once' && now - state.at <= 350) return { kind: 'locked' };
  return off;
}

export function consume(state: Latch): Latch {
  return state.kind === 'locked' ? state : off;
}

export function ctrlText(key: string) {
  if (key === '-' || key === '/') return '\x1f';
  if (key === '?') return '\x7f';
  if (key === ' ') return '\x00';
  return /^[a-zA-Z@[\\\]^_]$/.test(key) ? String.fromCharCode(key.toUpperCase().charCodeAt(0) & 31) : null;
}

const keys = [
  ['Esc', 'Escape'], ['Tab', 'Tab'], ['Ctrl', 'Control'], ['^C', 'Interrupt'],
  ['←', 'Arrow left'], ['↓', 'Arrow down'], ['↑', 'Arrow up'], ['→', 'Arrow right'],
  ['/', 'Slash'], ['-', 'Minus'],
] as const;
type Key = typeof keys[number][0];
const arrows = { '←': 'D', '↓': 'B', '↑': 'A', '→': 'C' };

export function keySequence(key: Exclude<Key, 'Ctrl'>, ctrl: boolean, application: boolean) {
  switch (key) {
    case 'Esc': return '\x1b';
    case 'Tab': return '\t';
    case '^C': return '\x03';
    case '/': case '-': return ctrl ? '\x1f' : key;
    default: return (ctrl ? '\x1b[1;5' : application ? '\x1bO' : '\x1b[') + arrows[key];
  }
}

interface Keyboard {
  input(text: string): void;
  focus(): void;
  modes?: { applicationCursorKeysMode?: boolean };
}

function supportsInput(term: object): term is Keyboard {
  return 'input' in term && typeof term.input === 'function' && 'focus' in term && typeof term.focus === 'function';
}

export function mountTouchKeys(element: HTMLElement, term: object) {
  const panel = element.parentElement?.parentElement?.parentElement;
  if (!panel || !supportsInput(term)) return () => {};
  const controller = new AbortController();
  const { signal } = controller;
  const media = matchMedia('(pointer: coarse)');
  const strip = document.createElement('div');
  strip.className = 'bb-terminal-keys';
  strip.setAttribute('role', 'group');
  strip.setAttribute('aria-label', 'Terminal keys');
  const ctrl = document.createElement('button');
  let latch: Latch = off;
  function setLatch(next: Latch) {
    latch = next;
    ctrl.dataset.latch = latch.kind;
    ctrl.setAttribute('aria-pressed', String(latch.kind !== 'off'));
    ctrl.setAttribute('aria-label', latch.kind === 'locked' ? 'Control locked' : 'Control');
    ctrl.title = latch.kind === 'locked' ? 'Tap to unlock Ctrl' : 'Double-tap to lock Ctrl';
  }
  const send = (text: string) => {
    setLatch(consume(latch));
    term.input(text);
  };
  for (const [key, label] of keys) {
    const button = key === 'Ctrl' ? ctrl : document.createElement('button');
    button.type = 'button';
    button.setAttribute('aria-label', label);
    button.textContent = key;
    button.addEventListener('pointerdown', event => event.preventDefault());
    button.addEventListener('click', () => {
      if (key === 'Ctrl') {
        term.focus();
        setLatch(tapCtrl(latch, performance.now()));
      } else {
        send(keySequence(key, latch.kind !== 'off', !!term.modes?.applicationCursorKeysMode));
      }
    });
    strip.append(button);
  }

  function modified(event: Event, key: string) {
    if (latch.kind === 'off') return;
    const text = ctrlText(key);
    if (text === null) { setLatch(consume(latch)); return; }
    event.preventDefault();
    event.stopImmediatePropagation();
    send(text);
  }
  const capture = { signal, capture: true };
  element.addEventListener('keydown', event => {
    if (latch.kind === 'off' || event.isComposing || event.keyCode === 229 || event.metaKey || event.altKey || event.ctrlKey) return;
    if (event.key.length === 1) modified(event, event.key);
    else if (!['Control', 'Alt', 'Meta', 'Shift'].includes(event.key)) setLatch(consume(latch));
  }, capture);
  // Mobile keyboards often emit only insertText, with no identifiable keydown.
  for (const type of ['beforeinput', 'input']) {
    element.addEventListener(type, event => {
      if (event instanceof InputEvent && event.inputType === 'insertText' && event.data && !event.isComposing
        && (type === 'input' || event.cancelable)) modified(event, event.data);
    }, capture);
  }
  const reset = () => setLatch(off);
  element.addEventListener('focusout', reset, { signal });
  window.addEventListener('blur', reset, { signal });
  reset();

  const changes = new MutationObserver(() => sync());
  const sync = () => {
    changes.disconnect();
    changes.observe(panel, { childList: true });
    if (!media.matches || !panel.clientWidth || panel.clientWidth > 900) {
      strip.remove();
      reset();
      return;
    }
    // Keep BB's Enter and More buttons in the same row, including its paste and keyboard toggles.
    const native = panel.querySelector<HTMLElement>(':scope > [data-terminal-mobile-controls]');
    const row = native?.lastElementChild;
    const host = row?.querySelector('[aria-label="More terminal keys"]') ? row : panel;
    if (strip.parentElement !== host) {
      if (host === panel) host.append(strip);
      else host.prepend(strip);
    }
    const enter = native?.querySelector<HTMLButtonElement>('button[aria-label="Enter"]');
    if (enter) changes.observe(enter, { attributeFilter: ['disabled'] });
    const disabled = enter?.disabled ?? false;
    if (disabled) reset();
    for (const button of strip.querySelectorAll('button')) {
      if (button.disabled !== disabled) button.disabled = disabled;
    }
  };
  const resize = new ResizeObserver(sync);
  resize.observe(panel);
  media.addEventListener('change', sync, { signal });
  sync();
  return () => {
    controller.abort();
    changes.disconnect();
    resize.disconnect();
    strip.remove();
  };
}
