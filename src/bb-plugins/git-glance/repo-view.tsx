import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { experimental_Icon as Icon, useRealtimeConnectionState, useRpc } from '@get-bb/plugin-sdk/app';
import { rpcContract, type OpRequest, type OpState, type Repo } from './contracts.ts';
import { CommitComposer } from './commit-composer.tsx';
import { BranchPicker } from './branch-picker.tsx';
import { CommitList, CommitPanel } from './commits.tsx';
import type { RepoState } from './repo-store.ts';
import { ChangeRow, DiffPane } from './rows.tsx';
import { StashList } from './stash-list.tsx';
import { freshKeys, plural } from './src/format.ts';
import { describe, hasDiverged, hints, SyncBar } from './sync-bar.tsx';
import { changeKey, countColumnStyle, HoldButton, LineCounts, operationNames, useCopy, Zoomed } from './ui.tsx';

const sections = [
  { area: 'conflicted', label: 'Conflicts' },
  { area: 'staged', label: 'Staged' },
  { area: 'unstaged', label: 'Changes' },
  { area: 'untracked', label: 'Untracked' },
] as const;

/** What Diff Viewer's `diff-viewer:open` event shows: a comparison, and optionally the file to start at. */
type ReviewRequest = { scope: { kind: 'uncommitted' | 'turn' }; anchor?: { file: string; line: null; text: null } };
type Selection = { kind: 'file'; key: string } | { kind: 'commit'; sha: string } | { kind: 'stash'; sha: string };
/** An action that failed, or that the server refused because another operation was running. */
export type ActionError = { text: string; refused: boolean };

