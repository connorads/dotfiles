import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent, type ReactNode } from 'react';
import { experimental_copyToClipboard, experimental_Icon as Icon, UrlLink } from '@get-bb/plugin-sdk/app';
import { ChipPopover } from '@bb-plugins/chip';
import { AddForm, looksLikeMcpUrl } from './add-form.tsx';
import { AppList } from './app-list.tsx';
import { RefreshProblem, useCheckAll } from './check-all.tsx';
import type { ConnectionView, OwnerResolutionView, ScopedChoiceView, StateView } from './contracts.ts';
import { ExecutorSettings } from './settings.tsx';
import { ShimmerText } from './shimmer.tsx';
import { SignInPanel } from './sign-in.tsx';
import {
  checkAll, checkOne, choose, dismissUnsaved, dotStateFor, healthKind, message, reportUnsaved,
  resolve, setProjectChoice, startSignIn as requestSignIn, timeAgo, useNow, visibleChip, type Anchor, type Choice,
} from './store.ts';

type Aside = { text?: string; warn?: boolean; error?: boolean; shimmer?: boolean };

type Row = {
  id: string;
  keycap: string;
  choice: Choice;
  label: string;
  /** What the default row resolves to. Its connection's state follows it, as in "Coding · sign in". */
  resolvesTo?: string;
  aside?: Aside;
  dotState?: ReturnType<typeof dotStateFor>;
  /** The connection this row puts the thread on, which for the default row is the inherited one. */
  connection?: ConnectionView;
};

const MAX_VISIBLE_APPS = 7;

function connectionAside(connection: ConnectionView, connError: string | undefined): Aside {
  const kind = healthKind(connection, connError);
  if (kind === 'signing-in') return { text: 'signing in', warn: true, shimmer: true };
  if (kind === 'reauth') return { text: 're-auth needed', warn: true, error: true };
  if (kind === 'signed-out') return { text: 'sign in', warn: true };
  if (kind === 'checking') return { text: 'checking…', shimmer: true };
  if (kind === 'unreachable') return { text: 'offline', warn: true, error: true };
  if (kind === 'degraded') {
    const broken = connection.health?.apps.filter(a => !a.ok).length ?? 1;
    return { text: `${broken} app issue${broken === 1 ? '' : 's'}`, warn: true };
  }
  if (kind === 'error') return { text: 'error', warn: true, error: true };
  if (kind === 'ok') {
    const apps = connection.health?.apps.length ?? 0;
    return { text: apps > 0 ? `${apps} app${apps === 1 ? '' : 's'}` : 'live' };
  }
  return {};
}

function defaultRow(view: StateView, projectId: string | null, owner: OwnerResolutionView | null): Row {
  const inherited = resolve(view, { kind: 'default' }, { projectId, owner });
  const project = projectId ? view.projects?.find(p => p.id === projectId) : undefined;
  const row: Row = {
    id: 'default',
    keycap: 'd',
    choice: { kind: 'default' },
    label: owner ? 'Parent thread' : project?.choice ? 'Project default' : 'Default',
  };
  if (inherited.kind !== 'connection') return { ...row, resolvesTo: inherited.kind === 'off' ? 'off' : 'none' };
  const connection = inherited.connection;
  const aside = connectionAside(connection, view.errors[connection.id]);
  return {
    ...row, connection, resolvesTo: inherited.name,
    // The connection's own row counts its apps; here only a problem is worth repeating.
    ...(aside.warn ? { aside } : {}),
    dotState: dotStateFor(healthKind(connection, view.errors[connection.id])),
  };
}

function rowsFor(view: StateView, projectId: string | null, owner: OwnerResolutionView | null): Row[] {
  return [
    defaultRow(view, projectId, owner),
    // Keys 1-9 reach the first nine; later connections are still rows, picked by arrows or pointer.
    ...view.connections.map((connection, index): Row => ({
      id: `c:${connection.id}`,
      keycap: index < 9 ? String(index + 1) : '',
      choice: { kind: 'connection', id: connection.id },
      label: connection.name,
      connection,
      aside: connectionAside(connection, view.errors[connection.id]),
      dotState: dotStateFor(healthKind(connection, view.errors[connection.id])),
    })),
    { id: 'off', keycap: 'o', choice: { kind: 'off' }, label: 'Off' },
  ];
}

