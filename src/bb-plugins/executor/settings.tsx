import { useEffect, useLayoutEffect, useRef, useState, type FocusEvent, type FormEvent } from 'react';
import { UrlLink } from '@get-bb/plugin-sdk/app';
import { AppList } from './app-list.tsx';
import { RefreshProblem, useCheckAll } from './check-all.tsx';
import { Button } from './components/ui/button.tsx';
import type { AlwaysGrantView, ConnectionView, ProjectView, ScopedChoiceView, SignInView } from './contracts.ts';
import { ShimmerText } from './shimmer.tsx';
import { SignInPanel } from './sign-in.tsx';
import {
  checkAll, checkOne, dotStateFor, globalDefaultOf, healthKind, message, refresh, rpc, setGlobalDefault,
  setProjectChoice, startSignIn, timeAgo, useExecutor, useNow, type Choice,
} from './store.ts';

const STATUS: Record<ConnectionView['status'], string> = {
  'signed-in': 'Signed in',
  'signed-out': 'Signed out',
  'signing-in': 'Waiting for approval',
};

const MAX_SETTINGS_APPS = 10;

function choiceValue(choice: ScopedChoiceView | null | undefined): string {
  if (!choice) return 'inherit';
  return choice.kind === 'off' ? 'off' : `c:${choice.id}`;
}

function parseChoiceValue(raw: string): Choice {
  if (raw === 'inherit') return { kind: 'default' };
  if (raw === 'off') return { kind: 'off' };
  return { kind: 'connection', id: raw.slice(2) };
}

type Held = { control: HTMLElement; row: HTMLElement | null; list: HTMLElement | null; index: number };

function heldAt(control: HTMLElement): Held {
  const row = control.closest<HTMLElement>('li');
  const list = row?.parentElement ?? null;
  return { control, row, list, index: row && list ? Array.from(list.children).indexOf(row) : 0 };
}

/** The same row, else the one now at its place in the same list, else a connection, else the URL field. */
function placeFor({ row, list, index }: Held, section: HTMLElement): HTMLElement | null {
  const rows = (list?.isConnected ? list : section.querySelector('ul[aria-label="Connections"]'))?.children;
  const next = row?.isConnected ? row : rows?.[Math.min(index, rows.length - 1)];
  return next?.querySelector<HTMLElement>('.ex-signin a') ?? next?.querySelector<HTMLElement>('button')
    ?? section.querySelector<HTMLElement>('input[aria-label="Connection URL"]');
}

