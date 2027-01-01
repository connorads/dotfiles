/** Connects BB's SDK to the views: reads threads into the store, and shows the lightbox over the app. */
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { experimental_useThread, Markdown, useBbNavigate, useRealtimeConnectionState, useSdk } from '@get-bb/plugin-sdk/app';
import { createLightboxStore } from './lightbox-store.ts';
import { Lightbox } from './lightbox.tsx';
import { MediaBento } from './media-bento.tsx';
import { countKinds } from './media-filter.ts';
import { quietMedia, type MediaTurn } from './media-index.ts';
import { MediaPanel, turnLabel } from './media-panel.tsx';
import { createMediaStore, type Reach, type ThreadMedia, type Want } from './media-store.ts';
import { createThreadLoader } from './thread-loader.ts';

export const mediaStore = createMediaStore();
export const lightboxStore = createLightboxStore();
export const mediaTab = { id: 'media', context: { kind: 'thread' as const }, availability: 'action' as const };

const livePollMs = 5000;

/** Whether the agent may still add to its last turn. Unknown counts as running, so nothing shows too early. */
function useIsRunning(threadId: string): boolean {
  const { status, thread } = experimental_useThread(threadId);
  return status === 'loading' || (thread !== null && ['starting', 'active', 'stopping', 'pending'].includes(thread.status));
}

function useThreadMedia(threadId: string, reach: Reach) {
  useEffect(() => mediaStore.watch(threadId, reach), [threadId, reach]);
  return useSyncExternalStore(listener => mediaStore.subscribe(listener), () => mediaStore.get(threadId));
}

const loaders = new Map<string, ReturnType<typeof createThreadLoader>>();

function ThreadReader({ want }: { want: Want }) {
  const { threadId, reach } = want;
  const sdk = useSdk();
  const connection = useRealtimeConnectionState();
  const isRunning = useIsRunning(threadId);
  const loader = useMemo(() => createThreadLoader({
    publish: media => mediaStore.publish(threadId, media),
    readPlace: async signal => {
      const thread = await sdk.threads.get({ threadId, include: 'environment', signal });
      const root = 'environment' in thread ? thread.environment?.path ?? null : null;
      return { threadId, projectId: thread.projectId, environmentId: thread.environmentId, root };
    },
    fetchPage: async (cursor, signal) => {
      const { rows, timelinePage } = await sdk.threads.timeline({
        threadId, signal, deferContent: 'true', includeNestedRows: 'true', segmentLimit: '20',
        ...(cursor ? { beforeAnchorId: cursor.anchorId, beforeAnchorSeq: String(cursor.anchorSeq) } : {}),
      });
      return { rows, olderCursor: timelinePage.olderCursor };
    },
  }), [sdk, threadId]);
  useEffect(() => {
    loaders.set(threadId, loader);
    return () => {
      loader.dispose();
      mediaStore.forget(threadId);
      if (loaders.get(threadId) === loader) loaders.delete(threadId);
    };
  }, [loader, threadId]);
  useEffect(() => loader.need(want), [loader, want]);
  const isFirst = useRef(true);
  useEffect(() => {
    if (isFirst.current) isFirst.current = false;
    else if (connection === 'connected') loader.refresh();
  }, [loader, connection, isRunning]);
  // BB has no event for new rows, so an open panel reads the newest page while the agent works.
  useEffect(() => {
    if (!isRunning || reach !== 'whole') return;
    const timer = setInterval(loader.refresh, livePollMs);
    return () => clearInterval(timer);
  }, [loader, isRunning, reach]);
  return null;
}

/** A fence longer than any in the source. */
function fenced(source: string): string {
  const longest = Math.max(2, ...[...source.matchAll(/`+/g)].map(([run]) => run.length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}mermaid\n${source}\n${fence}`;
}

const renderDiagram = (source: string) => <Markdown content={fenced(source)} />;

export function MediaOverlay() {
  const wants = useSyncExternalStore(listener => mediaStore.subscribe(listener), () => mediaStore.wants());
  const request = useSyncExternalStore(listener => lightboxStore.subscribe(listener), () => lightboxStore.get());
  return <>
    {wants.map(want => <ThreadReader key={want.threadId} want={want} />)}
    {request && <Lightbox request={request} onClosed={lightboxStore.clear}
      labelOf={item => {
        const turn = mediaStore.turnOf(item.rowId);
        return turn && turnLabel(turn);
      }}
      renderDiagram={renderDiagram} />}
  </>;
}

/** Sits above a turn's last reply, and shows only what BB leaves folded away. */
export function TurnMedia({ message }: { message: { id: string; threadId: string; role: 'user' | 'assistant' } }) {
  return message.role === 'assistant' ? <ReplyMedia rowId={message.id} threadId={message.threadId} /> : null;
}

function ReplyMedia({ rowId, threadId }: { rowId: string; threadId: string }) {
  const { turns } = useThreadMedia(threadId, 'recent');
  useEffect(() => mediaStore.miss(rowId), [rowId]);
  const turn = turns.find(({ replyId }) => replyId === rowId);
  if (!turn || quietMedia(turn.items).length === 0) return null;
  return <SettledBento turn={turn} threadId={threadId} isLast={turn === turns.at(-1)} />;
}

function SettledBento({ turn, threadId, isLast }: { turn: MediaTurn; threadId: string; isLast: boolean }) {
  const isRunning = useIsRunning(threadId);
  return isRunning && isLast ? null : <MediaBento turn={turn} onOpen={lightboxStore.open} />;
}

export function MediaTab({ threadId }: { threadId: string }) {
  const media = useThreadMedia(threadId, 'whole');
  const navigate = useBbNavigate();
  return <MediaPanel media={media} renderDiagram={renderDiagram} onOpen={lightboxStore.open} onRetry={() => loaders.get(threadId)?.retry()}
    onJump={({ messageSeq }) => { if (messageSeq !== null) navigate.toThread(threadId, { messageSeq }); }} />;
}

/** The media of the threads whose headers are on screen. BB runs this once for the whole app. */
export function useHeaderMedia({ threadIds }: { readonly threadIds: readonly string[] }): ReadonlyMap<string, ThreadMedia> {
  const key = threadIds.join('\n');
  useEffect(() => {
    const leave = threadIds.map(threadId => mediaStore.watch(threadId, 'recent'));
    return () => leave.forEach(stop => stop());
    // `key` stands for the threads.
  }, [key]);
  return useSyncExternalStore(listener => mediaStore.subscribe(listener), () => mediaStore.all());
}

/** The words on a thread's header button, or null for a thread without media. */
export function headerLabel(media: ThreadMedia | undefined): { label: string; detail: string } | null {
  const count = media ? countKinds(media.turns).all : 0;
  if (count === 0) return null;
  // Older media may not be loaded, so a count would be too low.
  if (media?.history !== 'complete') return { label: 'Media', detail: 'Media by turn' };
  return { label: `Media ${count}`, detail: `Media by turn, ${count} ${count === 1 ? 'item' : 'items'}` };
}
