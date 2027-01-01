import { useCallback, useState } from 'react';
import { useBbNavigate, useComposer, useSdk } from '@get-bb/plugin-sdk/app';
import { activeAfter, outlineRows, relativeTime, type Snippet } from './prompt-list.ts';
import { PromptPicker } from './prompt-picker.tsx';
import { loadPrompts } from './thread-events.ts';
import { useLoad } from './use-load.ts';

function Highlighted({ text, match }: Snippet) {
  if (!match) return text;
  return <>{text.slice(0, match[0])}<mark>{text.slice(...match)}</mark>{text.slice(match[1])}</>;
}

// This thread's prompts, newest first. Choosing one scrolls the timeline to it and changes nothing.
export function OutlinePopup() {
  const composer = useComposer();
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const [query, setQuery] = useState('');
  const [wanted, setWanted] = useState<string | null>(null);
  const threadId = composer.scope.kind === 'thread' || composer.scope.kind === 'queued-message' ? composer.scope.threadId : null;
  const load = useCallback(async () => threadId === null ? [] : loadPrompts(sdk, threadId), [sdk, threadId]);
  const [state, reload] = useLoad(load);
  const prompts = state.kind === 'ready' ? state.value : [];
  const rows = outlineRows(prompts, query);
  const active = activeAfter(rows.map(row => String(row.seq)), wanted);
  const now = Date.now();

  const jump = (id: string) => {
    if (threadId === null) return;
    composer.experimental_closePopup();
    // The pinned SDK types predate `messageSeq`, which BB 0.52 accepts.
    const options: { split?: boolean; messageSeq: number } = { messageSeq: Number(id) };
    navigate.toThread(threadId, options);
  };

  return <PromptPicker label="Prompts in this thread" query={query} onQuery={setQuery} active={active} onActive={setWanted}
    rows={rows.map(row => ({
      id: String(row.seq), main: <Highlighted {...row.snippet} />,
      ...row.createdAt === null ? {} : { detail: relativeTime(row.createdAt, now) },
    }))}
    onChoose={jump} onClose={() => { composer.experimental_closePopup(); }}
    empty={state.kind === 'loading' ? 'Loading…' : query.trim() === '' ? 'No prompts in this thread yet.' : 'No prompts match.'}
    error={state.kind === 'failed' ? state.reason : null} onRetry={state.kind === 'failed' ? reload : undefined}
    footer="↑↓ move · Enter jump to prompt · Esc close" />;
}
