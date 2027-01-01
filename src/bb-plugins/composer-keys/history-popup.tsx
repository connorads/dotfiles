import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useComposer, useSdk } from '@get-bb/plugin-sdk/app';
import { projectOf } from './attachment-project.ts';
import { notify } from './notice.tsx';
import { mergeAttachments, sameText, type Draft } from './prompt-input.ts';
import { activeAfter, historyEntries, matchingEntries, relativeTime, type HistoryRow } from './prompt-list.ts';
import { PromptPicker } from './prompt-picker.tsx';
import { errorMessage, useLoad } from './use-load.ts';

const PAGE_SIZE = '200';
const SEND = '[data-promptbox-submit-group], [data-promptbox-submit-action]';

const attached = ({ attachments }: Draft) => `${attachments.length} attached`;

// Mentions read as their name, as they do in the composer.
function PreviewText({ text, mentions }: Draft) {
  let end = 0;
  return <>{mentions.map(mention => {
    const before = text.slice(end, mention.from);
    end = mention.to;
    return <span key={mention.from}>{before}<mark>@{mention.label.replace(/^@/, '')}</mark></span>;
  })}{text.slice(end)}</>;
}

interface Older { rows: readonly HistoryRow[]; cursor: string | null }

// Search across every sent prompt. The active one covers the editor until it is kept or dropped.
// The draft underneath only changes when a prompt is kept, so a reload or a late reply cannot lose it.
export function HistoryPopup() {
  const composer = useComposer();
  const sdk = useSdk();
  const root = useRef<HTMLDivElement>(null);
  const [original] = useState<Draft>(() => composer.draft);
  const [cover, setCover] = useState<Element | null>(null);
  // Closing returns focus to the editor, which must not count as going back to it.
  const closed = useRef(false);
  const searched = useRef(false);
  const [query, setQuery] = useState('');
  const [wanted, setWanted] = useState<string | null>(null);
  const [older, setOlder] = useState<Older | null>(null);
  const [olderError, setOlderError] = useState<string | null>(null);
  // Why the active prompt could not be kept. The composer then shows the draft again, as that is what Send sends.
  const [conflict, setConflict] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [page, projectId] = await Promise.all([sdk.experimental_promptHistory.list({ limit: PAGE_SIZE }), projectOf(sdk, composer)]);
    return { ...page, projectId };
  }, [composer, sdk]);
  const [state, reload] = useLoad(load);
  const loaded = state.kind === 'ready' ? state.value : null;
  const projectId = loaded?.projectId ?? null;
  const cursor = older ? older.cursor : loaded?.nextCursor ?? null;
  const entries = useMemo(() => historyEntries([...loaded?.entries ?? [], ...older?.rows ?? []]), [loaded, older]);
  const shown = useMemo(() => matchingEntries(entries, query), [entries, query]);
  const active = activeAfter(shown.map(entry => entry.id), wanted);
  const preview = conflict === null ? shown.find(entry => entry.id === active)?.draft ?? null : null;

  const close = useCallback(() => {
    closed.current = true;
    composer.experimental_closePopup();
  }, [composer]);

  const keep = useCallback((kept: Draft | null) => {
    let changed = false;
    try {
      if (kept) composer.replace(current => {
        changed = !sameText(current, original);
        return changed ? current : { ...kept, attachments: mergeAttachments(current.attachments, kept.attachments, projectId) };
      });
    } catch (cause) { setConflict(errorMessage(cause)); return; }
    if (changed) notify('Your draft changed while you searched, so it stays as it is.');
    close();
  }, [close, composer, original, projectId]);

  // The editor's own box is the one that scrolls, so the preview covers the box around it.
  useLayoutEffect(() => {
    setCover(root.current?.closest('[data-promptbox]')?.querySelector('[data-promptbox-editor-scroll]')?.parentElement ?? null);
  }, []);

  // Going back to the editor keeps what it shows. So does Send, before BB reads the draft.
  useEffect(() => {
    const form = root.current?.closest<HTMLElement>('[data-promptbox]');
    if (!form) return;
    const isOn = (event: Event, selector: string) => event.target instanceof Element && event.target.closest(selector) !== null;
    const leave = () => { if (!closed.current) keep(preview); };
    // BB's + menu returns focus to the editor while the popup opens, before the search field has had it.
    searched.current ||= root.current?.contains(document.activeElement) ?? false;
    const focusin = (event: FocusEvent) => {
      if (event.target instanceof Node && root.current?.contains(event.target)) { searched.current = true; closed.current = false; }
      else if (searched.current && isOn(event, '[contenteditable="true"]')) leave();
    };
    const pointerdown = (event: Event) => { if (isOn(event, SEND)) leave(); };
    const keydown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      // BB closes the popup on any Escape in the composer.
      if (event.key === 'Escape') closed.current = true;
      else if ((event.key === 'Enter' || event.key === ' ') && isOn(event, SEND)) leave();
    };
    form.addEventListener('focusin', focusin);
    form.addEventListener('pointerdown', pointerdown, true);
    form.addEventListener('keydown', keydown, true);
    return () => {
      form.removeEventListener('focusin', focusin);
      form.removeEventListener('pointerdown', pointerdown, true);
      form.removeEventListener('keydown', keydown, true);
    };
  }, [keep, preview]);
  useEffect(() => composer.onSubmitted(close), [close, composer]);

  const loadingOlder = useRef(false);
  const loadOlder = () => {
    if (cursor === null || loadingOlder.current) return;
    loadingOlder.current = true;
    setOlderError(null);
    sdk.experimental_promptHistory.list({ limit: PAGE_SIZE, cursor }).then(
      page => { setOlder(current => ({ rows: [...current?.rows ?? [], ...page.entries], cursor: page.nextCursor })); },
      (cause: unknown) => { setOlderError(errorMessage(cause)); },
    ).finally(() => { loadingOlder.current = false; });
  };
  const select = (id: string) => { setWanted(id); setConflict(null); };

  const now = Date.now();
  return <>
    <PromptPicker root={root} label="Prompt history" query={query} onQuery={next => { setQuery(next); setConflict(null); }} active={active} onActive={select}
      rows={shown.map(({ id, createdAt, draft, snippet }) => ({ id, main: snippet.text || attached(draft), detail: relativeTime(createdAt, now) }))}
      onChoose={id => { select(id); keep(shown.find(entry => entry.id === id)?.draft ?? null); }}
      onClose={close}
      empty={state.kind === 'loading' ? 'Loading…' : entries.length === 0 ? 'No sent prompts yet.' : 'No prompts match.'}
      error={state.kind === 'failed' ? state.reason : conflict ?? olderError} onRetry={state.kind === 'failed' ? reload : undefined}
      more={cursor !== null && <button type="button" className="ck-more" onClick={loadOlder}>Load older</button>}
      onEnd={loadOlder} footer="↑↓ preview · Enter keep · Esc back to draft" />
    {cover && preview && createPortal(
      <div className="ck-preview" role="note" aria-label="Previewed prompt" onClick={() => { keep(preview); }}>
        <PreviewText {...preview} />
        {preview.attachments.length > 0 && <p className="ck-detail">{attached(preview)}</p>}
      </div>, cover)}
  </>;
}