export function ExecutorSettings() {
  const { view, loadError } = useExecutor();
  const check = useCheckAll(view, loadError);
  const section = useRef<HTMLDivElement>(null);
  const checkedOnMount = useRef(false);
  // Lazily verify stale signed-in connections when Settings opens.
  useEffect(() => {
    if (!view || checkedOnMount.current) return;
    checkedOnMount.current = true;
    if (view.connections.some(c => c.status === 'signed-in')) void checkAll(false);
  }, [view]);
  // The control that holds focus, with its place in a list. A refreshed state can remove it: Sign out becomes Sign in,
  // a sign-in ends, a removed row goes. Focus then falls to the page body, so put it back at that place.
  const held = useRef<Held | null>(null);
  const trackFocus = {
    onFocus: (event: FocusEvent<HTMLElement>) => { held.current = heldAt(event.target); },
    // Leaving on purpose forgets it. A window that loses focus keeps its active element, so that does not count.
    onBlur: (event: FocusEvent<HTMLElement>) => { if (document.activeElement !== event.target) held.current = null; },
  };
  // Layout effect: it runs before ChipPopover sees the focused control go and puts focus on the dialog.
  useLayoutEffect(() => {
    const lost = held.current;
    if (!lost || lost.control.isConnected || !section.current) return;
    held.current = null;
    if (!document.activeElement || document.activeElement === document.body) placeFor(lost, section.current)?.focus({ preventScroll: true });
  });

  const hasChecked = view?.connections.some(c => c.health?.checkedAt !== null) ?? false;
  const now = useNow(15_000, hasChecked);

  const problem = check.problem && <RefreshProblem reason={check.problem} stale={view !== null} retry={check.retry} />;
  if (!view && problem) return <div className="ex-settings-body" {...trackFocus}>{problem}</div>;
  if (!view) return <p className="text-sm text-muted-foreground" role="status">Loading connections…</p>;

  const anySignedIn = view.connections.some(c => c.status === 'signed-in');
  const liveCount = view.connections.filter(c => healthKind(c, view.errors[c.id]) === 'ok').length;
  const attentionCount = view.connections.filter(c => {
    const k = healthKind(c, view.errors[c.id]);
    return k === 'reauth' || k === 'unreachable' || k === 'degraded' || k === 'error';
  }).length;
  const globalDefault = globalDefaultOf(view);
  const projects = [...(view.projects ?? [])].sort((a, b) => a.name.localeCompare(b.name));

  return <div ref={section} className="ex-settings-body w-full space-y-5" {...trackFocus}>
    {problem}
    <div className="ex-settings-head">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-2.5">
          <h3 className="ex-heading">Connections</h3>
          {view.connections.length > 0 && (liveCount > 0 || attentionCount > 0) && <span className="ex-summary-line">
            {liveCount > 0 && <span className="ex-summary-item" data-state="ok">
              <span className="ex-dot" data-state="ok" aria-hidden="true" />{liveCount} live
            </span>}
            {attentionCount > 0 && <span className="ex-summary-item" data-state="danger">
              <span className="ex-dot" data-state="danger" aria-hidden="true" />{attentionCount} need{attentionCount === 1 ? 's' : ''} attention
            </span>}
          </span>}
        </div>
        <p className="ex-muted mt-1 leading-relaxed">
          Threads use their own pick first, then their parent thread, then their project default, then the global default.
        </p>
        {!view.toolsReady && view.connections.length > 0 &&
          <p className="ex-muted mt-1">Tools appear in new threads after the first sign-in.</p>}
      </div>
      {anySignedIn && <Button size="sm" variant="outline" aria-disabled={check.checking || undefined} onClick={() => {
        if (!check.checking) void check.run();
      }}><ShimmerText text={check.checking ? 'Checking…' : 'Check all'} active={check.checking} /></Button>}
    </div>

    {view.connections.length === 0
      ? <p className="text-sm text-muted-foreground">No connections yet.</p>
      : <ul className="ex-settings-list" aria-label="Connections">
        {view.connections.map(connection => <ConnectionRow key={connection.id} connection={connection}
          signIn={view.signIns.find(s => s.id === connection.id)} error={view.errors[connection.id]} now={now} />)}
      </ul>}

    {view.connections.length > 0 && <ProjectDefaultsSection
      connections={view.connections}
      globalDefault={globalDefault}
      projects={projects}
    />}

    {(view.grants?.length ?? 0) > 0 && <AllowedToolsSection grants={view.grants} />}

    <AddConnection count={view.connections.length} />
  </div>;
}

