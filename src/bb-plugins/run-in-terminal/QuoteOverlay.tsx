import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useComposers, experimental_copyToClipboard } from '@get-bb/plugin-sdk/app';
import { watchTerminals, type Disposable } from '../terminal-tweaks/xterm.ts';
import { deliverQuote, quoteText } from './quote.ts';
import { QuotePill } from './QuotePill.tsx';

interface Selectable {
  getSelection(): string;
  clearSelection(): void;
  onSelectionChange(listener: () => void): Disposable;
}

function selectable(term: object): term is Selectable {
  return 'getSelection' in term && typeof term.getSelection === 'function'
    && 'onSelectionChange' in term && typeof term.onSelectionChange === 'function'
    && 'clearSelection' in term && typeof term.clearSelection === 'function';
}

interface Source {
  term: Selectable;
  element: HTMLElement;
  threadId: string | null;
}

const messages = {
  draft: 'Quoted in the chat draft',
  clipboard: 'Quote copied to clipboard',
  failed: 'Could not copy the quote. The selection is still available.',
};

export function QuoteOverlay() {
  const [source, setSource] = useState<Source | null>(null);
  const [toast, setToast] = useState<{ message: string } | null>(null);
  useEffect(() => watchTerminals((element, { term, threadId }) => {
    if (!selectable(term)) return () => {};
    const target = { term, element, threadId };
    const dismiss = () => setSource(current => current === target ? null : current);
    const update = () => term.getSelection().trim() ? setSource(target) : dismiss();
    const subscription = term.onSelectionChange(update);
    // xterm suppresses change events when the same range is selected again.
    let frame = 0;
    const afterSelection = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    };
    element.addEventListener('pointerup', afterSelection);
    update();
    return () => {
      cancelAnimationFrame(frame);
      element.removeEventListener('pointerup', afterSelection);
      subscription.dispose();
      dismiss();
    };
  }), []);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 3000);
    return () => clearTimeout(timer);
  }, [toast]);

  return <>
    {source && createPortal(<QuoteAction source={source} notify={setToast} />, source.element)}
    {toast && <p role="status" className="run-in-terminal-notice">{toast.message}</p>}
  </>;
}

// Subscribe to composer changes only while a selection is visible.
function QuoteAction({ source, notify }: { source: Source; notify: (toast: { message: string }) => void }) {
  const drafts = useComposers();
  async function quote(mode: 'formatted' | 'bare') {
    if (!source.element.isConnected) return;
    const selection = source.term.getSelection();
    const text = quoteText(selection, mode);
    if (!text) return;
    const result = await deliverQuote(source.threadId, text, drafts, value => experimental_copyToClipboard({ text: value }));
    if (result !== 'failed' && source.element.isConnected && source.term.getSelection() === selection) {
      source.term.clearSelection();
    }
    notify({ message: messages[result] });
  }

  // xterm consumes keystrokes before they reach BB's global command bindings.
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (!event.ctrlKey || !event.shiftKey || event.metaKey || event.code !== 'KeyY' || event.isComposing) return;
      if (!source.term.getSelection().trim()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) void quote(event.altKey ? 'bare' : 'formatted');
    }
    source.element.addEventListener('keydown', onKey, true);
    return () => source.element.removeEventListener('keydown', onKey, true);
  }, [source, drafts, notify]);

  return <QuotePill onQuote={mode => void quote(mode)} />;
}
