import { useEffect, useMemo, useState } from 'react';
import { definePluginApp, useBbNavigate, useRpc } from '@get-bb/plugin-sdk/app';
import type { PluginThreadHeaderActionProps, PluginThreadPanelProps } from '@get-bb/plugin-sdk';
import { openRequestSchema, reviewSchema, type rpcContract } from './contracts.ts';
import { mountReviewLinks, openReviewEvent } from './review-links.ts';
import { DiffPanelContent, openRequests } from './panel.tsx';
import { panelKey } from './src/place.ts';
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

function ReviewOpener({ threadId }: PluginThreadHeaderActionProps) {
  const navigate = useBbNavigate();
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const open = (event: Event) => {
      const detail: unknown = (event as CustomEvent<unknown>).detail;
      const parsed = openRequestSchema.safeParse(detail);
      if (!parsed.success || parsed.data.threadId !== threadId) return;
      const { target, scope, anchor = null } = parsed.data;
      const opened = navigate.openThreadPanel({ actionId: 'diff', title: 'Diff viewer', params: { target, scope } });
      if (opened) {
        event.preventDefault();
        openRequests.ask(panelKey(threadId, { target, scope }), { scope, anchor });
      }
      setError(opened ? null : 'Open a thread to review this checkout.');
    };
    window.addEventListener(openReviewEvent, open);
    return () => window.removeEventListener(openReviewEvent, open);
  }, [navigate, threadId]);
  return error ? <div className="dv-open-error" role="alert">
    <span>{error}</span> <button type="button" className="dv-link" onClick={() => setError(null)}>Dismiss</button>
  </div> : null;
}

export default definePluginApp(app => {
  app.contentScripts.register({ id: 'review-links', mount: () => mountReviewLinks(document, detail => { window.dispatchEvent(new CustomEvent(openReviewEvent, { detail })); }) });
  app.slots.experimental_threadHeaderAction({ id: 'review-opener', title: 'Open review', component: ReviewOpener });
  app.slots.threadPanelAction({ id: 'diff', title: 'Diff viewer', icon: 'FileDiff', layout: 'flush', component: DiffPanel });
  app.commands.register({
    id: 'open', title: 'Open diff viewer', defaultShortcut: { key: 'd', mod: true, shift: true },
    isAvailable: ({ threadId }) => threadId !== null,
    run: context => { context.openPanel({ actionId: 'diff' }); },
  });
});
