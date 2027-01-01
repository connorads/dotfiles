import { useEffect, useRef, useSyncExternalStore } from 'react';
import { definePluginApp, experimental_Icon as Icon, useComposer, useRealtime, useRealtimeConnectionState, useRpc } from '@get-bb/plugin-sdk/app';
import { registerThreadHeaderChip, type ThreadHeaderChipProps } from '@bb-plugins/chip/header';
import { Chip as GlanceChip, ChipValue } from '@bb-plugins/chip';
import { projectSubject, rpcContract } from './contracts.ts';
import { DirtyBadge, useWorktrees } from './dirty-badge.tsx';
import { PrRepoBadge, usePullRequestRepos } from './pr-repo-badge.tsx';
import { chip, GitPopover, type Anchor } from './popover.tsx';
import { receiveOp, receiveSnapshot, renew, renewAll, useRepo } from './repo-store.ts';
import { describe } from './sync-bar.tsx';
import './app.css';
import { operationNames } from './ui.tsx';
import { mountCommitLinks, type CommitLink } from './chat-links.ts';
import { mountComposerShortcut } from './composer-shortcut.ts';
import { CommitPreview } from './commit-preview.tsx';
import { CheckoutPreview } from './checkout-preview.tsx';
import { mountCheckoutLinks, openCheckoutEvent, type CheckoutLink } from './checkout-links.ts';

type Open = { threadId: string; anchor: Anchor; instant: boolean; commit?: string; checkout?: CheckoutLink } | null;
let opened: Open = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
function show(next: Open) { opened = next; listeners.forEach(listener => listener()); }
/** Keyboard opens skip the entrance: a shortcut used all day must feel instant. */
function toggle(threadId: string, via: 'pointer' | 'keyboard') {
  if (opened?.threadId === threadId) { show(null); return; }
  const box = chip(threadId)?.getBoundingClientRect();
  show({ threadId, anchor: box ? { top: box.top, right: box.right, bottom: box.bottom, left: box.left } : null, instant: via === 'keyboard' });
}
function close() { show(null); }

function Overlay() {
  const current = useSyncExternalStore(subscribe, () => opened);
  useRealtime('snapshot', receiveSnapshot);
  useRealtime('op', receiveOp);
  useRealtime('repository', payload => { void renew((payload as { threadId: string }).threadId); });
  useEffect(() => {
    const open = (event: Event) => {
      const request = rpcContract.openCheckout.input.safeParse((event as CustomEvent<unknown>).detail);
      if (request.success) show({ threadId: request.data.threadId, anchor: null, instant: true, checkout: request.data });
    };
    window.addEventListener(openCheckoutEvent, open);
    return () => window.removeEventListener(openCheckoutEvent, open);
  }, []);
  // Realtime messages are not replayed, so resynchronise after a reconnect.
  const connection = useRealtimeConnectionState();
  const previous = useRef(connection);
  useEffect(() => {
    if (connection === 'connected' && previous.current !== 'connected') renewAll();
    previous.current = connection;
  }, [connection]);
  if (!current) return null;
  if (current.checkout) return <CheckoutPreview key={JSON.stringify(current.checkout)} target={current.checkout}
    onOpened={() => show({ threadId: current.threadId, anchor: null, instant: true })} onClose={close} />;
  if (current.commit) return <CommitPreview key={`${current.threadId}:${current.commit}`} threadId={current.threadId} sha={current.commit}
    onClose={close} onRepository={() => show({ ...current, commit: undefined })} />;
  return <GitPopover key={current.threadId} threadId={current.threadId} anchor={current.anchor} instant={current.instant} onClose={close} />;
}

