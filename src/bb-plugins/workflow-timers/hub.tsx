import { useEffect, useRef, useSyncExternalStore } from 'react';
import {
  experimental_copyToClipboard, useBbContext, useBbNavigate, useComposer, useComposers, useRealtime,
  useRealtimeConnectionState, useRpc,
} from '@get-bb/plugin-sdk/app';
import { buildTree, type Activity } from './activity';
import { Breadcrumbs, Capsule } from './capsule';
import { ACTIVE_WORKFLOW_THREADS_CHANNEL, type rpcContract } from './contracts';
import { OrchestrationTree } from './tree';

interface HubState {
  items: Activity[];
  tree: ReturnType<typeof buildTree>;
  partial: boolean;
  key: string | null;
}

const empty: HubState = { items: [], tree: buildTree([], 0), partial: false, key: null };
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
export const openTree = () => update({ key: '' });

export function Dock() {
  const { tree, key, items } = useSyncExternalStore(subscribe, snapshot);
  const composer = useComposer();
  const navigate = useBbNavigate();
  const thread = composer.scope.kind === 'thread' ? composer.scope.threadId : null;
  const counts = tree.counts;
  return <>
    <Breadcrumbs items={items} threadId={thread} go={id => navigate.toThread(id)} />
    <Capsule counts={counts}
      busy={composer.isRunning || counts.workflows > 0} open={key !== null}
      onOpen={() => update({ key: composer.key })} />
  </>;
}

export function ActivityHub() {
  const { tree, partial, key, items } = useSyncExternalStore(subscribe, snapshot);
  const { threadId } = useBbContext();
  const rpc = useRpc<typeof rpcContract>();
  const connection = useRealtimeConnectionState();
  const refresh = useRef<() => void>(() => {});
  useEffect(() => {
    let disposed = false;
    let loading = false;
    let queued = false;
    async function read() {
      if (disposed || document.hidden) return;
      if (loading) { queued = true; return; }
      loading = true;
      try {
        const result = await rpc.call('activity', { threadId });
        if (!disposed) update({ ...result, tree: buildTree(result.items, Date.now()) });
      } catch {
        if (!disposed) update({ partial: true });
      } finally {
        loading = false;
        if (queued) { queued = false; void read(); }
      }
    }
    refresh.current = read;
    void read();
    document.addEventListener('visibilitychange', read);
    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', read);
    };
  }, [threadId, rpc, connection]);
  const open = key !== null;
  const busy = open || partial || items.some(item => item.state === 'running' || item.state === 'queued' || item.approvals || item.questions);
  useEffect(() => {
    if (open) refresh.current();
    const timer = setInterval(() => refresh.current(), busy ? 5000 : 30000);
    return () => clearInterval(timer);
  }, [open, busy]);
  useEffect(() => () => update(empty), []);
  useRealtime(ACTIVE_WORKFLOW_THREADS_CHANNEL, () => refresh.current());
  useRealtime('activity-changed', () => refresh.current());
  return key === null ? null : <LiveTree composerKey={key} tree={tree} partial={partial} />;
}

function LiveTree({ composerKey, tree, partial }: {
  composerKey: string; tree: ReturnType<typeof buildTree>; partial: boolean;
}) {
  const composers = useComposers();
  const navigate = useBbNavigate();
  return <OrchestrationTree tree={tree} partial={partial} close={() => update({ key: null })}
    go={id => navigate.toThread(id)} fix={async text => {
      const composer = composers.find(handle => handle.key === composerKey);
      if (composer && !composer.isSubmitting) {
        try {
          composer.insert(text, { at: 'end', block: true });
          requestAnimationFrame(() => composer.focus());
          return 'staged';
        } catch { /* The originating composer may have closed. */ }
      }
      return await experimental_copyToClipboard({ text }) ? 'copied' : 'failed';
    }} />;
}
