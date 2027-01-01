import { memo, useId, useState, useEffect, type ReactNode } from 'react';
import { AppDeck, ToolRepair } from '../../executor/deck.tsx';
import type { AppView, RequestApp } from '../../executor/src/apps.ts';
import type { Extras, RunView, RunStatus } from '../contracts.ts';
import { formatRunCallCount, summarizeCallCounts } from './phase-state.ts';
import '../app.css';

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}
export function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return `${hours}h ${String(remMinutes).padStart(2, '0')}m`;
}
export function statusDisplayLabel(status: RunStatus): string {
  switch (status) {
    case 'running':
      return 'Running';
    case 'succeeded':
      return 'Completed';
    case 'failed':
      return 'Failed';
    case 'stopped':
      return 'Stopped';
    case 'interrupted':
      return 'Interrupted';
  }
}

interface AppActions {
  loadPatch: (branch: string, path: string) => Promise<string | null>;
  loadApps: () => Promise<AppView[]>;
  evict: () => Promise<boolean>;
  request: RequestApp;
  openPanel: () => boolean;
}

export function RunCard({
  run,
  now,
  progress,
  children,
  footer,
  ...actions
}: AppActions & {
  run: RunView;
  now: number;
  progress: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
}) {
  const [expanded, setExpanded] = useState(true);
  const headingId = useId();
  const bodyId = useId();
  const isRunning = run.status === 'running';
  const counts = summarizeCallCounts(run.calls);
  const callCountText = formatRunCallCount(counts, isRunning);
  const elapsedMs = (run.finishedAt ?? (isRunning ? now : run.updatedAt)) - run.startedAt;
  return (
    <section className="cm-card" data-status={run.status} aria-label={`Code Mode: ${run.label}`}>
      <div className="cm-card-top">
        <button
          type="button"
          id={headingId}
          className="cm-card-head-btn"
          aria-expanded={expanded}
          aria-controls={bodyId}
          onClick={() => setExpanded((v) => !v)}
        >
          <span className="cm-head-row-primary">
            <svg viewBox="0 0 16 16" className="cm-brand-icon" data-status={run.status} aria-hidden="true">
              <path d="M5 4 1 8l4 4m6-8 4 4-4 4M9.5 2l-3 12" fill="none" stroke="currentColor" strokeWidth="1.5" />
            </svg>
            <span className="cm-title" title={run.label}>
              {run.label}
            </span>
          </span>
          <span className="cm-head-row-meta">
            <span className="cm-head-stats">
              {callCountText && (
                <span>
                  {callCountText}
                  {counts.failed > 0 && (
                    <span
                      className="cm-phase-fail-note"
                      data-tone={run.status === 'failed' ? 'danger' : 'warning'}
                    >
                      {' '}· {counts.failed} failed
                    </span>
                  )}
                </span>
              )}
              <span>{formatElapsed(elapsedMs)}</span>
            </span>
            {!isRunning && (
              <span className="cm-status-badge" data-status={run.status}>
                {statusDisplayLabel(run.status)}
              </span>
            )}
          </span>
          <svg
            viewBox="0 0 16 16"
            className={expanded ? 'cm-chevron cm-head-chevron cm-chevron-open' : 'cm-chevron cm-head-chevron'}
            aria-hidden="true"
          >
            <path d="m3 6 5 5 5-5" fill="none" stroke="currentColor" strokeWidth="1.5" />
          </svg>
        </button>
        <div className="cm-card-bar-wrap">{progress}</div>
      </div>

      <section
        id={bodyId}
        role="region"
        aria-labelledby={headingId}
        className="cm-collapse cm-card-body-wrap"
        data-open={expanded ? 'true' : 'false'}
        aria-hidden={!expanded}
        inert={!expanded}
      >
        <div className="cm-collapse-inner">
          <div className="cm-card-body">
            {children}
            {run.extras && (
              <Evidence
                {...actions}
                threadId={run.originThreadId}
                info={run.extras}
              />
            )}
          </div>
        </div>
      </section>

      {footer}
    </section>
  );
}

