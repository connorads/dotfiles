import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  experimental_copyToClipboard, useBbContext, useBbNavigate, useComposer, useComposers, useRealtime,
  useRealtimeConnectionState, useRpc, useSdk,
} from '@get-bb/plugin-sdk/app';
import { buildTree, capsuleView, siblings, waitingOn, type Activity, type Draft } from './activity';
import type { Fix } from './actions';
import { Breadcrumbs, Capsule, Outage, useNews } from './capsule';
import { ACTIVE_WORKFLOW_THREADS_CHANNEL, type rpcContract } from './contracts';
import { readDismissals, saveDismissals, settleDismissals, withoutDismissed, type Dismissals } from './dismissals';
import { QuickPeek } from './peek';
import { OrchestrationTree } from './tree';

interface HubState {
  items: Activity[];
  tree: ReturnType<typeof buildTree>;
  /** The last read failed or missed something. */
  partial: boolean;
  /** One read has succeeded, so empty activity means an idle workspace. */
  loaded: boolean;
  retrying: boolean;
  /** The composer that opened the activity. Empty when the command palette did, and null while closed. */
  key: string | null;
  /** The capsule a quick peek sits above. The full tree needs none. */
  anchor: HTMLElement | null;
}

const empty: HubState = { items: [], tree: buildTree([], 0), partial: false, loaded: false, retrying: false, key: null, anchor: null };
let state = empty;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function update(change: Partial<typeof state>) {
  state = { ...state, ...change };
  listeners.forEach(listener => listener());
}
const snapshot = () => state;
export const openTree = () => update({ key: '', anchor: null });
const closeTree = () => update({ key: null, anchor: null });

/** Arranges the items without the failures dismissed in this browser. */
function arrange({ items, partial }: Pick<HubState, 'items' | 'partial'>, change = (current: Dismissals) => current) {
  const now = Date.now();
  const before = readDismissals();
  const next = settleDismissals(change(before), items, { now, complete: !partial });
  if (JSON.stringify(next) !== JSON.stringify(before)) saveDismissals(next);
  return { items, partial, tree: buildTree(items, now, new Set(Object.keys(next))) };
}
const dismiss = (id: string) => update(arrange(state, current => ({ ...current, [id]: Date.now() })));
const restore = () => update(arrange(state, current => withoutDismissed(current, state.items, state.tree.dismissed)));

/** A glance fits a phone better than the whole tree. */
const compact = () => window.matchMedia?.('(max-width: 640px), (pointer: coarse)').matches ?? false;
// The mounted hub reads for every composer in the window.
let readAgain: () => Promise<void> = () => Promise.resolve();
async function retry() {
  update({ retrying: true });
  await readAgain();
  update({ retrying: false });
}

/** Thread changes that can add, settle or end activity. Streamed events arrive many times a second and change none of these. */
const relevant: ReadonlySet<string> = new Set([
  'interactions-changed', 'status-changed', 'archived-changed', 'parent-changed', 'thread-created', 'thread-deleted',
]);

/** The run around a worker, once the activity no longer lists it. Each composer asks for its own, because a split view shows several. */
function useLineage(threadId: string | null, { items, loaded }: Pick<HubState, 'items' | 'loaded'>) {
  const rpc = useRpc<typeof rpcContract>();
  const [found, keep] = useState<{ threadId: string; rows: Activity[] } | null>(null);
  /** The thread whose answer is here or on its way. */
  const asked = useRef<string | null>(null);
  const missing = loaded && !siblings(items, threadId);
  // Each refresh brings new items, which is when a failed lookup is tried again.
  useEffect(() => {
    if (!missing || !threadId) { asked.current = null; return; }
    if (asked.current === threadId) return;
    asked.current = threadId;
    const settle = (rows: Activity[] | null) => {
      if (asked.current !== threadId) return;
      if (rows) keep({ threadId, rows });
      else asked.current = null;
    };
    rpc.call('lineage', { threadId }).then(({ rows }) => settle(rows), () => settle(null));
  }, [missing, threadId, rpc, items]);
  return found?.threadId === threadId ? found.rows : undefined;
}

export function Dock() {
  const activity = useSyncExternalStore(subscribe, snapshot);
  const { tree, key, items, partial, loaded, retrying } = activity;
  const composer = useComposer();
  const navigate = useBbNavigate();
  const thread = composer.scope.kind === 'thread' ? composer.scope.threadId : null;
  const lineage = useLineage(thread, activity);
  const view = capsuleView(tree, thread);
  return <>
    <Breadcrumbs items={items} lineage={lineage} threadId={thread} go={id => navigate.toThread(id)} />
    {!view && partial ? <Outage loaded={loaded} retrying={retrying} retry={() => void retry()} />
      : <Capsule counts={view?.counts ?? empty.tree.counts} place={view?.place} also={view?.also} stale={partial}
        busy={composer.isRunning || tree.counts.workflows > 0} open={key !== null}
        onOpen={capsule => update({ key: composer.key, anchor: compact() ? capsule : null })} />}
  </>;
}

