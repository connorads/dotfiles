import { useCallback, useEffect, useRef, useState } from 'react';
import { definePluginApp, useBbContext, useSdk } from '@get-bb/plugin-sdk/app';
import { ComposerCompanion } from './composer-companion.tsx';
import { HistoryPopup } from './history-popup.tsx';
import { remapMentions } from './mention-mapping.ts';
import { Notice } from './notice.tsx';
import { OutlinePopup } from './outline-popup.tsx';
import { isRecord, type TextMention } from './prompt-input.ts';
import { firstLine } from './prompt-list.ts';
import { editedInput, type Prompt } from './rewind.ts';
import { stashDraft, StashClient } from './stash-draft.tsx';
import { StashPopup } from './stash-popup.tsx';
import { loadPrompts } from './thread-events.ts';
import { errorMessage } from './use-load.ts';
import './app.css';

// BB hardcodes these key handlers, so the plugin re-dispatches the keys BB already understands.
// The question box placeholder is the only stable marker BB renders on it.
const QUESTION_PLACEHOLDER = 'Type your own answer…';

const isComposer = (el: HTMLElement) => el.closest('[data-promptbox] [contenteditable="true"]') !== null;
const isQuestion = (el: HTMLElement) => el instanceof HTMLTextAreaElement && el.placeholder === QUESTION_PLACEHOLDER;

function redispatch(target: HTMLElement, init: KeyboardEventInit) {
  target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true, ...init }));
}

function keydown(event: KeyboardEvent) {
  if (event.key !== 'Enter' || event.isComposing || event.metaKey || event.ctrlKey || event.shiftKey) return;
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  if (event.altKey && isComposer(target)) {
    event.preventDefault(); event.stopImmediatePropagation();
    redispatch(target, { shiftKey: true });
  } else if (isQuestion(target)) {
    event.preventDefault(); event.stopImmediatePropagation();
    if (event.altKey) document.execCommand('insertText', false, '\n');
    else redispatch(target, { metaKey: true });
  }
}

const DOUBLE_ESCAPE_MS = 500;
let armedAt: number | null = null;
const REWIND_EVENT = 'composer-keys:rewind';

// BB's composer answers an unclaimed Escape by blurring itself. Other Escape uses
// (mention menu, voice input) keep focus, so a blur marks the Escape as ours.
// Running: stop the run. Idle and empty: a second Escape, which lands on <body>, opens the rewind picker.
function escape(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.isComposing
    || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  if (armedAt !== null && target === document.body && event.timeStamp - armedAt <= DOUBLE_ESCAPE_MS) {
    armedAt = null;
    window.dispatchEvent(new Event(REWIND_EVENT));
    return;
  }
  armedAt = null;
  if (!isComposer(target) || document.activeElement === target) return;
  const stop = target.closest('[data-promptbox]')?.querySelector<HTMLButtonElement>('button[aria-label="Stop run"]');
  if (stop) {
    stop.click();
    target.focus();
  } else if (target.textContent?.trim() === '') {
    armedAt = event.timeStamp;
  }
}

// Threads and skills go by their name, which can differ from the text that stands for them.
const mentionNames = (text: string, mentions: readonly TextMention[]) => mentions.map(({ start, end, resource }) =>
  isRecord(resource) && typeof resource.label === 'string' ? `@${resource.label}` : text.slice(start, end)).join(', ');

type View = { kind: 'closed' } | { kind: 'list' } | { kind: 'edit'; draft: string; mentions: readonly TextMention[] };
const editing = (prompt: Prompt): View => ({ kind: 'edit', draft: prompt.text, mentions: prompt.mentions });