export function RepoView({ repo, threadId, state, actionError, dismissed, onDismiss, onDismissAction, sending, onRun, onCancel, picker, onPicker, onZoom, onLazygit, onClose, onFolders }: {
  repo: Repo; threadId: string; state: RepoState; actionError: ActionError | null;
  dismissed: string | null; onDismiss: (id: string) => void; onDismissAction: () => void; sending: OpRequest | null; onRun: (request: OpRequest) => Promise<boolean>; onCancel: () => void;
  picker: 'closed' | 'pointer' | 'keyboard'; onPicker: (state: 'closed' | 'pointer' | 'keyboard') => void;
  onFolders: () => void; onZoom: () => void; onLazygit: (() => void) | null; onClose: () => void;
}) {
  const zoomed = useContext(Zoomed);
  const connection = useRealtimeConnectionState();
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [expanded, setExpanded] = useState<string | null>(null);
  // The zoomed view's detail pane: one file, commit or stash at a time.
  const pendingFile = useRef<{ path: string; staged: boolean; before: Repo['changes']; focus: boolean; open: boolean } | null>(null);
  useEffect(() => {
    const pending = pendingFile.current;
    if (!pending || pending.before === repo.changes) return;
    const file = repo.changes.find(c => c.path === pending.path && (pending.staged ? c.area === 'staged' : c.area !== 'staged'));
    if (!file) return;
    pendingFile.current = null;
    setSelection({ kind: 'file', key: changeKey(file) });
    // An open diff follows its file to the other section; a closed one stays closed.
    if (pending.open) setExpanded(changeKey(file));
    setCollapsed(previous => { const next = new Set(previous); next.delete(file.area); return next; });
    if (pending.focus) requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(`[data-file-path="${CSS.escape(file.path)}"][data-file-area="${file.area}"]`)?.focus());
  }, [repo.changes]);
  const [selection, setSelection] = useState<Selection | null>(null);
  const selectedFile = selection?.kind === 'file' ? repo.changes.find(change => changeKey(change) === selection.key) ?? repo.changes.find(change => change.path === selection.key.slice(selection.key.indexOf(':') + 1)) ?? null : null;
  useEffect(() => {
    if (!zoomed) return;
    // Keep the pane useful: a file that stops being changed hands over to the next one.
    if (selection && (selection.kind !== 'file' || selectedFile)) return;
    const first = repo.changes[0];
    setSelection(first ? { kind: 'file', key: changeKey(first) } : repo.commits[0] ? { kind: 'commit', sha: repo.commits[0].sha } : null);
  }, [zoomed, selection, selectedFile, repo.changes, repo.commits]);
  const [copied, copy] = useCopy();
  const branchButton = useRef<HTMLButtonElement>(null);
  const toggle = (key: string) => setCollapsed(previous => {
    const next = new Set(previous);
    if (!next.delete(key)) next.add(key);
    return next;
  });
  const { branch } = repo;
  const totals = repo.changes.reduce((sum, c) => ({ added: sum.added + (c.added ?? 0), removed: sum.removed + (c.removed ?? 0) }), { added: 0, removed: 0 });
  const files = new Set(repo.changes.map(c => c.path)).size + repo.hidden;
  const staged = repo.changes.filter(c => c.area === 'staged');
  // Staged files list before unstaged ones, so a list cut short while still in them has more than it shows.
  const last = repo.changes.at(-1)?.area;
  const stagedCount = repo.hidden > 0 && (last === 'staged' || last === 'conflicted') ? null : staged.length;
  const indexKey = JSON.stringify([branch.oid, staged.map(c => [c.path, c.code, c.added, c.removed])]);
  // From a click until the server replies, the request shows as running, so a repeat click cannot send it again.
  const starting = sending && state.op?.status !== 'running' ? sending : null;
  const op = useMemo<OpState | null>(() => starting ? { id: '', request: starting, origin: 'user', startedAt: 0, status: 'running', progress: null } : state.op, [starting, state.op]);
  /** Unstaged edits and untracked paths can be discarded; staged and conflicted cannot. */
  const discardAction = (change: Repo['changes'][number]) => {
    const { area, path } = change;
    if (area !== 'unstaged' && area !== 'untracked') return null;
    return <HoldButton icon="Trash2" label="Discard" shortcut="d" confirmLabel="Press again to discard" disabled={op?.status === 'running'}
      onConfirm={() => onRun({ kind: 'discard', path, area })} />;
  };
  const indexAction = (change: Repo['changes'][number]) => change.area === 'conflicted' || change.path.endsWith('/') ? null :
    <button type="button" className="gg-ghost gg-index-action" disabled={op?.status === 'running'}
      aria-label={`${change.area === 'staged' ? 'Unstage' : 'Stage'} ${change.path}`} title={`${change.area === 'staged' ? 'Unstage' : 'Stage complete file'} ${change.path} (Space)`}
      onClick={() => {
        pendingFile.current = { path: change.path, staged: change.area !== 'staged', before: repo.changes, focus: document.activeElement?.closest('.gg-change') !== null, open: expanded === changeKey(change) };
        const pending = pendingFile.current;
        const started = change.area === 'staged' ? onRun({ kind: 'unstage', path: change.path })
          : change.area === 'unstaged' || change.area === 'untracked' ? onRun({ kind: 'stage', path: change.path, area: change.area }) : null;
        // An action that never started must not later select a row someone else staged.
        void started?.then(ok => { if (!ok && pendingFile.current === pending) pendingFile.current = null; });
      }}><Icon name={change.area === 'staged' ? 'Minus' : 'Plus'} className="size-3.5" /><span>{change.area === 'staged' ? 'Unstage' : 'Stage'}</span></button>;
  const running = op?.status === 'running' ? op : null;
  const fetched = state.fetch.lastSucceededAt;
  const fetchError = state.fetchRequestError ?? state.fetch.failure?.message ?? null;
  // A user's failure stays until dismissed; a success fades after a few seconds.
  // Cancelling is the user's own choice, so it is not reported as a failure.
  const failure = op?.status === 'failed' && op.origin === 'user' && op.request.kind !== 'fetch' && op.failure.reason !== 'cancelled' && dismissed !== op.id ? op : null;
  // One that had already finished when this view opened is old news, so it stays silent.
  const [finishedBefore] = useState(state.op?.status === 'succeeded' ? state.op.id : null);
  const success = op?.status === 'succeeded' && op.origin === 'user' && op.id !== finishedBefore ? op : null;
  const fresh = useFresh(repo);

  const rpc = useRpc<typeof rpcContract>();
  const [reviewError, setReviewError] = useState<string | null>(null);
  // The New thread screen has no thread to hold the panel.
  const reviewable = state.root !== null && !threadId.startsWith('project:');
  const openReview = async (request: ReviewRequest) => {
    if (!state.root) return;
    setReviewError(null);
    try {
      const target = await rpc.call('reviewTarget', { threadId, root: state.root });
      const unhandled = window.dispatchEvent(new CustomEvent('diff-viewer:open', { cancelable: true, detail: { threadId, target, ...request } }));
      if (unhandled) throw new Error('Diff Viewer is unavailable. Enable it and focus this thread.');
      onClose();
    } catch (cause) { setReviewError(cause instanceof Error ? cause.message : String(cause)); }
  };
  // An untracked folder is not a file in the diff.
  const reviewAction = (path: string) => !reviewable || path.endsWith('/') ? null :
    <button type="button" className="bbp-icon-button" aria-label={`Open ${path} in Diff Viewer`} title="Open this file in Diff Viewer"
      onClick={() => void openReview({ scope: { kind: 'uncommitted' }, anchor: { file: path, line: null, text: null } })}><Icon name="FileDiff" className="size-3.5" /></button>;
  // Diff Viewer records turns in the thread's own checkout only.
  const lastTurn = reviewable && !state.selected && <button type="button" className="gg-ghost gg-last-turn"
    title="Open what changed since this thread’s latest turn started in Diff Viewer" onClick={() => void openReview({ scope: { kind: 'turn' } })}><Icon name="FileDiff" className="size-3.5" />Last turn</button>;
  return <>
    <header className="gg-header">
      <div className="gg-title">
        <button type="button" className="gg-ghost gg-repo" data-folders-trigger disabled={state.op?.status === 'running'} onClick={onFolders}
          title={`${state.root ?? repo.name}${repo.kind === 'dotfiles' ? ' (bare repository)' : ''}\nChange repository (o)`}>
          <Icon name={repo.kind === 'dotfiles' ? 'Home' : 'FolderGit'} className="size-3.5" /><span className="gg-repo-name">{repo.name}</span><Icon name="ChevronDown" className="size-3" />
        </button>
        <h2 className="gg-branch-title"><button ref={branchButton} type="button" className="gg-branch" aria-haspopup="dialog" aria-expanded={picker !== 'closed'}
          onClick={event => onPicker(picker !== 'closed' ? 'closed' : event.detail === 0 ? 'keyboard' : 'pointer')} title={`${branch.head ?? 'Detached HEAD'}\nSwitch branch (b)`}>
          <Icon name={branch.head ? 'GitBranch' : 'Circle'} className="gg-title-icon" /><span className="gg-branch-name">{branch.head ?? 'Detached HEAD'}</span><Icon name="ChevronDown" className="gg-branch-chevron" />
        </button></h2>
        {picker !== 'closed' && <BranchPicker threadId={threadId} instant={picker === 'keyboard'} trigger={branchButton} onSwitch={onRun} onLeave={() => onPicker('closed')} onClose={() => { onPicker('closed'); branchButton.current?.focus({ preventScroll: true }); }} />}
        <span className="gg-spacer" />
        <button type="button" className="bbp-icon-button" onClick={() => void openReview({ scope: { kind: 'uncommitted' } })} disabled={!reviewable} aria-label="Open in Diff Viewer" title="Open in Diff Viewer"><Icon name="FileDiff" className="size-3.5" /></button>
        <button type="button" className="bbp-icon-button" onClick={onZoom} aria-pressed={zoomed}
          aria-label={zoomed ? 'Shrink to pop-up' : 'Expand'} title={zoomed ? 'Shrink to pop-up (_)' : 'Expand (+)'}>
          <span className="gg-swap" data-done={zoomed || undefined} aria-hidden>
            <Icon name="Maximize2" className="size-3.5" /><Icon name="Minimize2" className="size-3.5" />
          </span>
        </button>
        <button type="button" className="bbp-icon-button" onClick={onClose} aria-label="Close" title="Close (q or esc)">
          <Icon name="X" className="size-3.5" />
        </button>
      </div>
      <div className="gg-facts">
        <SyncBar repo={repo} op={op} starting={starting !== null} fetched={fetched} unchecked={fetched === null && !fetchError} onSync={kind => onRun({ kind })} onCancel={onCancel} />
        {branch.upstream && !repo.remotes.some(remote => branch.upstream === `${remote}/${branch.head}`) &&
          <span className="gg-upstream" title={`Tracks ${branch.upstream}`}><Icon name="ArrowRight" className="size-3" /><span className="gg-upstream-name">{branch.upstream}</span></span>}
        {hasDiverged(repo) && <span className="gg-diverged" title="Local and remote both have new commits">
          <Icon name="AlertTriangle" className="size-3.5" />Diverged
          {onLazygit && <button type="button" className="gg-ghost" title="Rebase or merge in lazygit (l)" onClick={onLazygit}>Open lazygit</button>}
        </span>}
        {lastTurn}
      </div>
      {fetchError && repo.remotes.length > 0 && <div className="gg-banner gg-failure" role="alert">
        <Icon name="AlertTriangle" className="size-4" />
        <div className="gg-failure-body">
          <strong>Couldn’t check the remote.</strong> Counts use cached remote data.
          {state.fetch.failure && <p>{hints[state.fetch.failure.reason]}</p>}
          <button type="button" className="gg-ghost" disabled={op?.status === 'running'} onClick={() => onRun({ kind: 'fetch' })}>Retry fetch</button>
          <details><summary>Error details</summary><pre>{fetchError}</pre></details>
        </div>
      </div>}
      {repo.operation && <div className="gg-banner" role="status"><Icon name="AlertTriangle" className="size-4" />
        <span className="gg-banner-text"><strong>{operationNames[repo.operation]} in progress.</strong> Resolve conflicts, then continue or abort in lazygit.</span></div>}
      {actionError && <div className="gg-banner" data-tone={actionError.refused ? 'info' : undefined} role="alert">
        <Icon name={actionError.refused ? 'Clock' : 'CircleX'} className="size-4" /><span className="gg-banner-text">{actionError.text}</span>
        <button type="button" className="bbp-icon-button" aria-label="Dismiss" onClick={onDismissAction}><Icon name="X" className="size-3.5" /></button></div>}
      {reviewError && <div className="gg-banner" role="alert"><Icon name="CircleX" className="size-4" /><span className="gg-banner-text">{reviewError}</span>
        <button type="button" className="bbp-icon-button" aria-label="Dismiss" onClick={() => setReviewError(null)}><Icon name="X" className="size-3.5" /></button></div>}
      {failure && <div className="gg-banner gg-failure" role="alert">
        <Icon name="CircleX" className="size-4" />
        <div className="gg-failure-body">
          <strong>{describe(failure.request).name} failed.</strong> {hints[failure.failure.reason] ?? ''}
          <pre>{failure.failure.message}</pre>
        </div>
        <button type="button" className="bbp-icon-button" aria-label="Dismiss" onClick={() => onDismiss(failure.id)}><Icon name="X" className="size-3.5" /></button>
      </div>}
      {success && <Success key={success.id} summary={success.summary} />}
      {running?.request.kind === 'create-commit' && <div className="gg-banner" data-tone="info" role="status">
        <span className="gg-banner-text">Running commit hooks and signing…</span><button type="button" className="gg-ghost" disabled={starting !== null} onClick={onCancel}>Cancel commit</button>
      </div>}
      {running && <div className="gg-progress" role="progressbar" aria-label={`${describe(running.request).name} progress`}
        aria-valuenow={running.progress?.percent ?? undefined} data-indeterminate={running.progress?.percent == null || undefined}>
        <i style={running.progress?.percent != null ? { width: `${running.progress.percent}%` } : undefined} />
      </div>}
    </header>

    <div className="gg-body" data-split={zoomed || undefined}>
      <div className="gg-list" style={countColumnStyle(repo.changes)}>
      <CommitComposer key={`${threadId}:${state.root}`} threadId={threadId} repository={state.root ?? repo.name} stagedCount={stagedCount} indexKey={indexKey} op={state.op} onRun={onRun}>
        {files === 0 ? <div className="gg-summary"><Icon name="Check" className="gg-clean-mark" />Working tree clean</div>
          : <div className="gg-summary">
            <span><strong>{plural(files, 'file')}</strong> changed</span>
            <LineCounts {...totals} />
          </div>}
      </CommitComposer>
      {files > 0 && <>
        {sections.map(section => {
          const items = repo.changes.filter(c => c.area === section.area);
          if (items.length === 0) return null;
          const closed = collapsed.has(section.area);
          return <section key={section.area} className="gg-section" data-area={section.area}>
            <button type="button" data-row className="gg-section-head" aria-expanded={!closed} onClick={() => toggle(section.area)}>
              <Icon name="ChevronRight" className="gg-chevron" />
              {section.area === 'conflicted' && <Icon name="DiffConflict" className="gg-section-icon" />}
              {section.label}<span className="gg-count">{items.length}</span>
            </button>
            {!closed && <ul>{items.map(change => <ChangeRow key={changeKey(change)} file={change} source={{ kind: 'work-tree', area: change.area }} threadId={threadId}
              flash={fresh.changes.has(changeKey(change)) ? fresh.stamp : null}
              action={<>{!zoomed && expanded === changeKey(change) && reviewAction(change.path)}{indexAction(change)}{discardAction(change)}</>}
              inline={!zoomed}
              open={zoomed ? selection?.kind === 'file' && selection.key === changeKey(change) : expanded === changeKey(change)}
              onToggle={zoomed ? () => setSelection({ kind: 'file', key: changeKey(change) })
                : () => setExpanded(e => e === changeKey(change) ? null : changeKey(change))} />)}</ul>}
          </section>;
        })}
        {repo.hidden > 0 && <p className="gg-note">{plural(repo.hidden, 'more change')} not shown. Open lazygit for the full list.</p>}
      </>}

      {repo.stashes.length > 0 && <section className="gg-section gg-stashes">
        <button type="button" data-row className="gg-section-head" aria-expanded={!collapsed.has('stashes')} onClick={() => toggle('stashes')}>
          <Icon name="ChevronRight" className="gg-chevron" />
          Stashes<span className="gg-count">{repo.stashes.length}</span>
        </button>
        {!collapsed.has('stashes') && <StashList stashes={repo.stashes} threadId={threadId} op={op} copied={copied} onCopy={copy} onRun={onRun}
          {...zoomed ? { selected: selection?.kind === 'stash' ? selection.sha : null, onSelect: (sha: string) => setSelection({ kind: 'stash', sha }) } : {}} />}
      </section>}

      {repo.commits.length > 0 && <section className="gg-section gg-commits">
        <button type="button" data-row className="gg-section-head" aria-expanded={!collapsed.has('commits')} onClick={() => toggle('commits')}>
          <Icon name="ChevronRight" className="gg-chevron" />
          Commits<span className="gg-count">{repo.commits.length}</span>
        </button>
        {!collapsed.has('commits') && <CommitList commits={repo.commits} threadId={threadId} copied={copied} onCopy={copy} fresh={fresh.commits} stamp={fresh.stamp}
          {...zoomed ? { selected: selection?.kind === 'commit' ? selection.sha : null, onSelect: (sha: string) => setSelection({ kind: 'commit', sha }) } : {}} />}
      </section>}
      </div>
      {zoomed && <aside className="gg-detail" aria-label="Details">
        {selection?.kind === 'file' && selectedFile ? <>
          <div className="gg-detail-head">
            <span className="gg-code" data-code={selectedFile.code}>{selectedFile.code === '?' ? 'U' : selectedFile.code === 'U' ? '!' : selectedFile.code}</span>
            {indexAction(selectedFile)}
            <span className="gg-detail-path">{selectedFile.origPath ? `${selectedFile.origPath} → ` : ''}{selectedFile.path}</span>
            {reviewAction(selectedFile.path)}
          </div>
          {selectedFile.path.endsWith('/')
            ? <p className="gg-note">An untracked folder. Its files appear once one of them is added.</p>
            : <DiffPane file={selectedFile} source={{ kind: 'work-tree', area: selectedFile.area }} threadId={threadId} fill />}
        </> : selection && selection.kind !== 'file'
          ? <CommitPanel key={selection.sha} sha={selection.sha} threadId={threadId} copied={copied} onCopy={copy} lanes={[]} width={0} stash={selection.kind === 'stash'} titled />
          : <p className="gg-note gg-detail-empty">Select a file, stash or commit.</p>}
      </aside>}
    </div>

    {/* Always mounted, so a screen reader hears the message arrive; it takes no space while empty. */}
    <footer className="gg-footer" role="status" data-tone={state.error ? 'danger' : undefined}>{state.error ? `Out of date: ${state.error}` : connection !== 'connected' ? 'Reconnecting…' : null}</footer>
  </>;
}

