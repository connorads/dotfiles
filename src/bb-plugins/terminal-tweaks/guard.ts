interface Paste {
  kind: 'safe' | 'tabs' | 'multiline' | 'controls' | 'breakout';
  text: string;
}

export type Review = (paste: Paste, signal: AbortSignal) => Promise<boolean>;

function visibleControl(char: string): string {
  const code = char.charCodeAt(0);
  if (code < 32) return String.fromCharCode(0x2400 + code);
  if (code === 127) return '␡';
  return '⟨U+' + code.toString(16).toUpperCase().padStart(4, '0') + '⟩';
}

const ESC = String.fromCharCode(0x1b);
const CSI = String.fromCharCode(0x9b);

function isControlChar(code: number): boolean {
  return (code <= 0x08) || (code >= 0x0b && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)
    || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
}

/** The preview and the terminal receive identical text, even after confirmation. */
export function classifyPaste(raw: string): Paste {
  const lines = raw.replace(/\r\n?|[\u2028\u2029]/g, '\n');
  let end = lines.length;
  while (lines[end - 1] === '\n') end--;
  const body = lines.slice(0, end);
  let text = '';
  for (let i = 0; i < body.length; i++) {
    const code = body.charCodeAt(i);
    text += isControlChar(code) ? visibleControl(body[i]!) : body[i]!;
  }
  if (text !== body) {
    const breakout = body.includes(`${ESC}[201~`) || body.includes(`${CSI}201~`);
    return { kind: breakout ? 'breakout' : 'controls', text };
  }
  if (text.includes('\n')) return { kind: 'multiline', text };
  return { kind: text.includes('\t') ? 'tabs' : 'safe', text };
}

export async function reviewedPaste(raw: string, review: Review, signal = new AbortController().signal) {
  const paste = classifyPaste(raw);
  if (!paste.text || signal.aborted) return null;
  if (paste.kind !== 'safe' && !await review(paste, signal)) return null;
  return signal.aborted ? null : paste.text;
}

/** BB shortcuts and the context menu call paste directly. Browser events bypass that method. */
export function guardPastes(term: { paste: (text: string) => void }, element: EventTarget, review: Review) {
  const controller = new AbortController();
  const original = term.paste;
  const guarded = (text: string) => {
    void reviewedPaste(text, review, controller.signal).then(result => {
      if (result && !controller.signal.aborted && (!('isConnected' in element) || element.isConnected)) {
        original.call(term, result);
      }
    });
  };
  term.paste = guarded;
  element.addEventListener('paste', event => {
    if (!(event instanceof ClipboardEvent) || !event.clipboardData) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    guarded(event.clipboardData.getData('text/plain'));
  }, { capture: true, signal: controller.signal });
  return () => {
    controller.abort();
    if (term.paste === guarded) term.paste = original;
  };
}
