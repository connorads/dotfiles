import { useCallback, useState, type KeyboardEvent } from 'react';
import { useComposer, useRealtime, useRpc, useSdk } from '@get-bb/plugin-sdk/app';
import { projectOf } from './attachment-project.ts';
import { STASH_CHANNEL, type rpcContract, type StashEntry } from './contracts.ts';
import { notify } from './notice.tsx';
import { appendDraft } from './prompt-input.ts';
import { activeAfter, firstLine, lineCount, relativeTime, snippet } from './prompt-list.ts';
import { PromptPicker } from './prompt-picker.tsx';
import { errorMessage, useLoad } from './use-load.ts';

const GONE = 'That prompt has gone, or another window is using it.';

const title = ({ draft }: StashEntry) => firstLine(draft.text) || `${draft.attachments.length} attached`;

// Prompts set aside in any thread. Choosing one moves it here.
export function StashPopup() {
  const composer = useComposer();
  const sdk = useSdk();
  const rpc = useRpc<typeof rpcContract>();
  const [query, setQuery] = useState('');
  const [wanted, setWanted] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => (await rpc.call('stash_list', {})).entries, [rpc]);
  const [state, reload] = useLoad(load);
  useRealtime(STASH_CHANNEL, reload);

  const entries = state.kind === 'ready' ? state.value : [];
  const shown = entries.filter(entry => query.trim() === '' || snippet(entry.draft.text, query) !== null);
  const active = activeAfter(shown.map(entry => entry.id), wanted);

  const move = (id: string | null) => { setWanted(id); setConfirming(null); };

  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setConfirming(null);
    try { await action(); }
    catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
    reload();
  };

  const use = (id: string) => void run(async () => {
    const { claimed } = await rpc.call('stash_claim', { id });
    if (!claimed) { setError(GONE); return; }
    const { claim, entry: { draft } } = claimed;
    try {
      const projectId = draft.attachments.length === 0 ? null : await projectOf(sdk, composer);
      composer.replace(current => appendDraft(current, draft, projectId));
    } catch (cause) {
      // Frees the prompt at once. If this fails too, the claim runs out by itself.
      await rpc.call('stash_settle', { id, claim, used: false }).catch(() => undefined);
      throw cause;
    }
    composer.experimental_closePopup();
    await rpc.call('stash_settle', { id, claim, used: true })
      .catch(() => { notify('Prompt added. It may still be in the stash too.'); });
  });

  const remove = (id: string) => {
    setWanted(id);
    if (confirming !== id) { setConfirming(id); return; }
    // The row below takes over, or the one above at the end of the list.
    const at = shown.findIndex(entry => entry.id === id);
    setWanted((shown[at + 1] ?? shown[at - 1])?.id ?? null);
    void run(async () => { await rpc.call('stash_delete', { id }); });
  };

  const onKey = (event: KeyboardEvent) => {
    if (event.key !== 'd' || !event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat && active !== null) remove(active);
  };

  const now = Date.now();
  return <PromptPicker label="Stashed prompts" query={query} onQuery={next => { setQuery(next); setConfirming(null); }}
    active={active} onActive={move} onChoose={use} onClose={() => { composer.experimental_closePopup(); }} onKey={onKey}
    rows={shown.map(entry => {
      const sure = confirming === entry.id;
      const lines = lineCount(entry.draft.text);
      return {
        id: entry.id, main: title(entry),
        detail: sure ? 'Press again to delete' : <>
          {lines > 1 && <span>{lines} lines</span>}
          <span>{relativeTime(entry.createdAt, now)}</span>
        </>,
        action: <button type="button" disabled={busy} className={sure ? 'ck-delete ck-sure' : 'ck-delete'}
          aria-label={`${sure ? 'Confirm deleting' : 'Delete'} ${title(entry)}`} onClick={() => { remove(entry.id); }}>{sure ? 'Confirm' : 'Delete'}</button>,
      };
    })}
    empty={state.kind === 'loading' ? 'Loading…' : entries.length === 0 ? 'Nothing stashed. Alt+X sets the current prompt aside.' : 'No prompts match.'}
    error={state.kind === 'failed' ? state.reason : error} onRetry={state.kind === 'failed' ? reload : undefined}
    footer="↑↓ move · Enter use prompt · Ctrl+D twice delete · Esc close" />;
}