// Lists the thread's user prompts. Enter edits one and rewinds the thread from it;
// f forks a new thread from just before it.
function RewindPicker() {
  const { threadId } = useBbContext();
  const sdk = useSdk();
  const [view, setView] = useState<View>({ kind: 'closed' });
  // null while a load is in flight.
  const [prompts, setPrompts] = useState<Prompt[] | null>(null);
  const [index, setIndex] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const list = useRef<HTMLOListElement>(null);
  const origin = useRef<HTMLElement | null>(null);
  const load = useRef(0);
  // A fork whose open failed. Retrying the same prompt opens it rather than forking again.
  const forked = useRef<{ seq: number; id: string } | null>(null);
  const prompt = prompts?.[index];
  const count = prompts?.length ?? 0;
  const loadFailed = prompts === null && error !== null;

  const reload = useCallback(() => {
    if (!threadId) return;
    // Only the latest load lands, so the list never holds another load's prompts.
    const token = ++load.current;
    setError(null);
    setPrompts(null);
    loadPrompts(sdk, threadId)
      .then(found => { if (token === load.current) { setPrompts(found); setIndex(found.length - 1); } })
      .catch((cause: unknown) => { if (token === load.current) setError(errorMessage(cause)); });
  }, [sdk, threadId]);

  useEffect(() => {
    const open = () => {
      if (!threadId) return;
      origin.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      forked.current = null;
      setView({ kind: 'list' });
      reload();
    };
    window.addEventListener(REWIND_EVENT, open);
    return () => window.removeEventListener(REWIND_EVENT, open);
  }, [reload, threadId]);

  const close = useCallback(() => { setView({ kind: 'closed' }); setBusy(false); }, []);
  // An action error belongs to the view it came from.
  const show = useCallback((next: View) => { setView(next); setError(null); }, []);

  useEffect(() => {
    if (view.kind === 'closed') { origin.current?.focus(); origin.current = null; }
    else if (view.kind === 'list') list.current?.focus();
  }, [view.kind]);

  const run = useCallback(async (action: () => Promise<unknown>) => {
    setBusy(true); setError(null);
    try { await action(); close(); }
    catch (cause) { setError(errorMessage(cause)); setBusy(false); }
  }, [close]);

  const rewind = useCallback((draft: string, mentions: readonly TextMention[]) => {
    if (!threadId || !prompt || draft.trim() === '') return;
    void run(() => sdk.threads.editMessage({
      threadId, operationId: crypto.randomUUID(), expectedRequestSequence: prompt.seq,
      input: editedInput(prompt, draft, mentions) as never,
    }));
  }, [prompt, run, sdk, threadId]);

  const fork = useCallback(() => {
    if (!threadId || !prompt) return;
    void run(async () => {
      if (forked.current?.seq !== prompt.seq) {
        const { id } = await sdk.threads.fork({ sourceThreadId: threadId, sourceSeqEnd: prompt.seq });
        forked.current = { seq: prompt.seq, id };
      }
      try { await sdk.threads.open({ threadId: forked.current.id, file: null }); }
      catch (cause) { throw new Error(`The fork exists but did not open: ${errorMessage(cause)} Fork again to open it.`); }
    });
  }, [prompt, run, sdk, threadId]);

  useEffect(() => {
    if (view.kind !== 'list') return;
    const keydown = (event: KeyboardEvent) => {
      if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
      const move = event.key === 'ArrowUp' || event.key === 'k' ? -1 : event.key === 'ArrowDown' || event.key === 'j' ? 1
        : event.key === 'Home' ? -count : event.key === 'End' ? count : 0;
      if (event.target instanceof HTMLElement && event.target.closest('button')) return;
      if (move === 0 && !['Enter', 'Escape', 'f'].includes(event.key)) return;
      event.preventDefault(); event.stopImmediatePropagation();
      if (busy) return;
      if (move !== 0) setIndex(i => Math.min(Math.max(i + move, 0), count - 1));
      else if (event.key === 'Escape') close();
      else if (event.key === 'Enter' && loadFailed) reload();
      else if (event.key === 'Enter' && prompt) show(editing(prompt));
      else if (event.key === 'f') fork();
    };
    document.addEventListener('keydown', keydown, true);
    return () => document.removeEventListener('keydown', keydown, true);
  }, [busy, close, count, fork, loadFailed, prompt, reload, show, view.kind]);

  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [index, view.kind]);

  if (view.kind === 'closed') return null;
  // A pending rewind or fork still lands after the picker closes, so it stays open until the action settles.
  return <div className="ck-backdrop" onMouseDown={() => { if (!busy) close(); }}>
    <div className="ck-picker" role="dialog" aria-label="Rewind" aria-modal="true" onMouseDown={e => e.stopPropagation()}>
      <header>Rewind{prompt && view.kind === 'edit' ? ` from message ${index + 1}` : ''}</header>
      {view.kind === 'list'
        ? <ol ref={list} role="listbox" aria-label="Your messages" tabIndex={-1} onKeyDown={event => {
          if (event.defaultPrevented || event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.altKey || (event.target instanceof HTMLElement && event.target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) || busy) return;
          if (event.key === 'q' || event.key === 'Q') { event.preventDefault(); event.stopPropagation(); close(); }
        }}>
          {prompts?.map((p, i) => <li key={p.seq} role="option" aria-selected={i === index}
            onMouseEnter={() => setIndex(i)} onClick={() => { setIndex(i); show(editing(p)); }}>
            <span className="ck-num">{i + 1}</span><span className="ck-text">{firstLine(p.text) || '(no text)'}</span>
          </li>)}
          {!error && (prompts === null ? <li className="ck-empty">Loading…</li>
            : count === 0 && <li className="ck-empty">No messages to rewind yet.</li>)}
        </ol>
        : <textarea autoFocus value={view.draft} disabled={busy} aria-label="Edited message"
          onChange={e => {
            const { value, selectionStart } = e.target;
            setView({ kind: 'edit', draft: value, mentions: remapMentions(view.draft, value, view.mentions, selectionStart) });
          }}
          onKeyDown={e => {
            e.stopPropagation();
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Escape') { e.preventDefault(); show({ kind: 'list' }); }
            else if (e.key === 'Enter' && !e.shiftKey && !e.altKey) { e.preventDefault(); rewind(view.draft, view.mentions); }
            else if (e.key === 'Enter' && e.altKey) { e.preventDefault(); document.execCommand('insertText', false, '\n'); }
          }} />}
      {view.kind === 'edit' && view.mentions.length > 0 && <p className="ck-mentions">Keeps {mentionNames(view.draft, view.mentions)}</p>}
      {error && <p className="ck-error" role="alert">{error}</p>}
      <div className="ck-actions">
        {view.kind === 'list' ? <>
          {loadFailed
            ? <button type="button" onClick={reload}>Try again</button>
            : <>
              <button type="button" disabled={busy || !prompt} onClick={() => prompt && show(editing(prompt))}>Edit and rewind</button>
              <button type="button" disabled={busy || !prompt} onClick={fork}>Fork</button>
            </>}
        </> : <>
          <button type="button" disabled={busy || view.draft.trim() === ''} onClick={() => rewind(view.draft, view.mentions)}>Rewind</button>
          <button type="button" disabled={busy} onClick={() => show({ kind: 'list' })}>Back</button>
        </>}
        <button type="button" disabled={busy} onClick={close}>Close</button>
      </div>
      <footer>{view.kind === 'list'
        ? busy ? 'Forking…' : loadFailed ? 'Enter try again · Q/Esc close'
          : '↑↓/jk move · Home/End ends · Enter edit and rewind · f fork from here · Q/Esc close'
        : busy ? 'Rewinding…' : 'Enter rewind · Alt/Shift+Enter newline · Esc back'}</footer>
    </div>
  </div>;
}