function Chip({ threadId, isCompactViewport }: ThreadHeaderChipProps) {
  const rpc = useRpc<typeof rpcContract>();
  const { snapshot: data, op, error, fetch, fetchRequestError } = useRepo(threadId, rpc);
  const isOpen = useSyncExternalStore(subscribe, () => opened?.threadId === threadId);
  if (!data && !error) return null;
  const repo = data?.kind === 'none' ? null : data;
  const files = repo ? new Set(repo.changes.map(c => c.path)).size + repo.hidden : 0;
  const fetchFailed = fetch.failure !== null || fetchRequestError !== null;
  const conflicted = repo ? repo.changes.filter(c => c.area === 'conflicted').length : 0;
  const danger = repo && (repo.operation || conflicted > 0);
  const branch = repo ? repo.branch.head ?? repo.branch.oid?.slice(0, 7) ?? 'unborn' : error ? 'Git unavailable' : 'Choose repo';
  const label = repo
    ? [`Git: ${branch}`, repo.operation && `${repo.operation} in progress`, conflicted > 0 && `${conflicted} conflicted`,
      op?.status === 'running' && `${describe(op.request).doing}…`, repo.branch.ahead && `${repo.branch.ahead} to push`, repo.branch.behind && `${repo.branch.behind} to pull`,
      files ? `${files} changed` : 'clean', repo.remotes.length > 0 && (fetchFailed ? 'Fetch failed. Counts use cached remote data.' : 'Counts use cached remote data. Open to check the remote.')].filter(Boolean).join(', ')
    : error ? `Git status unavailable: ${error}` : 'Choose a Git repository';
  return <GlanceChip data-git-glance={threadId} expanded={isOpen} tone={danger ? 'danger' : error || fetchFailed ? 'warn' : undefined}
    aria-label={label} title={`${label} (⌥G)`} onClick={event => toggle(threadId, event.detail === 0 ? 'keyboard' : 'pointer')}
    icon={op?.status === 'running' ? <span className="gg-spinner gg-spinner-sm" />
      : <Icon name={danger || error || fetchFailed ? 'AlertTriangle' : 'GitBranch'} />}>
    {!isCompactViewport && <ChipValue>{repo?.operation ? operationNames[repo.operation] : branch}</ChipValue>}
    {repo && repo.branch.ahead > 0 && !isCompactViewport && <span className="gg-chip-ahead">↑{repo.branch.ahead}</span>}
    {repo && repo.branch.behind > 0 && !isCompactViewport && <span className="gg-chip-behind">↓{repo.branch.behind}</span>}
    {files > 0 && <span aria-hidden="true">{!isCompactViewport && <span className="gg-chip-dot">· </span>}{files}</span>}
  </GlanceChip>;
}

/** The New thread composer's picked project, which Alt+G opens when no thread is in view. */
let composerSubject: string | null = null;

/** Renders nothing: it only tracks the picked project, so the composer stays uncluttered. */
function ComposerSubject() {
  const { scope } = useComposer();
  const subject = scope.kind === 'new-thread' && scope.projectId !== null ? projectSubject(scope.projectId) : null;
  useEffect(() => {
    composerSubject = subject;
    return () => { if (composerSubject === subject) composerSubject = null; };
  }, [subject]);
  return null;
}

export default definePluginApp(app => {
  app.contentScripts.register({ id: 'checkout-links', mount: () => mountCheckoutLinks(document, target => {
    window.dispatchEvent(new CustomEvent(openCheckoutEvent, { detail: target }));
  }) });
  app.contentScripts.register({ id: 'composer-shortcut', mount: () => mountComposerShortcut(window, () => composerSubject, subject => toggle(subject, 'keyboard')) });
  app.contentScripts.register({ id: 'commit-links', mount: () => mountCommitLinks(document, ({ threadId, sha }: CommitLink) => {
    show({ threadId, commit: sha, anchor: null, instant: true });
  }) });
  app.slots.experimental_appOverlay({ id: 'popover', component: Overlay });
  app.slots.experimental_threadRowMetadata({ id: 'dirty-worktree', order: 0, useData: useWorktrees, component: DirtyBadge });
  app.slots.experimental_threadRowMetadata({ id: 'pr-repo', order: 10, useData: usePullRequestRepos, component: PrRepoBadge });
  registerThreadHeaderChip(app, { id: 'status', title: 'Git status', component: Chip });
  app.composer.customize({ id: 'status', scopes: ['new-thread'], actions: [{ id: 'status', component: ComposerSubject }] });
  app.commands.register({
    id: 'toggle', title: 'Toggle git status', defaultShortcut: { key: 'g', alt: true },
    isAvailable: ({ threadId }) => (threadId ?? composerSubject) !== null,
    run: ({ threadId }) => {
      const subject = threadId ?? composerSubject;
      if (subject) toggle(subject, 'keyboard');
    },
  });
});