function ProjectDefaultsSection({ connections, globalDefault, projects }: {
  connections: readonly ConnectionView[];
  globalDefault: ScopedChoiceView | null;
  projects: readonly ProjectView[];
}) {
  const [saving, setSaving] = useState<ReadonlyMap<string, string>>(new Map());
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map());
  const inFlight = useRef(new Set<string>());

  async function run(key: string, pendingValue: string, task: () => Promise<void>) {
    if (inFlight.current.has(key)) return;
    inFlight.current.add(key);
    setErrors(prev => { const next = new Map(prev); next.delete(key); return next; });
    setSaving(prev => new Map(prev).set(key, pendingValue));
    try {
      await task();
    } catch (cause) {
      setErrors(prev => new Map(prev).set(key, message(cause)));
    } finally {
      inFlight.current.delete(key);
      setSaving(prev => { const next = new Map(prev); next.delete(key); return next; });
    }
  }

  const globalLabel = globalDefault?.kind === 'connection'
    ? (connections.find(c => c.id === globalDefault.id)?.name ?? globalDefault.id)
    : 'Off';

  return <section className="ex-settings-section space-y-4">
    <div className="ex-global-row">
      <h3 className="ex-heading">Global default</h3>
      <select className="ex-select" aria-label="Global default"
        value={saving.get('global') ?? (globalDefault ? choiceValue(globalDefault) : 'off')}
        aria-busy={saving.has('global') || undefined}
        onChange={event => {
          const val = event.target.value;
          const next: ScopedChoiceView = val === 'off' ? { kind: 'off' } : { kind: 'connection', id: val.slice(2) };
          void run('global', val, () => setGlobalDefault(next));
        }}>
        <option value="off">Off</option>
        {connections.map(c => <option key={c.id} value={`c:${c.id}`}>{c.name}</option>)}
      </select>
    </div>
    {errors.has('global') && <p className="ex-error" role="alert">Could not change global default. {errors.get('global')}</p>}

    {projects.length > 0 && <div>
      <h3 className="ex-heading">Project defaults</h3>
      <table className="ex-projects-table mt-2" aria-label="Project defaults">
        <thead><tr><th>Project</th><th>Connection</th></tr></thead>
        <tbody>
          {projects.map(project => {
            const key = `project:${project.id}`;
            const currentValue = saving.get(key) ?? choiceValue(project.choice);
            return <tr key={project.id}>
              <td>
                <div className="truncate font-medium text-foreground">{project.name}</div>
                {errors.has(key) && <p className="ex-error" role="alert">{errors.get(key)}</p>}
              </td>
              <td>
                <select className="ex-select" aria-label={`${project.name} default connection`}
                  value={currentValue} aria-busy={saving.has(key) || undefined}
                  onChange={event => {
                    const val = event.target.value;
                    void run(key, val, () => setProjectChoice(project.id, parseChoiceValue(val)));
                  }}>
                  <option value="inherit">Inherit ({globalLabel})</option>
                  <option value="off">Off</option>
                  {connections.map(c => <option key={c.id} value={`c:${c.id}`}>{c.name}</option>)}
                </select>
              </td>
            </tr>;
          })}
        </tbody>
      </table>
    </div>}
  </section>;
}

/**
 * One action at a time per row: buttons wait while a request is in flight, and its failure shows in the row.
 * They use aria-disabled, not disabled, because a disabled button drops keyboard focus to the page body.
 */