const sameChoice = (a: Choice, b: Choice | undefined) =>
  a.kind === (b?.kind ?? 'default') && (a.kind !== 'connection' || (b?.kind === 'connection' && b.id === a.id));

const sameScoped = (a: ScopedChoiceView | null | undefined, b: ScopedChoiceView | null | undefined) =>
  Boolean(a && b && a.kind === b.kind && (a.kind !== 'connection' || (b.kind === 'connection' && a.id === b.id)));

/**
 * unsaved: why this thread's last pick failed, which may outlive the popover that made it.
 * saving: this thread's pick whose save is in flight, which may have been made by a popover that has closed since.
 */
export function ExecutorPopover({ view, loadError, threadId, projectId, choice, owner, saving, unsaved, anchor, instant, onClose }: {
  view: StateView | null;
  loadError: string | null;
  threadId: string | null;
  projectId: string | null;
  choice: Choice | undefined;
  owner: OwnerResolutionView | null;
  saving: Choice | undefined;
  unsaved: string | null;
  anchor: Anchor;
  instant: boolean;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  // The last row to hold focus. `p`, `r` and the tray act on it, or on the current row when there is none.
  const [focusedRow, setFocusedRow] = useState<string | null>(null);
  const check = useCheckAll(view, loadError);
  // A save outlives a popover closed mid-save; it must not close the next one.
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  // Lazily check stale signed-in connections once when the popover opens.
  const checkedOnOpen = useRef(false);
  useEffect(() => {
    if (!view || checkedOnOpen.current) return;
    checkedOnOpen.current = true;
    if (view.connections.some(c => c.status === 'signed-in')) void checkAll(false);
  }, [view]);

  // The row whose save is in flight, or 'add' while an add runs; further picks wait for it so one press sends one request.
  const [pending, setPending] = useState<string | null>(null);
  // The connection being switched to after an add, named while it is not yet a row.
  const [addedName, setAddedName] = useState<string | null>(null);
  const rows = view ? rowsFor(view, projectId, owner) : [];
  const busy = pending ?? (saving ? rows.find(row => sameChoice(row.choice, saving))?.id ?? 'saving' : null);
  const current = rows.find(row => sameChoice(row.choice, choice))?.id ?? 'default';
  const signIns = view?.signIns ?? [];
  // null: closed. A string: open, prefilled with that URL.
  const [adding, setAdding] = useState<string | null>(null);
  const showAdd = adding !== null || view?.connections.length === 0;
  const hasRows = (view?.connections.length ?? 0) > 0;
  const anySignedIn = view?.connections.some(c => c.status === 'signed-in') ?? false;
  const checkedAt = Math.max(0, ...(view?.connections.map(c => c.health?.checkedAt ?? 0) ?? []));
  const now = useNow(15_000, checkedAt > 0);

  function openAdd(url = '') {
    setError(null);
    setAdding(url);
  }

  // The add form closes on success, so a later failure is reported by the popover, which says the add itself worked.
  // The save and sign-in that follow an add hold the rows like any other pick.
  async function added(id: string, name: string) {
    setAdding(null);
    setPending(`c:${id}`);
    setAddedName(name);
    try {
      try {
        await choose(threadId, { kind: 'connection', id });
      } catch (cause) {
        if (!alive.current) return;
        // One message here instead of the store's generic one, which cannot name a connection the view does not have yet.
        if (threadId) dismissUnsaved(threadId);
        setError(`${name} was added, but this thread could not switch to it. ${message(cause)} Pick it to try again.`);
        return;
      }
      try {
        await requestSignIn(id, 'browser');
      } catch (cause) {
        setError(`The connection was added, but its sign-in did not start. ${message(cause)}`);
      }
    } finally {
      setPending(null);
      setAddedName(null);
    }
  }

  // Row ids are fixed words or connection slugs ([a-z0-9-]), so the selector needs no escaping.
  const focusRow = useCallback((id: string) => {
    dialog.current?.querySelector<HTMLElement>(`[data-row="${id}"]`)?.focus({ preventScroll: true });
  }, []);
  function showPanel(settings: boolean) {
    // The rows' first focus must not take over from the Settings button on the way back.
    focused.current = true;
    setFocusedRow(null);
    setShowSettings(settings);
  }
  // Each panel's header button replaces the other's, so focus moves between them. Layout effect: it runs before
  // ChipPopover sees the focused button go and puts focus on the dialog.
  const shown = useRef(showSettings);
  useLayoutEffect(() => {
    if (shown.current === showSettings) return;
    shown.current = showSettings;
    (showSettings ? backButton : settingsButton).current?.focus({ preventScroll: true });
  }, [showSettings]);
  // Focus the thread's current row once, when the state first arrives.
  const focused = useRef(false);
  useEffect(() => {
    if (!view || showSettings || focused.current) return;
    focused.current = true;
    focusRow(current);
  }, [view, showSettings, current, focusRow]);
  // Chromium closes a modal dialog itself on a repeated Escape, even when its cancel is prevented, as during an add.
  // Close the popover with it, so the store does not hold a closed dialog open. A removed dialog's late close is not one.
  useEffect(() => {
    const node = dialog.current;
    const closed = () => { if (node?.isConnected) onClose(); };
    node?.addEventListener('close', closed);
    return () => node?.removeEventListener('close', closed);
  }, [onClose]);
  // A control that unmounts while focused, such as the add form after a submit, leaves focus on the page body,
  // where the popover's keys do not reach. Put it back on a row.
  useEffect(() => {
    const node = dialog.current;
    if (!node?.open || (document.activeElement && document.activeElement !== document.body)) return;
    (node.querySelector<HTMLElement>(`[data-row="${current}"]`) ?? node.querySelector<HTMLElement>('[data-row]'))?.focus({ preventScroll: true });
  });

  async function pick(row: Row) {
    if (busy) return;
    // A key press picks a row without focusing it, and not every browser focuses a clicked button.
    focusRow(row.id);
    setError(null);
    setPending(row.id);
    try {
      // A failed save reports itself through `unsaved`.
      try { await choose(threadId, row.choice); } catch { return; }
      if (row.connection?.status === 'signed-out') {
        try {
          await requestSignIn(row.connection.id, 'browser');
        } catch (cause) {
          setError(`Could not start sign-in to ${row.connection.name}. ${message(cause)}`);
        }
        return;
      }
      if (alive.current) onClose();
    } finally {
      setPending(null);
    }
  }

  async function startSignIn(connection: ConnectionView, method: 'browser' | 'device') {
    if (actionBusy || busy) return;
    setError(null);
    setActionBusy(`signin:${connection.id}`);
    try {
      await requestSignIn(connection.id, method);
    } catch (cause) {
      setError(`Could not start sign-in to ${connection.name}. ${message(cause)}`);
    } finally {
      setActionBusy(null);
    }
  }

  async function runCheckOne(connection: ConnectionView) {
    if (actionBusy || busy) return;
    setError(null);
    setActionBusy(`check:${connection.id}`);
    try {
      await checkOne(connection.id, true);
    } catch (cause) {
      setError(`Could not check ${connection.name}. ${message(cause)}`);
    } finally {
      setActionBusy(null);
    }
  }

  /** `r` and the tray's button. Nothing when the tray offers neither: a new sign-in would cancel one that waits. */
  function repair(connection: ConnectionView) {
    const kind = healthKind(connection, view?.errors[connection.id]);
    if (retries(kind)) void runCheckOne(connection);
    else if (signsIn(kind)) void startSignIn(connection, 'browser');
  }

  const activeRowId = rows.some(row => row.id === focusedRow) ? focusedRow! : current;
  const target = rows.find(row => row.id === activeRowId);
  const targetConnection = target?.connection ?? null;
  const targetsOff = target?.id === 'off' || target?.resolvesTo === 'off' && !targetConnection;

  // `p` makes the target row's connection, or Off, this project's default, or clears it.
  const project = projectId ? view?.projects?.find(p => p.id === projectId) : undefined;
  const projectTarget: { choice: ScopedChoiceView; label: string } | null = !projectId || !hasRows ? null
    : targetsOff ? { choice: { kind: 'off' }, label: 'Off' }
    : targetConnection ? { choice: { kind: 'connection', id: targetConnection.id }, label: targetConnection.name }
    : null;
  const isAlreadyProjectDefault = Boolean(projectTarget && sameScoped(project?.choice, projectTarget.choice));

  async function toggleProjectDefault() {
    if (!projectId || !projectTarget || actionBusy || busy) return;
    setError(null);
    setActionBusy('project');
    try {
      const next: Choice = isAlreadyProjectDefault ? { kind: 'default' } : projectTarget.choice;
      await setProjectChoice(projectId, next);
    } catch (cause) {
      setError(`Could not update this project's default. ${message(cause)}`);
    } finally {
      setActionBusy(null);
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLDialogElement>) {
    if (showSettings || event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target as HTMLElement;
    if (target.closest('.ex-signin, .ex-add')) return;
    const index = rows.findIndex(row => row.id === target.dataset['row']);
    const move = (step: number) => {
      const next = index < 0
        ? rows[step > 0 ? 0 : rows.length - 1]
        : rows[(index + step + rows.length) % rows.length];
      if (next) focusRow(next.id);
    };
    if (event.key === 'ArrowDown' || event.key === 'j') { event.preventDefault(); move(1); return; }
    if (event.key === 'ArrowUp' || event.key === 'k') { event.preventDefault(); move(-1); return; }
    if (event.key === 'c' && anySignedIn) { event.preventDefault(); if (!check.checking) void check.run(); return; }
    // The add form hides the project action and the tray, and a pick would close it with a URL half typed.
    if (showAdd) return;
    if (event.key === 'a') { event.preventDefault(); if (!busy) openAdd(); return; }
    if (event.key === 'p' && projectTarget && !busy) { event.preventDefault(); void toggleProjectDefault(); return; }
    if (event.key === 'r' && targetConnection && !busy) { event.preventDefault(); repair(targetConnection); return; }
    const byKey = rows.find(row => row.keycap === event.key);
    if (byKey) { event.preventDefault(); void pick(byKey); }
  }

  // Paste an MCP URL anywhere in the popover to start adding it.
  // Not while a pick or an add runs: a new add form would replace the running one and its outcome.
  function onPaste(event: ClipboardEvent<HTMLDialogElement>) {
    if (showSettings || busy || (event.target as HTMLElement).closest('input')) return;
    const text = event.clipboardData.getData('text/plain');
    if (!looksLikeMcpUrl(text)) return;
    event.preventDefault();
    openAdd(text.trim());
  }

  const title = showSettings ? 'Executor settings' : 'Executor connection';
  const projectLabel = project?.name ? `${project.name}'s` : "this project's";
  const projectAction = projectTarget && (isAlreadyProjectDefault
    ? `Clear ${projectLabel} default` : `Make ${projectTarget.label} ${projectLabel} default`);

  return <ChipPopover ref={dialog} aria-label={title} trigger={visibleChip} anchor={anchor} width={400}
    instant={instant} panelClassName="ex-panel" className="ex-dialog" onKeyDown={onKeyDown} onPaste={onPaste}
    // While the add runs, neither Escape nor a click outside closes the popover, so a stray press keeps the add's
    // outcome in view. The form's Close leaves on purpose; an add that ends after the popover closed switches nothing.
    onClose={pending === 'add' ? () => {} : onClose}
    // Escape leaves the add form first; with no connections the form is the whole popover.
    onEscape={pending === 'add' ? () => {}
      : showSettings ? () => showPanel(false)
      : adding !== null && hasRows ? () => setAdding(null) : undefined}>
    <header className="bbp-head">
      {showSettings && <button ref={backButton} type="button" className="bbp-icon-button ex-back" aria-label="Back to connections"
        title="Back to connections (Esc)" onClick={() => showPanel(false)}><Icon name="ArrowLeft" className="size-4" /></button>}
      <h2 className="bbp-title">{title}</h2>
      {!showSettings && anySignedIn && <button type="button" className="bbp-icon-button" aria-label="Check all"
        title={`Check all (c)${checkedAt > 0 ? ` · checked ${timeAgo(checkedAt, now)}` : ''}`}
        aria-disabled={check.checking || undefined} aria-busy={check.checking || undefined}
        onFocus={() => setFocusedRow(null)}
        onClick={() => { if (!check.checking) void check.run(); }}><Icon name="ArrowReloadHorizontal" className="size-4" /></button>}
      {!showSettings && <button ref={settingsButton} type="button" className="bbp-icon-button" aria-label="Executor settings"
        title="Executor settings" aria-disabled={busy !== null || undefined}
        onFocus={() => setFocusedRow(null)}
        onClick={() => { if (!busy) showPanel(true); }}><Icon name="Settings" className="size-4" /></button>}
    </header>
    {showSettings ? <div className="ex-settings"><ExecutorSettings /></div> : <>
      {check.problem && <RefreshProblem reason={check.problem} stale={view !== null} retry={check.retry} />}
      {!view ? !loadError && <p className="ex-empty">Loading…</p>
        : !hasRows ? <p className="ex-empty">No connections yet. Add one from Executor's Connect page.</p>
        : <section className="ex-rows" aria-label="Connections">
          {rows.map(row => <button key={row.id} type="button" className="ex-row" data-row={row.id}
            tabIndex={row.id === activeRowId ? 0 : -1}
            title={row.connection ? row.connection.host || row.connection.url : undefined}
            aria-pressed={row.id === current} aria-busy={row.id === busy || undefined}
            aria-disabled={busy !== null && row.id !== busy ? true : undefined}
            onFocus={() => setFocusedRow(row.id)}
            onClick={() => void pick(row)}>
            <RowLabel keycap={row.keycap} dotState={row.dotState}>{row.label}</RowLabel>
            <span className="ex-row-aside" data-warn={row.aside?.warn && row.id !== busy ? '' : undefined}
              data-error={row.aside?.error && row.id !== busy ? '' : undefined}>
              {row.id === busy ? 'saving…' : <RowAside row={row} />}
              {row.id === current && <span className="ex-check" aria-hidden> ✓</span>}
            </span>
          </button>)}
          {!showAdd && <button type="button" className="ex-row" data-row="add" aria-disabled={busy !== null || undefined}
            onClick={() => { if (!busy) openAdd(); }}>
            <RowLabel keycap="a">Add connection…</RowLabel>
          </button>}
        </section>}
      {addedName && pending && !rows.some(row => row.id === pending) &&
        <p className="ex-empty" role="status">Switching to {addedName} and starting its sign-in…</p>}
      {view && showAdd && <AddForm key={adding ?? ''} initialUrl={adding ?? ''} count={view.connections.length}
        onBusy={next => setPending(next ? 'add' : null)} onAdded={added} onClose={onClose} onLost={text => reportUnsaved(threadId, text)} />}
      {unsaved && <p className="ex-error" role="alert">{unsaved}</p>}
      {error && <p className="ex-error" role="alert">{error}</p>}
      {projectTarget && !showAdd && <div className="ex-project">
        <button type="button" className="ex-row" aria-disabled={actionBusy !== null || busy !== null || undefined}
          aria-busy={actionBusy === 'project' || undefined} title={projectAction ?? undefined}
          onClick={() => void toggleProjectDefault()}>
          <RowLabel keycap="p">{actionBusy === 'project' ? `Saving ${projectLabel} default…` : projectAction}</RowLabel>
        </button>
      </div>}
      {signIns.map(signIn => <SignInPanel key={signIn.id} signIn={signIn}
        name={view?.connections.find(c => c.id === signIn.id)?.name ?? signIn.id} />)}
      {view && targetConnection && !showAdd && <ConnectionTray
        connection={targetConnection}
        error={view.errors[targetConnection.id]}
        busy={actionBusy !== null || busy !== null}
        onRepair={() => repair(targetConnection)}
        onCode={() => void startSignIn(targetConnection, 'device')}
      />}
    </>}
  </ChipPopover>;
}

/** Keycap, state dot and label. Each slot stays when it is empty, so every label starts at the same place. */
function RowLabel({ keycap, dotState, children }: { keycap: string; dotState?: Row['dotState']; children: ReactNode }) {
  return <>
    <span className="ex-row-key">{keycap && <kbd className="bbp-kbd">{keycap}</kbd>}</span>
    <span className="ex-dot" data-state={dotState ?? 'none'} aria-hidden="true" />
    <span className="ex-row-label">{children}</span>
  </>;
}

function RowAside({ row }: { row: Row }) {
  if (row.id === 'off') return <span className="sr-only">no Executor tools</span>;
  const { text, shimmer } = row.aside ?? {};
  return <>
    {row.resolvesTo && <span className="ex-row-resolved">{row.resolvesTo}</span>}
    {row.resolvesTo && text && ' · '}
    {text && (shimmer ? <ShimmerText text={text} active /> : text)}
  </>;
}

type Kind = ReturnType<typeof healthKind>;
/** The sign-in is still good after these, so the way out is another check. */
const retries = (kind: Kind) => kind === 'unreachable' || kind === 'error';
const signsIn = (kind: Kind) => kind === 'reauth' || kind === 'signed-out';

type Problem = { title: string; reason: string | null; app?: string; accountsUrl?: string };

/** What a broken connection's tray says. Empty: it works, or its sign-in panel is already open. */
function problemsOf(connection: ConnectionView, kind: Kind, error: string | undefined): Problem[] {
  const reason = connection.health?.message ?? error ?? null;
  if (kind === 'reauth') return [{ title: 'Sign-in needs renewal', reason }];
  if (kind === 'signed-out') return [{ title: `${connection.name} is signed out`, reason }];
  if (kind === 'unreachable') {
    return [{ title: `Could not reach ${connection.host || connection.url}`, reason: reason ? `${reason} · Saved sign-in kept.` : 'Saved sign-in kept.' }];
  }
  if (kind === 'error') return [{ title: 'Last request failed', reason }];
  if (kind === 'degraded') {
    const broken = brokenApps(connection);
    if (broken.length === 0) return [{ title: 'App unavailable', reason }];
    return broken.map(app => ({ title: `${app.app} ${app.needsReconnect ? 'needs reconnecting' : 'unavailable'}`, reason: app.reason, app: app.app, accountsUrl: app.accountsUrl }));
  }
  return [];
}

const brokenApps = (connection: ConnectionView) => connection.health?.apps.filter(app => !app.ok) ?? [];

/** Every broken app's whole error, or null when the tray already shows all of it. */
function errorDetails(connection: ConnectionView): string | null {
  const broken = brokenApps(connection);
  if (!broken.some(app => app.details)) return null;
  return broken.map(app => `${app.app}: ${app.details ?? app.reason ?? 'unavailable'}`).join('\n');
}

function CopyDetails({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return <button type="button" className="ex-button ex-button-quiet"
    onClick={() => void experimental_copyToClipboard({ text }).then(setCopied)}>{copied ? 'Copied' : 'Copy details'}</button>;
}

/** The target row's apps, or its problem with the one action that fixes it. */
function ConnectionTray({ connection, error, busy, onRepair, onCode }: {
  connection: ConnectionView;
  error: string | undefined;
  busy: boolean;
  onRepair: () => void;
  onCode: () => void;
}) {
  const kind = healthKind(connection, error);
  if (kind === 'signing-in') return null;
  const problems = problemsOf(connection, kind, error);
  const broken = problems.length > 0;
  // One app to fix gets the tray's button. With several, each has its own link.
  const accountsUrl = problems.length === 1 ? problems[0]?.accountsUrl : undefined;
  const details = kind === 'degraded' ? errorDetails(connection) : null;
  const apps = connection.health?.apps ?? [];
  const checkedAt = connection.health?.checkedAt ?? null;
  const works = !broken || kind === 'degraded';

  return <section className="ex-tray" aria-label={`${connection.name} details`}>
    <div className="ex-tray-copy">
      {broken ? problems.map(problem => <div key={problem.title} className="ex-tray-problem">
        <p><strong>{problem.title}</strong></p>
        {problem.reason && <p className="ex-muted">{problem.reason}</p>}
        {!accountsUrl && problem.accountsUrl && <UrlLink className="ex-link" href={problem.accountsUrl}
          aria-label={`Open accounts for ${problem.app}`}>Open accounts</UrlLink>}
      </div>)
        : apps.length > 0 ? <p><AppList apps={apps} max={MAX_VISIBLE_APPS} /></p>
        : checkedAt === null && kind !== 'checking' && <p className="ex-muted">Not checked yet</p>}
      {works && connection.approvalMode === 'browser' && <p className="ex-muted">Approves in browser</p>}
    </div>
    <div className="ex-tray-actions">
      {signsIn(kind) && <>
        <button type="button" className="ex-button ex-button-primary" title="Sign in (r)" aria-disabled={busy || undefined} onClick={onRepair}>Sign in</button>
        <button type="button" className="ex-button" title="Sign in with a code instead" aria-disabled={busy || undefined} onClick={onCode}>Code</button>
      </>}
      {retries(kind) && <button type="button" className="ex-button" title="Retry (r)" aria-disabled={busy || undefined} onClick={onRepair}>Retry</button>}
      {details && <CopyDetails key={details} text={details} />}
      {kind === 'degraded' && <UrlLink className="ex-button" href={accountsUrl ?? connection.webUrl}>
        {accountsUrl ? 'Open accounts' : 'Open Executor'}</UrlLink>}
      {!broken && <UrlLink className="ex-link" href={connection.webUrl}>Executor <span aria-hidden="true">↗</span></UrlLink>}
    </div>
  </section>;
}