export function ActivityHub() {
  const { tree, partial, loaded, key, items, anchor } = useSyncExternalStore(subscribe, snapshot);
  const { threadId } = useBbContext();
  const rpc = useRpc<typeof rpcContract>();
  const sdk = useSdk();
  const connection = useRealtimeConnectionState();
  const refresh = useRef<() => Promise<void>>(() => Promise.resolve());
  // Set by a change the shared snapshot may predate. It survives a hidden window, a failed read and a thread switch.
  const fresh = useRef(false);
  useEffect(() => {
    let disposed = false;
    let loading = false;
    let queued = false;
    async function read() {
      if (disposed || document.hidden) return;
      if (loading) { queued = true; return; }
      loading = true;
      const force = fresh.current;
      fresh.current = false;
      try {
        const result = await rpc.call('activity', { threadId, force });
        if (disposed) return;
        update({ loaded: true, ...arrange(result) });
      } catch {
        fresh.current ||= force;
        if (!disposed) update({ partial: true });
      } finally {
        loading = false;
        if (queued) { queued = false; await read(); }
      }
    }
    refresh.current = read;
    readAgain = () => { fresh.current = true; return read(); };
    void read();
    document.addEventListener('visibilitychange', read);
    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', read);
    };
  }, [threadId, rpc, connection]);
  // BB reports a settled request only here. The plugin events cover new ones.
  useEffect(() => sdk.subscribe({ event: 'thread:changed', callback: event => {
    if (event.changes.some(change => relevant.has(change))) void readAgain();
  } }), [sdk]);
  const open = key !== null;
  const busy = open || partial || items.some(item => item.state === 'running' || item.state === 'queued' || waitingOn(item));
  useEffect(() => {
    if (open) void refresh.current();
    const timer = setInterval(() => void refresh.current(), busy ? 5000 : 30000);
    return () => clearInterval(timer);
  }, [open, busy]);
  useEffect(() => () => update(empty), []);
  useRealtime(ACTIVE_WORKFLOW_THREADS_CHANNEL, () => void refresh.current());
  useRealtime('activity-changed', () => void refresh.current());
  return key === null ? <Announcer tree={tree} ready={loaded} /> : <LiveActivity composerKey={key} tree={tree} items={items} partial={partial} anchor={anchor} />;
}

// One region for the window, however many composers show the capsule. The open tree has its own.
function Announcer({ tree, ready }: { tree: HubState['tree']; ready: boolean }) {
  return <div className="wt-sr" role="status">{useNews(tree.counts, ready)}</div>;
}

function LiveActivity({ composerKey, tree, items, partial, anchor }: {
  composerKey: string; tree: HubState['tree']; items: readonly Activity[]; partial: boolean; anchor: HTMLElement | null;
}) {
  const composers = useComposers();
  const navigate = useBbNavigate();
  const context = useBbContext();
  const origin = composers.find(handle => handle.key === composerKey);
  // A split pane can open the tree for a thread other than the one in view.
  const thread = !origin ? context.threadId
    : origin.scope.kind === 'thread' || origin.scope.kind === 'queued-message' ? origin.scope.threadId : null;
  const project = origin?.scope.kind === 'new-thread' ? origin.scope.projectId : thread === context.threadId ? context.projectId
    : items.find(row => row.threadId === thread)?.projectId ?? null;
  // The button label and its action share this draft. A submitting composer would drop the insert.
  const composer = origin?.isSubmitting ? undefined : origin;
  const draft: Draft | null = composer ? { threadId: thread, projectId: project } : null;
  const fix: Fix = async (text, plan) => {
    if (composer && plan.kind === 'stage') {
      try {
        composer.insert(text, { at: 'end', block: true });
        requestAnimationFrame(() => composer.focus());
        return 'staged';
      } catch { /* The originating composer may have closed. */ }
    }
    return await experimental_copyToClipboard({ text }) ? 'copied' : 'failed';
  };
  const shared = { tree, partial, thread, project, draft, fix, dismiss, close: closeTree, go: (id: string) => navigate.toThread(id) };
  return anchor ? <QuickPeek {...shared} anchor={anchor} seeAll={() => update({ anchor: null })} /> : <OrchestrationTree {...shared} restore={restore} />;
}
