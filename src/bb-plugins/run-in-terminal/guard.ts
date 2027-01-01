// BB's server bundler rejects imports outside the plugin directory, so this copies
// classifyPaste from ../terminal-tweaks/guard.ts. guard.test.ts fails if they differ.

interface Paste {
  kind: 'safe' | 'tabs' | 'multiline' | 'controls' | 'breakout';
  text: string;
}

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

/** Classifies a paste and replaces its control characters with visible text. */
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
