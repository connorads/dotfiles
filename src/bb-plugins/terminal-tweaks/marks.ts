import type { Disposable, XTerm } from './xterm.ts';

export type Phase =
  | { kind: 'idle' | 'prompt' | 'command' }
  | { kind: 'running'; start: number | null }
  | { kind: 'finished'; exit: number; ms: number | null };

/** xterm handles OSC framing and split writes. C starts execution, B starts editing. */
export function advance(phase: Phase, body: string, now: number | null): Phase {
  const [event, code] = body.split(';', 2);
  const idle = { kind: 'idle' } as const;
  switch (event) {
    case 'A': return /;k=s(?:;|$)/.test(body) ? phase : { kind: 'prompt' };
    case 'B': return phase.kind === 'prompt' ? { kind: 'command' } : phase;
    case 'C':
      if (phase.kind === 'prompt' || phase.kind === 'command') return { kind: 'running', start: now };
      break;
    case 'D':
      if (phase.kind !== 'running' || !/^-?\d+$/.test(code) || !Number.isSafeInteger(Number(code))) return idle;
      return {
        kind: 'finished', exit: Number(code),
        ms: now === null || phase.start === null ? null : Math.max(0, Math.round(now - phase.start)),
      };
  }
  return phase.kind === 'finished' ? idle : phase;
}

export function markLabel(exit: number, ms: number | null) {
  const status = 'Exit ' + exit;
  if (ms === null) return status;
  return status + ' · ' + (ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(2) + ' s');
}

interface Marker extends Disposable {
  readonly line: number;
  onDispose(listener: () => void): Disposable;
}

interface MarkTerminal extends XTerm {
  readonly buffer: { active: { type: string } };
  registerMarker(): Marker | undefined;
  registerDecoration(options: { marker: Marker }): {
    onRender(listener: (element: HTMLElement) => void): Disposable;
  } | undefined;
}

function supportsMarks(term: XTerm): term is MarkTerminal {
  return 'registerMarker' in term && typeof term.registerMarker === 'function'
    && 'registerDecoration' in term && typeof term.registerDecoration === 'function'
    && 'buffer' in term && typeof term.buffer === 'object' && term.buffer !== null && 'active' in term.buffer;
}

export function trackMarks(term: XTerm, element: HTMLElement, replaying: (() => boolean) | null) {
  if (!supportsMarks(term)) return () => {};
  let phase: Phase = { kind: 'idle' };
  let prompt: Marker | undefined;
  const marks = new Set<Marker>();
  element.classList.add('bb-terminal-gutter');
  const osc = term.parser.registerOscHandler(133, body => {
    if (term.buffer.active.type !== 'normal') return false;
    const next = advance(phase, body, replaying?.() === false ? performance.now() : null);
    if (phase === next) return false;
    phase = next;
    if (next.kind === 'prompt') {
      prompt?.dispose();
      prompt = term.registerMarker();
    } else if (next.kind === 'idle') {
      prompt?.dispose();
      prompt = undefined;
    } else if (next.kind === 'finished' && prompt) {
      const marker = prompt;
      prompt = undefined;
      const decoration = term.registerDecoration({ marker });
      if (!decoration) { marker.dispose(); return false; }
      for (const old of marks) {
        if (old.line === marker.line) old.dispose();
      }
      marks.add(marker);
      marker.onDispose(() => marks.delete(marker));
      if (marks.size > 2000) marks.values().next().value?.dispose();
      const label = markLabel(next.exit, next.ms);
      decoration.onRender(dot => {
        if (dot.title === label) return;
        dot.classList.add('bb-terminal-dot');
        dot.dataset.status = next.exit === 0 ? 'success' : 'error';
        dot.title = label;
        dot.setAttribute('role', 'img');
        dot.setAttribute('aria-label', label);
      });
    }
    return false;
  });
  return () => {
    osc.dispose();
    prompt?.dispose();
    for (const marker of marks) marker.dispose();
    element.classList.remove('bb-terminal-gutter');
  };
}
