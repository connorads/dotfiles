import { useEffect, useRef, useState } from 'react';
import { ChipPopover } from '@bb-plugins/chip';
import { experimental_Icon as Icon, useRpc } from '@get-bb/plugin-sdk/app';
import type { CommitLookup, rpcContract } from './contracts.ts';
import type { CommitLink } from './chat-links.ts';
import { CommitPanel } from './commits.tsx';
import { chip } from './popover.tsx';
import { renew, useRepo } from './repo-store.ts';
import { message, useCopy } from './ui.tsx';

type Lookup = { kind: 'searching' | 'opening' } | { kind: 'error'; message: string }
  | { kind: 'choices'; hostId: string; result: CommitLookup }
  | { kind: 'ready'; root: string; sha: string };

/** Chat opens a commit directly, including commits outside the recent history list. */
export function CommitPreview({ threadId, sha, onClose, onRepository }: CommitLink & { onClose: () => void; onRepository: () => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const state = useRepo(threadId, rpc);
  const currentRoot = useRef(state.root);
  currentRoot.current = state.root;
  const [copied, copy] = useCopy();
  const [lookup, setLookup] = useState<Lookup>({ kind: 'searching' });
  const [choice, setChoice] = useState<{ hostId: string; root: string; sha: string } | null>(null);
  useEffect(() => {
    let live = true;
    setLookup({ kind: 'searching' });
    void rpc.call('findCommit', { threadId, sha }).then(result => {
      if (!live) return;
      const match = result.matches[0];
      if (match && result.matches.length === 1 && result.unchecked === 0) {
        if (match.root === currentRoot.current) setLookup({ kind: 'ready', ...match });
        else setChoice({ hostId: result.hostId, ...match });
      }
      else setLookup({ kind: 'choices', hostId: result.hostId, result });
    }).catch(cause => { if (live) setLookup({ kind: 'error', message: message(cause) }); });
    return () => { live = false; };
  }, [rpc, threadId, sha]);
  useEffect(() => {
    if (!choice) return;
    let live = true;
    setLookup({ kind: 'opening' });
    void rpc.call('openCheckout', { threadId, hostId: choice.hostId, path: choice.root }).then(async () => {
      await renew(threadId);
      if (live) setLookup({ kind: 'ready', root: choice.root, sha: choice.sha });
    }).catch(cause => { if (live) setLookup({ kind: 'error', message: message(cause) }); });
    return () => { live = false; };
  }, [rpc, threadId, choice]);
  const repo = state.snapshot?.kind === 'none' ? null : state.snapshot;
  return <ChipPopover className="gg-dialog" panelClassName="gg-panel" aria-label={`Commit ${sha}`} anchor={null}
    trigger={() => chip(threadId)} width={760} instant onClose={onClose}
    onKeyDown={event => {
      if (event.key !== 'q' || event.metaKey || event.ctrlKey || event.altKey || event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
      event.preventDefault();
      onClose();
    }}>
    <header className="bbp-head">
      <h2 className="bbp-title" title={lookup.kind === 'ready' ? lookup.root : undefined}>{lookup.kind === 'ready' ? repo?.name ?? 'Git Glance' : 'Find commit'} · {sha}</h2>
      <button type="button" className="gg-ghost" onClick={onRepository}>Git status</button>
      <button type="button" className="bbp-icon-button" aria-label="Close" title="Close (q or esc)" onClick={onClose}><Icon name="X" className="size-3.5" /></button>
    </header>
    <div className="gg-body">
      {lookup.kind === 'ready' && state.root === lookup.root && repo ? <CommitPanel key={`${lookup.root}:${lookup.sha}`} sha={lookup.sha} threadId={threadId} copied={copied} onCopy={copy} lanes={[]} width={0} preview />
        : lookup.kind === 'choices' ? <section className="gg-folder-picker">
          <p className="gg-note" role="status">{lookup.result.matches.length
            ? 'Choose a repository containing this commit.' : 'Commit not found in known repositories. Try a longer hash or choose a repository in Git status.'}</p>
          {lookup.result.unchecked > 0 && <p className="gg-note">Some repositories could not be checked. Results may be incomplete.</p>}
          <ul className="gg-commit-list">{lookup.result.matches.map(match => <li key={match.root}>
            <button type="button" className="gg-commit" title={match.root} onClick={() => setChoice({ hostId: lookup.hostId, ...match })}>
              <Icon name="GitBranch" className="size-3.5" /><span className="gg-subject">{match.root}</span>
              <span className="gg-short">{match.sha.slice(0, 10)}</span>
            </button>
          </li>)}</ul>
        </section>
        : <p className={`gg-note${lookup.kind === 'error' ? ' gg-danger' : ''}`} role={lookup.kind === 'error' ? 'alert' : 'status'}>
          {lookup.kind === 'error' ? lookup.message : lookup.kind === 'searching' ? 'Looking for commit…'
            : lookup.kind === 'opening' ? 'Opening repository…' : state.error ?? 'Repository selection changed. Reopen the commit.'}
        </p>}
    </div>
  </ChipPopover>;
}