function ComposerKeys() {
  useEffect(() => {
    document.addEventListener('keydown', keydown, true);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('keydown', keydown, true);
      document.removeEventListener('keydown', escape);
    };
  }, []);
  return <><RewindPicker /><StashClient /><Notice /></>;
}

const openRewind = () => { window.dispatchEvent(new Event(REWIND_EVENT)); };

export default definePluginApp(app => {
  app.composer.customize({ id: 'rewind', plusMenu: [{ id: 'open', label: 'Rewind…', icon: 'History', run: openRewind }] });
  app.composer.customize({
    id: 'prompts',
    scopes: ['thread', 'new-thread'],
    banners: [{ id: 'companion', chrome: 'bare', component: ComposerCompanion }],
    experimental_popups: [
      { id: 'history', label: 'Prompt history', component: HistoryPopup },
      { id: 'outline', label: 'Prompt outline', component: OutlinePopup },
      { id: 'stash', label: 'Stashed prompts', component: StashPopup },
    ],
    plusMenu: [
      { id: 'history', label: 'Prompt history…', icon: 'Search', run: ({ composer }) => { composer.experimental_openPopup('history'); } },
      { id: 'outline', label: 'Prompt outline…', icon: 'ListView', disabled: composer => composer.scope.kind !== 'thread',
        run: ({ composer }) => { composer.experimental_openPopup('outline'); } },
      { id: 'stash', label: 'Stash prompt', icon: 'Archive', disabled: composer => composer.isEmpty, run: ({ composer }) => stashDraft(composer) },
      { id: 'stash-list', label: 'Stashed prompts…', icon: 'ArchiveRestore', run: ({ composer }) => { composer.experimental_openPopup('stash'); } },
    ],
  });
  app.composer.experimental_registerCommand({ id: 'history', title: 'Search prompt history', run: ({ composer }) => { composer.experimental_openPopup('history'); } });
  app.composer.experimental_registerCommand({ id: 'outline', title: 'Show prompt outline', defaultShortcut: { key: 'j', alt: true },
    run: ({ composer }) => { composer.experimental_openPopup('outline'); } });
  // Not Alt+S. Skill Loader defaults to it, and BB unbinds both plugins when their defaults clash.
  app.composer.experimental_registerCommand({ id: 'stash', title: 'Stash prompt', defaultShortcut: { key: 'x', alt: true },
    run: ({ composer }) => stashDraft(composer) });
  app.composer.experimental_registerCommand({ id: 'stash-list', title: 'Show stashed prompts', defaultShortcut: { key: 's', alt: true, shift: true },
    run: ({ composer }) => { composer.experimental_openPopup('stash'); } });
  app.slots.experimental_appOverlay({ id: 'composer-keys', component: ComposerKeys });
});
