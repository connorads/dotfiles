import { useEffect, useMemo, useRef, useState, type ComponentType } from 'react';
import { definePluginApp, useBbNavigate, useRpc } from '@get-bb/plugin-sdk/app';
import type { PluginThreadPanelProps } from '@get-bb/plugin-sdk';
import { reviewSchema, type rpcContract } from './contracts.ts';
import { mountReviewLinks, openInPane, openReviewEvent } from './review-links.ts';
import { DiffPanelContent, openRequests } from './panel.tsx';
import './app.css';

function DiffPanel(props: PluginThreadPanelProps) {
  const rpc = useRpc<typeof rpcContract>();
  const review = useMemo(() => {
    const parsed = reviewSchema.safeParse(props.params);
    return parsed.success ? parsed.data : null;
  }, [props.params]);
  if (props.params !== null && review === null) return <p role="alert">Invalid review target.</p>;
  return <DiffPanelContent key={`${props.threadId}:${JSON.stringify(props.params)}`} threadId={props.threadId} review={review} rpc={rpc} />;
}

interface ThreadPaneProps { threadId: string }
/** The pinned SDK types lack this slot. BB 0.51 mounts a row in every thread pane. */
interface HeaderRowSlot { experimental_threadHeaderRow?(row: { id: string; component: ComponentType<ThreadPaneProps> }): void }

/** Draws nothing until an open fails. It sits in the pane because its navigator then opens that pane's side panel. */
function ReviewOpener({ threadId }: ThreadPaneProps) {
  const navigate = useBbNavigate();
  const marker = useRef<HTMLSpanElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const open = (event: Event) => {
      const opened = openInPane(event, {
        threadId,
        isFocused: () => marker.current?.closest('[data-split-pane-id]')?.getAttribute('data-focused') !== 'false',
        openPanel: ({ target, scope }) => navigate.openThreadPanel({ actionId: 'diff', title: 'Diff viewer', params: { target, scope } }),
        ask: (panel, opening) => { openRequests.ask(panel, opening); },
      });
      if (opened !== null) setFailed(!opened);
    };
    window.addEventListener(openReviewEvent, open);
    return () => window.removeEventListener(openReviewEvent, open);
  }, [navigate, threadId]);
  return <>
    <span ref={marker} hidden />
    {failed && <div className="dv-open-error" role="alert">
      <span>The review did not open. Select its thread and try again.</span> <button type="button" className="dv-link" onClick={() => setFailed(false)}>Dismiss</button>
    </div>}
  </>;
}

export default definePluginApp(app => {
  app.contentScripts.register({ id: 'review-links', mount: () => mountReviewLinks(document, detail => { window.dispatchEvent(new CustomEvent(openReviewEvent, { detail })); }) });
  const slots: typeof app.slots & HeaderRowSlot = app.slots;
  slots.experimental_threadHeaderRow?.({ id: 'review-opener', component: ReviewOpener });
  app.slots.threadPanelAction({ id: 'diff', title: 'Diff viewer', icon: 'FileDiff', layout: 'flush', component: DiffPanel });
  app.commands.register({
    id: 'open', title: 'Open diff viewer', defaultShortcut: { key: 'd', mod: true, shift: true },
    isAvailable: ({ threadId }) => threadId !== null,
    run: context => { context.openPanel({ actionId: 'diff' }); },
  });
});
