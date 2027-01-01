/** The plugin's real views and page script over a made-up thread. It needs no BB, so any page can mount it. */
import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Chip, ChipValue } from '@bb-plugins/chip';
import { decorate } from './decorator.ts';
import { MediaIcon } from './icons.tsx';
import { createLightboxStore } from './lightbox-store.ts';
import { Lightbox } from './lightbox.tsx';
import { MediaBento } from './media-bento.tsx';
import { countKinds } from './media-filter.ts';
import { MediaPanel, turnLabel } from './media-panel.tsx';
import { brokenSource, contrastImage, flowSource, FlowDrawing, HandoffDrawing, handoffSource, previewReplies, previewTurns } from './preview-fixtures.tsx';
import '../app.css';
import './preview.css';

export interface MediaQuicklookPreviewProps {
  readonly theme?: 'dark' | 'light';
  /** `streaming` breaks and repairs the last diagram again and again, as a slow reply does. */
  readonly scenario?: 'settled' | 'streaming';
}

const streamMs = 1500;
const turnOf = (rowId: string) => previewTurns.find(turn => turn.replyId === rowId || turn.items.some(item => item.rowId === rowId)) ?? null;
const count = countKinds(previewTurns).all;

export function MediaQuicklookPreview({ theme = 'dark', scenario = 'settled' }: MediaQuicklookPreviewProps) {
  const lightbox = useMemo(createLightboxStore, []);
  const request = useSyncExternalStore(listener => lightbox.subscribe(listener), () => lightbox.get());
  const [isPanelOpen, setPanelOpen] = useState(() => typeof innerWidth !== 'number' || innerWidth > 960);
  const [isBroken, setBroken] = useState(false);
  useEffect(() => decorate(document, {
    turnOf, open: lightbox.open, miss: () => { /* Every row of this thread is known. */ },
    hasMouse: () => matchMedia('(hover: hover) and (pointer: fine)').matches,
  }), [lightbox]);
  useEffect(() => {
    if (scenario === 'settled') { setBroken(false); return; }
    const timer = setInterval(() => setBroken(broken => !broken), streamMs);
    return () => clearInterval(timer);
  }, [scenario]);
  const jump = (rowId: string | null) => {
    if (innerWidth <= 960) setPanelOpen(false);
    document.querySelector(`[data-timeline-row-id="${rowId ?? ''}"]`)?.scrollIntoView({ block: 'start' });
  };
  const bento = (index: number) => {
    const turn = previewTurns[index];
    return turn && <MediaBento turn={turn} onOpen={lightbox.open} />;
  };
  return <div className={`mqp ${theme}`} data-panel={isPanelOpen || undefined}>
    <header className="mqp-head">
      <span className="mqp-title">demo / <b>media-quicklook</b></span>
      <Chip icon={<MediaIcon />} expanded={isPanelOpen} aria-label={`Media by turn, ${count} items`} onClick={() => setPanelOpen(!isPanelOpen)}>
        <ChipValue>Media</ChipValue><span aria-hidden="true">{count}</span>
      </Chip>
    </header>
    <main className="mqp-chat"><div>
      <Reply index={0} prompt="Capture both themes and the mobile sheet" above={bento(0)}>
        <p>Captured the dark and light themes, the 390 px sheet and the diff. The tall capture keeps its shape beside the wide ones.</p>
      </Reply>
      <Reply index={1} prompt="Record the hover preview" above={bento(1)}>
        <p>Rest the pointer on the clip to play it silently. Click it to open the same player, still running.</p>
        <Mermaid source={flowSource}><FlowDrawing /></Mermaid>
      </Reply>
      <Reply index={2} prompt="Check contrast and the token budget" above={bento(2)}>
        <p>All four text colours pass in both themes.</p>
        <img data-markdown-image="" className="mqp-image" src={contrastImage} alt="Contrast matrix" />
      </Reply>
      <Reply index={3} prompt="Draw the handoff" above={bento(3)}>
        <p>The lightbox borrows the element, so playback never stops.</p>
        <Mermaid source={handoffSource} broken={isBroken ? brokenSource : null}><HandoffDrawing /></Mermaid>
      </Reply>
    </div></main>
    {isPanelOpen && <aside className="mqp-side" aria-label="Side panel">
      <div className="mqp-tab"><b>Media</b></div>
      <MediaPanel media={{ status: 'ready', turns: previewTurns, history: 'complete' }} onOpen={lightbox.open} onJump={turn => jump(turn.replyId)} onRetry={() => { /* Nothing to read again. */ }} />
    </aside>}
    <footer className="mqp-composer" data-app-composer=""><div contentEditable suppressContentEditableWarning role="textbox" aria-label="Message" /></footer>
    {request && <Lightbox request={request} onClosed={lightbox.clear} labelOf={item => {
      const turn = turnOf(item.rowId);
      return turn && turnLabel(turn);
    }} />}
  </div>;
}

function Reply({ index, prompt, above, children }: { index: 0 | 1 | 2 | 3; prompt: string; above: ReactNode; children: ReactNode }) {
  return <section className="mqp-turn">
    <p className="mqp-prompt">{prompt}</p>
    <div data-timeline-row-id={previewReplies[index]}>{above}{children}</div>
  </section>;
}

/** The block BB draws for a Mermaid fence: the drawing, or the source while it does not draw. */
function Mermaid({ source, broken = null, children }: { source: string; broken?: string | null; children: ReactNode }) {
  return <div className="mqp-mermaid">
    <div><span>mermaid</span></div>
    {broken === null ? <div role="img" aria-label="Mermaid diagram" data-source-length={source.length}>{children}</div>
      : <pre><code className="language-mermaid">{broken}</code></pre>}
  </div>;
}