function ConnectionRow({ connection, signIn, error, now }: {
  connection: ConnectionView;
  signIn: SignInView | undefined;
  error: string | undefined;
  now: number;
}) {
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const run = (work: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    work().catch(cause => setFailure(message(cause))).finally(() => setBusy(false));
  };
  const id = { id: connection.id };
  const waiting = busy || undefined;
  const kind = healthKind(connection, error);
  const dotState = dotStateFor(kind);
  const health = connection.health;
  const isChecking = kind === 'checking';
  const apps = health?.apps ?? [];
  const toolText = health?.toolCount !== null && health?.toolCount !== undefined
    ? `${health.toolCount.toLocaleString()} tool${health.toolCount === 1 ? '' : 's'}`
    : null;
  const healthDetail = kind === 'checking' ? 'Checking…'
    : kind === 'reauth' ? 'Sign-in rejected'
    : kind === 'unreachable' ? 'Offline'
    : kind === 'degraded' ? 'App unavailable in Executor'
    : kind === 'error' ? 'Error'
    : kind === 'ok' ? [toolText, health?.checkedAt ? timeAgo(health.checkedAt, now) : null].filter(Boolean).join(' · ')
    : null;
  const rowError = error ?? (kind === 'unreachable' || kind === 'reauth' || kind === 'degraded' ? health?.message : null);

  return <li className="ex-connection-row" aria-busy={waiting || isChecking || undefined}>
    <div className="ex-connection">
      <div className="ex-connection-name min-w-0 flex-1">
        <div className="flex items-center gap-2 text-sm font-medium text-foreground">
          <span className="ex-dot" data-state={dotState} aria-hidden="true" />
          <span className="truncate">{connection.name}</span>
          {connection.isDefault && <span className="ex-badge">Default</span>}
          {connection.approvalMode === 'browser' && <span className="ex-badge" title="Approves in browser">browser</span>}
        </div>
        <div className="ex-connection-host" title={connection.url}>
          <span className="ex-status" data-state={dotState}>{healthDetail || STATUS[connection.status]}</span>
          {' '}· {connection.host || connection.url}
        </div>
      </div>
      {connection.status === 'signed-out' &&
        <>
          <Button size="sm" aria-disabled={waiting} onClick={() => run(() => startSignIn(connection.id, 'browser'))}>Sign in</Button>
          <Button size="sm" variant="ghost" aria-disabled={waiting}
            onClick={() => run(() => startSignIn(connection.id, 'device'))}>Use a code</Button>
        </>}
      {connection.status === 'signed-in' &&
        <>
          <Button size="sm" variant="ghost" aria-disabled={waiting || isChecking || undefined}
            onClick={() => { if (!isChecking) run(() => checkOne(connection.id, true)); }}>
            <ShimmerText text={isChecking ? 'Checking…' : 'Check'} active={isChecking} />
          </Button>
          <Button size="sm" variant="ghost" aria-disabled={waiting}
            onClick={() => run(() => startSignIn(connection.id, 'browser'))}>Reconnect</Button>
          <Button size="sm" variant="ghost" aria-disabled={waiting} onClick={() => run(() => rpc().call('signOut', id))}>Sign out</Button>
        </>}
      <Button size="sm" variant={confirmRemove ? 'destructive' : 'ghost'} aria-disabled={waiting}
        onBlur={() => setConfirmRemove(false)}
        onClick={() => {
          if (busy) return;
          if (!confirmRemove) { setConfirmRemove(true); return; }
          run(() => rpc().call('remove', id).finally(() => setConfirmRemove(false)));
        }}>{confirmRemove ? 'Confirm remove' : 'Remove'}</Button>
    </div>
    {apps.length > 0 && <p className="ex-settings-apps">
      <AppList apps={apps} max={MAX_SETTINGS_APPS} />
      {kind === 'degraded' && <>{' '}<UrlLink className="ex-link" href={connection.webUrl}>Open Executor <span aria-hidden="true">↗</span></UrlLink></>}
    </p>}
    {signIn && <SignInPanel signIn={signIn} name={connection.name} />}
    {rowError && <p className="ex-error" role="alert">{rowError}</p>}
    {failure && <p className="ex-error" role="alert">{failure}</p>}
  </li>;
}

const asksForBrowser = (url: string) => URL.parse(url.trim())?.searchParams.get('elicitation_mode') === 'browser';

/**
 * The name is optional, as in the popover's form: an empty one becomes the next "Connection N".
 * Every outcome shows under the form and clears when the URL changes.
 */
