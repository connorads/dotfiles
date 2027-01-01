import { useEffect, useMemo, useRef, useState } from 'react';
import {
  definePluginApp,
  experimental_useAppPanel,
  useRpc,
  type ExperimentalThreadActionTabProps,
} from '@get-bb/plugin-sdk/app';
import { reviewSchema, type rpcContract } from './contracts.ts';
import { mountReviewLinks, openInPane, openReviewEvent } from './review-links.ts';
import { DiffPanelContent, openRequests } from './panel.tsx';
import './app.css';

const diffTab = {
  id: 'diff',
  context: { kind: 'thread' as const },
  availability: 'action' as const,
};

function DiffPanel(props: ExperimentalThreadActionTabProps) {
  const rpc = useRpc<typeof rpcContract>();
  const review = useMemo(() => {
    const parsed = reviewSchema.safeParse(props.params);
    return parsed.success ? parsed.data : null;
  }, [props.params]);
  if (props.params !== null && review === null) return <p role="alert">Invalid review target.</p>;
  return <DiffPanelContent key={`${props.threadId}:${JSON.stringify(props.params)}`} threadId={props.threadId} review={review} rpc={rpc} />;
}

/** Draws nothing until an open fails. It sits in the pane because its panel controller opens that pane's side panel. */
function ReviewOpener({ threadId }: { threadId: string }) {
  const panel = experimental_useAppPanel();
  const marker = useRef<HTMLSpanElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const open = (event: Event) => {
      const opened = openInPane(event, {
        threadId,
        isFocused: () => marker.current?.closest('[data-split-pane-id]')?.getAttribute('data-focused') !== 'false',
        openPanel: ({ target, scope }) => panel.openTab({ tab: diffTab, title: 'Diff viewer', params: { target, scope } }),
        ask: (reviewPanel, opening) => { openRequests.ask(reviewPanel, opening); },
      });
      if (opened !== null) setFailed(!opened);
    };
    window.addEventListener(openReviewEvent, open);
    return () => window.removeEventListener(openReviewEvent, open);
  }, [panel, threadId]);
  return <>
    <span ref={marker} hidden />
    {failed && <div className="dv-open-error" role="alert">
      <span>The review did not open. Select its thread and try again.</span> <button type="button" className="dv-link" onClick={() => setFailed(false)}>Dismiss</button>
    </div>}
  </>;
}

export default definePluginApp(app => {
  app.contentScripts.register({ id: 'review-links', mount: () => mountReviewLinks(document, detail => { window.dispatchEvent(new CustomEvent(openReviewEvent, { detail })); }) });
  app.slots.experimental_threadHeaderRow({ id: 'review-opener', component: ReviewOpener });
  app.slots.experimental_tab({ ...diffTab, title: 'Diff viewer', icon: 'FileDiff', layout: 'flush', component: DiffPanel });
  app.commands.register({
    id: 'open', title: 'Open diff viewer', defaultShortcut: { key: 'd', mod: true, shift: true },
    isAvailable: ({ threadId }) => threadId !== null,
    run: context => { context.panel.openTab({ tab: diffTab, title: 'Diff viewer' }); },
  });
});