function Scratch({ scratch, evict }: { scratch: NonNullable<Extras['scratch']>; evict: AppActions['evict'] }) {
  const [message, setMessage] = useState('');
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (scratch.state !== 'warm' || scratch.expires <= now) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(1000, scratch.expires - now));
    return () => clearTimeout(timer);
  }, [scratch, now]);
  if (scratch.state === 'pending') return <p role="status">{scratch.notice ?? 'Warm QuickJS in use'}</p>;
  if (scratch.state === 'unsaved') return <p role="status" className="cm-reset">{scratch.notice ?? 'Scratch not saved.'}</p>;
  if (scratch.state !== 'warm' || scratch.expires <= now) {
    return (
      <p className="cm-reset" role="status">
        Scratch {scratch.state === 'warm' ? 'expired' : scratch.state}. Previous bindings are unavailable.
      </p>
    );
  }
  return (
    <details className="cm-scratch">
      <summary>
        Warm QuickJS · {scratch.bindings.length} {scratch.bindings.length === 1 ? 'binding' : 'bindings'}
      </summary>
      {(message || scratch.notice) && <p role="status">{message || scratch.notice}</p>}
      <div className="cm-scratch-meta">
        <span>
          {formatBytes(scratch.bytes)} of 256 KiB · expires in {formatElapsed(scratch.expires - now)}
        </span>
        <button
          type="button"
          className="cm-ghost-btn"
          onClick={() =>
            void evict().then(
              (ok) => setMessage(ok ? 'Scratch cleared.' : 'This snapshot is no longer current.'),
              () => setMessage('Could not clear scratch.'),
            )
          }
        >
          Evict
        </button>
      </div>
      <dl>
        {scratch.bindings.map(({ name, type }, i) => (
          <div key={i}>
            <dt>{name}</dt>
            <dd>{type}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

const Patch = memo(function Patch({ id, branch, path, partial, loadPatch }: {
  id: string;
  branch: string;
  path: string;
  partial: boolean;
  loadPatch: AppActions['loadPatch'];
}) {
  const [text, setText] = useState<string | null>();
  useEffect(() => {
    let live = true;
    void loadPatch(branch, path).then(
      value => { if (live) setText(value); },
      () => { if (live) setText(null); },
    );
    return () => { live = false; };
  }, [branch, path, loadPatch]);
  return (
    <pre id={id} role="region" tabIndex={0} aria-label={path + ' patch'}>
      {text === undefined ? 'Loading patch…' : text === null ? 'Patch unavailable.' :
        text.split('\n').map((line, i) => <span key={i} data-sign={line[0]}>{line + '\n'}</span>)}
      {text && partial ? 'Patch truncated' : ''}
    </pre>
  );
});

const Evidence = memo(function Evidence({ info, request, openPanel, evict, loadPatch, loadApps, threadId }:
  AppActions & { info: Extras; threadId: string }) {
  const region = useId();
  const [apps, setApps] = useState<AppView[]>();
  const appCount = info.apps.length;
  useEffect(() => {
    if (!appCount) return;
    let live = true;
    void loadApps().then(
      value => { if (live) setApps(value); },
      () => { if (live) setApps([]); },
    );
    return () => { live = false; };
  }, [appCount, loadApps]);
  const [selection, select] = useState<string>();
  const file = info.files.find((f) => JSON.stringify([f.branch, f.path]) === selection);
  return (
    <>
      {info.repair && <ToolRepair repair={info.repair} />}
      {appCount > 0 && (apps?.length
        ? <AppDeck threadId={threadId} apps={apps} request={request} openPanel={openPanel} />
        : <p role="status">{apps ? 'Apps unavailable.' : 'Loading apps…'}</p>)}
      {info.files.length > 0 && (
        <section className="cm-files" aria-label="Worktree diffs">
          <div>
            <strong>Worktree diffs</strong>
            {info.files.map((f) => {
              const key = JSON.stringify([f.branch, f.path]);
              return (
                <button
                  type="button"
                  key={key}
                  aria-expanded={key === selection}
                  aria-controls={key === selection ? region : undefined}
                  onClick={() => select(key === selection ? undefined : key)}
                  title={f.branch + ' · ' + f.path}
                >
                  <span>{f.path}</span>
                  {f.added > 0 && <ins>+{f.added}</ins>}
                  {f.removed > 0 && <del>-{f.removed}</del>}
                  {f.partial ? '…' : ''}
                </button>
              );
            })}
          </div>
          {file && (
            <Patch key={file.revision} id={region} branch={file.branch} path={file.path}
              partial={file.partial} loadPatch={loadPatch} />
          )}
        </section>
      )}
      {info.scratch && <Scratch evict={evict} scratch={info.scratch} />}
      {info.delta.length > 0 && (
        <details className="cm-scratch">
          <summary>Tool catalogue changes</summary>
          <pre>{info.delta.join('\n')}</pre>
        </details>
      )}
    </>
  );
});