function AddConnection({ count }: { count: number }) {
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [browserApprovals, setBrowserApprovals] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fallbackName = `Connection ${count + 1}`;

  function buildUrl(raw: string): string {
    const trimmed = raw.trim();
    // Rewrite only a URL that disagrees with the checkbox, so any other URL reaches the server as pasted.
    if (browserApprovals === asksForBrowser(trimmed)) return trimmed;
    const parsed = URL.parse(trimmed);
    if (!parsed) return trimmed;
    if (browserApprovals) parsed.searchParams.set('elicitation_mode', 'browser');
    else parsed.searchParams.delete('elicitation_mode');
    return parsed.href;
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !url.trim()) return;
    setBusy(true);
    setProblem(null);
    const named = name.trim() || fallbackName;
    try {
      const result = await rpc().call('add', { name: named, url: buildUrl(url) });
      if (!result.ok) { setProblem(result.message); return; }
      setName('');
      setUrl('');
      setBrowserApprovals(false);
      try {
        await startSignIn(result.id, 'browser');
      } catch (cause) {
        setProblem(`${named} was added, but its sign-in did not start. ${message(cause)} Use Sign in on its row.`);
      }
    } catch (cause) {
      setProblem(message(cause));
    } finally {
      setBusy(false);
    }
  }

  // Inputs are read-only while the add runs: a success clears them, so edits made meanwhile would be lost.
  return <form className="ex-settings-section" onSubmit={event => void submit(event)} aria-label="Add connection">
    <h3 className="ex-heading">Add connection</h3>
    <p className="ex-muted mt-1 leading-relaxed">
      In Executor, open Connect, create or pick a scoped connection, and copy its MCP URL.
    </p>
    <div className="mt-2 flex flex-wrap gap-2">
      <input className="ex-input flex-[1_1_140px]" aria-label="Connection name" placeholder={fallbackName} autoComplete="off"
        maxLength={60} readOnly={busy} value={name} onChange={event => setName(event.target.value)} />
      <input className="ex-input flex-[3_1_220px]" aria-label="Connection URL" placeholder="https://mcp.executor.sh/mcp?connection=…" autoComplete="off"
        readOnly={busy} value={url} onChange={event => {
          const next = event.target.value;
          setUrl(next);
          setProblem(null);
          // Only when the mode arrives: a later edit must not tick a box the person cleared.
          if (asksForBrowser(next) && !asksForBrowser(url)) setBrowserApprovals(true);
        }} required />
      {/* aria-disabled, not disabled: a disabled button drops keyboard focus to the page body. */}
      <Button type="submit" size="sm" aria-disabled={busy || !url.trim() || undefined}>{busy ? 'Adding…' : 'Add and sign in'}</Button>
    </div>
    <label className="ex-check-option">
      <input type="checkbox" checked={browserApprovals} disabled={busy} onChange={event => setBrowserApprovals(event.target.checked)} />
      <span>Use browser approval links (<code>elicitation_mode=browser</code>)</span>
    </label>
    {problem && <p className="ex-error" role="alert">{problem}</p>}
  </form>;
}

function AllowedToolsSection({ grants }: { grants: readonly AlwaysGrantView[] }) {
  const [removing, setRemoving] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);

  async function revoke(grant: AlwaysGrantView) {
    const id = `${grant.connectionId}:${grant.key}`;
    if (removing.has(id)) return;
    setRemoving(prev => new Set(prev).add(id));
    setError(null);
    try {
      await rpc().call('revokeGrant', { connectionId: grant.connectionId, key: grant.key });
      await refresh();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setRemoving(prev => { const next = new Set(prev); next.delete(id); return next; });
    }
  }

  return <section className="ex-settings-section space-y-2" aria-label="Allowed tools">
    <div>
      <h3 className="ex-heading">Allowed tools</h3>
      <p className="ex-muted mt-0.5">
        Tools saved with Always allow run without opening an approval card.
      </p>
    </div>
    <ul className="ex-settings-list" aria-label="Saved tool approvals">
      {grants.map(grant => {
        const id = `${grant.connectionId}:${grant.key}`;
        const busy = removing.has(id);
        const label = grant.scope === 'app' ? `All ${grant.appName} tools` : `${grant.appName} / ${grant.tool ?? grant.key}`;
        return <li key={id} className="ex-connection-row">
          <div className="ex-grant-row">
            <div className="min-w-0 flex-1">
              <span className="ex-badge">{grant.connectionName}</span>{' '}
              <span className="text-sm font-medium text-foreground">{grant.appName}</span>
              {grant.scope === 'app'
                ? <span className="ex-muted">, all tools</span>
                : <><span className="ex-muted"> / </span><code className="ex-approval-tool">{grant.tool}</code></>}
            </div>
            <Button size="sm" variant="ghost" aria-label={`Remove ${label}`} aria-disabled={busy || undefined}
              onClick={() => void revoke(grant)}>
              {busy ? 'Removing…' : 'Remove'}
            </Button>
          </div>
        </li>;
      })}
    </ul>
    {error && <p className="ex-error" role="alert">{error}</p>}
  </section>;
}