/** The result of an action that just finished, for six seconds from when it shows. The last one is its exit. */
function Success({ summary }: { summary: string }) {
  const [stage, setStage] = useState<'shown' | 'leaving' | 'gone'>('shown');
  // Timed here, not from the operation's finish time: that is the host's clock, which can differ from this one.
  useEffect(() => {
    const leave = setTimeout(() => setStage('leaving'), 5000);
    const end = setTimeout(() => setStage('gone'), 6000);
    return () => { clearTimeout(leave); clearTimeout(end); };
  }, []);
  if (stage === 'gone') return null;
  return <div className="gg-success" role="status" data-leaving={stage === 'leaving' || undefined}><Icon name="CircleCheck" className="size-4" />{summary}</div>;
}

/** Rows new or changed since the last snapshot, so live updates are visible as they land. */
function useFresh(repo: Repo) {
  const changes = new Map(repo.changes.map(change => [changeKey(change), `${change.code}:${change.added}/${change.removed}`]));
  const commits = new Map(repo.commits.map(commit => [commit.sha, '']));
  const stamp = JSON.stringify([...changes, ...commits]);
  const previous = useRef<{ changes: Map<string, string>; commits: Map<string, string> } | null>(null);
  // Compare in render, record after commit: render may run twice, so it must not mutate.
  const fresh = useMemo(() => ({
    changes: freshKeys(previous.current?.changes ?? null, changes),
    commits: freshKeys(previous.current?.commits ?? null, commits),
    stamp,
  }), [stamp]);
  useEffect(() => { previous.current = { changes, commits }; }, [stamp]);
  return fresh;
}
