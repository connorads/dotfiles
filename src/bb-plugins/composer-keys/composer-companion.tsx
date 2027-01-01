import { useEffect, useRef, useState } from 'react';
import { useComposer, useRealtime, useRealtimeConnectionState, useSdk } from '@get-bb/plugin-sdk/app';
import { REFUSED_CHANNEL } from './contracts.ts';
import { isRecord } from './prompt-input.ts';
import { recallRefused } from './recall.ts';

// Nothing before the caret, not even an empty line. Shift+Up selects text anywhere else.
function caretAtStart(editor: Element) {
  const selection = getSelection();
  if (!selection?.isCollapsed || !selection.anchorNode || !editor.contains(selection.anchorNode)) return false;
  const { anchorNode, anchorOffset } = selection;
  const first = editor.firstElementChild;
  if (anchorNode === editor ? anchorOffset > 0 : first !== null && !first.contains(anchorNode)) return false;
  const before = document.createRange();
  before.selectNodeContents(editor);
  before.setEnd(anchorNode, anchorOffset);
  const content = before.cloneContents();
  return content.textContent === '' && content.querySelector('br, [contenteditable="false"]') === null;
}

// Sits unseen beside each composer. It owns Shift+Up there, and brings back prompts a usage limit refused.
export function ComposerCompanion() {
  const composer = useComposer();
  const sdk = useSdk();
  const connection = useRealtimeConnectionState();
  const anchor = useRef<HTMLSpanElement>(null);
  // The last request announced as refused. A new one starts a new check.
  const [refused, setRefused] = useState<string | null>(null);
  const threadId = composer.scope.kind === 'thread' ? composer.scope.threadId : null;

  useRealtime(REFUSED_CHANNEL, payload => {
    if (isRecord(payload) && payload.threadId === threadId && typeof payload.requestId === 'string') setRefused(payload.requestId);
  });
  useEffect(() => {
    if (connection !== 'connected' || threadId === null) return;
    const check = new AbortController();
    // A failed check changes nothing. The prompt is still in the timeline, and reconnecting checks again.
    recallRefused(sdk, composer, threadId, check.signal).catch(() => undefined);
    return () => { check.abort(); };
  }, [composer, connection, refused, sdk, threadId]);

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== 'ArrowUp' || !event.shiftKey || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
      const editor = event.target instanceof HTMLElement ? event.target.closest('[data-promptbox] [contenteditable="true"]') : null;
      if (!editor || !anchor.current?.closest('[data-promptbox-shell]')?.contains(editor) || !caretAtStart(editor)) return;
      composer.experimental_openPopup('history');
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    document.addEventListener('keydown', keydown, true);
    return () => { document.removeEventListener('keydown', keydown, true); };
  }, [composer]);

  return <span ref={anchor} hidden />;
}
