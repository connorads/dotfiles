import { Fragment, useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { ChipPopover } from '@bb-plugins/chip';
import { experimental_Icon as Icon, useBbNavigate, useRpc } from '@get-bb/plugin-sdk/app';
import type { ThreadRowData, TriageData, rpcContract } from './contracts.ts';
import { closeWork, getWork, idle, runningElsewhere, setWork, startView, subscribeWork, threadCount, type Hibernated } from './src/actions.ts';
import { gapText, hibernateOffer, humanMb, safeTicks } from './src/format.ts';
import { segmentLines, slotLines, type ArmReading, type Gauge, type Lines } from './src/gauge.ts';
import { detailRows, memoryLead, memoryRows, readings, readsProcesses, sharedTone, stateTone, type Lead, type Machine, type Reading, type Row, type Tone } from './src/present.ts';
import { ProcessRows, Services, type EndProcess } from './services-view.tsx';
import type { AppGroup } from './src/triage.ts';

export type Anchor = { right: number; bottom: number } | null;
export const chipEl = (threadId: string) => document.querySelector<HTMLElement>(`[data-machine-health="${CSS.escape(threadId)}"]`);

const topApps = 5;
const hibernateEffect = 'Stops the runtime; the next message resumes the session.';
/** Breaks after the dot, never before it, so a wrapped line does not start with one. */
const dot = '\u00a0· ';
const message = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

export function Rows({ rows }: { rows: Row[] }) {
  return <dl className="mh-rows">
    {rows.map(row => <div key={row.label} data-tone={row.tone}>
      <dt>{row.label}</dt><dd>{row.value}</dd>
    </div>)}
  </dl>;
}

function Meter({ pct, lines, tone, ...aria }: { pct: number; lines: Lines | null; tone: Tone } & React.AriaAttributes & { role?: 'meter' }) {
  return <span className="bbp-meter" data-tone={sharedTone[tone]} {...aria}>
    <i style={{ width: `${Math.min(pct, 100)}%` }} />
    {lines && <>
      <span className="mh-tick" data-tone="warn" style={{ left: `${lines.busy}%` }} />
      <span className="mh-tick" data-tone="critical" style={{ left: `${lines.critical}%` }} />
    </>}
  </span>;
}

/** The first line: is this machine in trouble? The text carries the reading, so the meter stays out of the accessibility tree. */
function MemoryLead({ lead }: { lead: Lead }) {
  return <div className="mh-lead" data-tone={lead.tone}>
    <p><span>{lead.label}</span>{lead.value && <> <strong>{lead.value}</strong></>}{lead.note && <span className="mh-lead-note">{dot}{lead.note}</span>}</p>
    {lead.meter && <Meter {...lead.meter} tone={lead.tone} aria-hidden />}
  </div>;
}

/** One button for the best lever. Callers key it by thread, so focus never slides on to the next candidate. */
function Offer({ row, busy, hibernating, onHibernate }: { row: ThreadRowData; busy: boolean; hibernating: boolean; onHibernate: (ids: string[]) => void }) {
  const id = useId();
  return <div className="mh-offer">
    <span id={id}>Hibernate “{row.title}”<span className="mh-offer-saving">{dot}<span>frees about {humanMb(row.mb)}</span></span></span>
    {/* aria-disabled, not disabled: a refresh must not drop keyboard focus. */}
    <button type="button" className="mh-button" aria-describedby={id} aria-disabled={busy} title={hibernateEffect}
      onClick={() => { if (!busy) onHibernate([row.threadId]); }}>{hibernating ? 'Hibernating…' : 'Hibernate'}</button>
  </div>;
}

function Readings({ line }: { line: Reading[] }) {
  return <p className="mh-readings">
    {line.map((reading, index) => <Fragment key={reading.label}>{index > 0 && dot}<span>{reading.label} <span className="mh-figure" data-tone={reading.tone}>{reading.value}</span></span></Fragment>)}
  </p>;
}

function ArmRow({ label, arm, lines, title }: { label: string; arm: ArmReading; lines: Lines; title: string }) {
  const tone = stateTone[arm.state];
  return <div className="mh-arm" data-tone={tone} title={title}>
    <span>{label}</span>
    <Meter pct={arm.pct} lines={lines} tone={tone} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={arm.pct}
      aria-label={`${label} ${arm.pct}%, amber at ${lines.busy}%, red at ${lines.critical}%`} />
    <span className="mh-arm-pct" aria-hidden="true">{arm.pct}%</span>
    <span className="mh-arm-gap">{gapText(arm.gap)}</span>
    <span className="mh-arm-size">{arm.usedGib} of {arm.limitGib} GiB</span>
  </div>;
}

function MemoryBars({ gauge }: { gauge: Gauge }) {
  return <section aria-label="Memory" className="mh-memory">
    <ArmRow label="Slots" arm={gauge.slots} lines={slotLines} title="Pages held. Falls only when the owning process frees or exits." />
    <ArmRow label="Segments" arm={gauge.segments} lines={segmentLines} title="Storage held. Also falls by swapout." />
    <Rows rows={memoryRows(gauge)} />
  </section>;
}

function Apps({ apps, busy, onEnd }: { apps: AppGroup[]; busy: boolean; onEnd: EndProcess }) {
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const max = apps[0]?.mb || 1;
  return <section aria-labelledby="mh-apps">
    <h3 id="mh-apps" className="mh-sr-only">Top apps by footprint; shared pages over-count</h3>
    {apps.length === 0 && <p className="mh-note">No footprint data.</p>}
    <ul className="mh-list">
      {(all ? apps : apps.slice(0, topApps)).map(app => <li key={app.app}>
        <button type="button" className="mh-app" aria-expanded={open === app.app} onClick={() => setOpen(open === app.app ? null : app.app)}>
          <span className="mh-name">{app.app}</span>
          <span className="bbp-meter" data-size="sm" aria-hidden="true"><i style={{ width: `${(app.mb / max) * 100}%` }} /></span>
          <span className="mh-mb">≈{humanMb(app.mb)}</span>
          <span className="mh-count">({app.count})</span>
        </button>
        {open === app.app && <ProcessRows processes={app.processes} busy={busy} onEnd={onEnd} />}
      </li>)}
    </ul>
    {apps.length > topApps && <button type="button" className="mh-link mh-more" onClick={() => setAll(!all)}>{all ? `Show top ${topApps}` : `Show top ${apps.length} apps`}</button>}
  </section>;
}

function Threads({ threads, busy, hibernating, retry, onHibernate, onOpen }: {
  threads: ThreadRowData[]; busy: boolean; hibernating: boolean; retry: string[] | null;
  onHibernate: (ids: string[]) => Promise<boolean>; onOpen: (id: string) => void;
}) {
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  // A hibernate that failed, even one started by a dialog since closed, puts its ticks back for a retry.
  useEffect(() => { if (retry) setSelected(new Set(retry)); }, [retry]);
  // A tick on a thread that has since started work is dropped for good, so it cannot return on a later refresh.
  useEffect(() => { setSelected(prev => safeTicks(prev, threads)); }, [threads]);
  const [confirming, setConfirming] = useState(false);
  const action = useRef<HTMLButtonElement>(null);
  const no = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  const id = useId();
  // The question takes focus on its safe answer, so a second Enter cannot hibernate.
  useEffect(() => {
    if (confirming) no.current?.focus();
    else if (refocus.current) { refocus.current = false; action.current?.focus(); }
  }, [confirming]);
  const ticked = safeTicks(selected, threads);
  const ids = [...ticked];
  const flip = (id: string) => setSelected(prev => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  // Ticks stay through a failed call, so a retry is one click.
  const run = async () => { setConfirming(false); if (await onHibernate(ids)) setSelected(new Set()); };
  const cancel = () => { refocus.current = true; setConfirming(false); };
  // Unticking every thread under the question withdraws it rather than asking about zero threads.
  useEffect(() => { if (confirming && ids.length === 0) setConfirming(false); }, [confirming, ids.length]);
  return <section aria-labelledby="mh-threads">
    <h3 id="mh-threads" className="mh-sr-only">bb threads on this machine by provider process tree footprint</h3>
    {threads.length === 0 && <p className="mh-note">No Claude provider processes run here.</p>}
    <ul className="mh-list">
      {threads.map((row, index) => <li key={row.threadId} className="mh-thread" data-safe={row.refusal === null}>
        {/* aria-disabled while busy: a disabled box drops keyboard focus, so `r` on a ticked box loses the user's place. */}
        <label className="mh-check"><input type="checkbox" aria-label={`Select ${row.title}`} aria-describedby={`${id}-why-${index}`} disabled={row.refusal !== null}
          aria-disabled={busy} checked={ticked.has(row.threadId)} onChange={() => { if (!busy) flip(row.threadId); }} /></label>
        <button type="button" className="mh-link mh-name" title={`Open thread: ${row.title}`} onClick={() => onOpen(row.threadId)}>{row.title}</button>
        <span className="mh-mb">{humanMb(row.mb)}</span>
        <span className="mh-why" id={`${id}-why-${index}`} title={row.refusal ?? 'idle'}>{row.refusal ?? 'idle'}</span>
      </li>)}
    </ul>
    <div className="mh-actions">
      {confirming
        ? <span className="mh-confirm" role="group" aria-labelledby={`${id}-ask`}><span id={`${id}-ask`}>Hibernate {threadCount(ids.length)}?</span>
          <button type="button" className="mh-button" aria-disabled={busy} onClick={() => { if (!busy) void run(); }}>Yes</button>
          <button type="button" className="mh-button" ref={no} data-mh-cancel onClick={cancel}>No</button></span>
        : <button type="button" className="mh-button" ref={action} disabled={ids.length === 0} aria-disabled={busy}
          onClick={() => { if (busy) return; if (ids.length > 1) setConfirming(true); else void run(); }}>
          {hibernating ? 'Hibernating…' : `Hibernate selected${ids.length ? ` (${ids.length})` : ''}`}
        </button>}
      <span className="mh-note">{hibernateEffect}</span>
    </div>
  </section>;
}

/** The summary line, then one line per thread that was not hibernated, by title. */
function HibernateResult({ summary, outcomes, titles }: Hibernated) {
  const title = (id: string) => titles.get(id) ?? id;
  const notes = outcomes.flatMap(outcome => 'reason' in outcome ? [`${title(outcome.threadId)}: ${outcome.outcome}, ${outcome.reason}`]
    : outcome.outcome === 'still-running' ? [`${title(outcome.threadId)}: stopped, but its process had not exited after 6 s`] : []);
  return <div role="status" className="mh-result">
    <p>{summary}</p>
    {notes.length > 0 && <ul>{notes.map(note => <li key={note}>{note}</li>)}</ul>}
  </div>;
}

export function MachineDialog({ threadId, anchor, machine, machineError, onRefreshMachine, onClose }: {
  threadId: string; anchor: Anchor; machine: Machine | null; machineError: string | null;
  onRefreshMachine: () => void; onClose: () => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [data, setData] = useState<TriageData | null>(null);
  const [triageError, setTriageError] = useState<string | null>(null);
  const { running, threadIds: acting, hibernated, status, error, retry } = useSyncExternalStore(subscribeWork, () => getWork(threadId));
  const elsewhere = useSyncExternalStore(subscribeWork, () => runningElsewhere(data?.hostId, threadId));
  const hibernating = running === 'hibernate';
  const busy = running !== null || elsewhere;
  const [loading, setLoading] = useState(false);
  const [view, setView] = useState<'services' | 'threads' | 'apps'>(() => startView(threadId));
  const request = useRef(0);
  const box = useRef<HTMLDialogElement>(null);
  const viewBox = useRef<HTMLDivElement>(null);
  const outcome = useRef<HTMLDivElement>(null);
  /** Set when an action starts; holds until its outcome is shown and focus has a home. */
  const rescue = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; closeWork(threadId); };
  }, [threadId]);

  const refreshTriage = useCallback(async () => {
    const current = ++request.current;
    setLoading(true);
    try {
      const next = await rpc.call('triage', { threadId });
      if (current === request.current) { setData(next); setTriageError(null); }
    } catch (cause) { if (current === request.current) setTriageError(message(cause)); }
    finally { if (current === request.current) setLoading(false); }
  }, [rpc, threadId]);
  const hasProcesses = readsProcesses(machine);
  const refresh = useCallback(() => { onRefreshMachine(); if (hasProcesses) void refreshTriage(); }, [onRefreshMachine, refreshTriage, hasProcesses]);

  // Also reads when an offline machine comes back. A read in flight as it goes is dropped, along with its spinner.
  useEffect(() => {
    if (!hasProcesses) return;
    void refreshTriage();
    return () => { request.current++; setLoading(false); };
  }, [refreshTriage, hasProcesses]);
  // An action started by an earlier, closed dialog refreshes this one when it ends.
  const inherited = useRef(running !== null);
  useEffect(() => { if (inherited.current && !running) { inherited.current = false; refresh(); } }, [running, refresh]);
  // So does one started from another thread's dialog on this machine.
  const waited = useRef(false);
  useEffect(() => { if (elsewhere) waited.current = true; else if (waited.current) { waited.current = false; refresh(); } }, [elsewhere, refresh]);

  const shown = hibernated ?? status ?? error;
  // A new outcome scrolls into view, so a short screen shows it below the lists, also once they load.
  const listed = data !== null;
  useEffect(() => { if (shown && listed) outcome.current?.scrollIntoView({ block: 'nearest' }); }, [shown, listed]);
  // An action unmounts or disables the control that started it (Yes, Hibernate, a stopped row).
  // Focus then moves to the views while the call runs, and to its outcome once shown,
  // so `r`, `q` and Tab keep working from where the user was. ChipPopover parks lost focus on the dialog itself.
  useEffect(() => {
    if (!rescue.current) return;
    const active = document.activeElement;
    const lost = !active || active === document.body || active === box.current || active === viewBox.current || active.matches(':disabled');
    // No scroll while the action runs: a click on plain text parks focus on the dialog, and the reader stays put.
    if (lost && outcome.current) outcome.current.focus({ preventScroll: busy || loading });
    else if (lost) viewBox.current?.focus({ preventScroll: true });
    if (!busy && !loading && (!lost || outcome.current)) rescue.current = false;
  });

  const hibernate = async (threadIds: string[]) => {
    if (!data || busy) return false;
    rescue.current = true;
    setWork(threadId, { ...idle, running: 'hibernate', hostId: data.hostId, threadIds, status: `Hibernating ${threadCount(threadIds.length)}…` });
    // Titles from this sample: the refresh after the stops may drop hibernated threads from the list.
    const titles = new Map(data.threads.map(row => [row.threadId, row.title]));
    try { setWork(threadId, { running: null, status: null, hibernated: { ...await rpc.call('hibernate', { hostId: data.hostId, threadIds }), titles } }); return true; }
    catch (cause) { setWork(threadId, { running: null, status: null, error: `Hibernate failed: ${message(cause)}`, retry: threadIds }); return false; }
    finally { if (alive.current) refresh(); }
  };
  const end = async (pid: number, command: string, started: string) => {
    if (!data || busy) return;
    rescue.current = true;
    setWork(threadId, { ...idle, running: 'stop', hostId: data.hostId, status: `Stopping PID ${pid}…` });
    try {
      const outcome = await rpc.call('terminate', { hostId: data.hostId, pid, command, started });
      setWork(threadId, { running: null, status: outcome.ok ? outcome.outcome === 'exited' ? `Process ${pid} exited.` : `Sent SIGTERM to ${pid}; exit was not confirmed.` : outcome.reason });
    } catch (cause) { setWork(threadId, { running: null, status: null, error: `Could not stop PID ${pid}: ${message(cause)}` }); }
    finally { if (alive.current) refresh(); }
  };

  function keyboard(event: React.KeyboardEvent<HTMLDialogElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
    // A checkbox takes no letters, so the shortcuts work right after a tick.
    if (event.target instanceof HTMLElement && event.target.closest('input:not([type="checkbox"]), textarea, select, [contenteditable]:not([contenteditable="false"])')) return;
    if (event.key === 'q' || event.key === 'Q') { event.preventDefault(); onClose(); }
    else if (event.key === 'r' || event.key === 'R') { event.preventDefault(); if (!loading && !busy) refresh(); }
  }
  /** Escape backs out of a visible Stop or Hibernate confirmation before it closes the dialog. */
  function escape() {
    const cancel = Array.from(box.current?.querySelectorAll<HTMLButtonElement>('[data-mh-cancel]') ?? []).find(button => button.checkVisibility());
    if (cancel) cancel.click(); else onClose();
  }

  const now = Date.now();
  const gauge = machine?.gauge ?? data?.gauge ?? null;
  const lead = memoryLead(machine, gauge, now);
  const alarmed = lead?.tone === 'warn' || lead?.tone === 'critical';
  const offer = data && hibernateOffer(data.threads);
  const line = machine ? readings(machine, gauge) : [];
  const offline = machine?.status === 'disconnected';

  return <ChipPopover ref={box} panelClassName="mh-panel" aria-label="Machine health" onKeyDown={keyboard}
    trigger={() => chipEl(threadId)} anchor={anchor} width={600} onClose={onClose} onEscape={escape}>
    <header className="bbp-head">
      <h2 className="bbp-title" title={machine?.name}>{machine?.vitals?.hostname ?? machine?.name ?? 'Machine health'}</h2>
      {/* aria-disabled, not disabled: a disabled button drops keyboard focus, and with it `r` and `q`. */}
      <button type="button" className="bbp-icon-button" aria-label={loading ? 'Refreshing…' : 'Refresh'} aria-keyshortcuts="r" title="Refresh (r)"
        aria-disabled={loading || busy} onClick={() => { if (!loading && !busy) refresh(); }}><Icon name="ArrowReloadHorizontal" className="size-4" /></button>
      <button type="button" className="bbp-icon-button" aria-label="Close" aria-keyshortcuts="q" title="Close (q)" onClick={onClose}><Icon name="X" className="size-4" /></button>
    </header>
    <div className="mh-body">
      {machineError && <p role="alert" className="mh-error">{machineError}</p>}
      {lead && <MemoryLead lead={lead} />}
      {alarmed && data && (offer
        ? <Offer key={offer.threadId} row={offer} busy={busy || loading} hibernating={hibernating && acting.includes(offer.threadId)} onHibernate={ids => { void hibernate(ids); }} />
        : <p className="mh-note">{data.action}</p>)}
      {line.length > 0 && <Readings line={line} />}
      {(gauge || machine) && <details className="mh-diagnostics">
        <summary className="mh-disclosure">Details</summary>
        {gauge && <MemoryBars gauge={gauge} />}
        {machine && <Rows rows={detailRows(machine, now, 'dialog')} />}
      </details>}
      {!hasProcesses && !offline && <p className="mh-note">Services, threads and apps need macOS or Linux.</p>}
      {offline && data && <p className="mh-note">Showing the previous process sample.</p>}
      {hasProcesses && !data && !triageError && <p className="mh-note" role="status">Reading processes…</p>}
      {hasProcesses && triageError && <p role="alert" className="mh-error">{data ? 'Refresh failed. Showing the previous process sample. ' : ''}{triageError}</p>}
      {data && <>
        <nav className="mh-views" aria-label="Process view">
          <button type="button" aria-pressed={view === 'services'} onClick={() => setView('services')}>Services <span>{data.services.length}</span></button>
          <button type="button" aria-pressed={view === 'threads'} title="Footprint of each thread’s provider process tree" onClick={() => setView('threads')}>Threads <span>{data.threads.length}</span></button>
          <button type="button" aria-pressed={view === 'apps'} title="Summed footprints; shared pages over-count" onClick={() => setView('apps')}>Apps</button>
        </nav>
        {elsewhere && <p role="status" className="mh-note">A Stop or Hibernate from another thread is running on this machine.</p>}
        {/* Every view stays mounted, so ticks, expanded rows and confirmations survive a view switch. */}
        <div className="mh-view" ref={viewBox} tabIndex={-1} aria-busy={busy || loading}>
          <div hidden={view !== 'services'}><Services services={data.services} error={data.serviceError} busy={busy || loading} onEnd={end} /></div>
          <div hidden={view !== 'threads'}><Threads threads={data.threads} busy={busy || loading} hibernating={hibernating} retry={retry} onHibernate={hibernate}
            onOpen={id => { onClose(); navigate.toThread(id); }} /></div>
          <div hidden={view !== 'apps'}><Apps apps={data.apps} busy={busy || loading} onEnd={end} /></div>
        </div>
      </>}
      {shown && <div className="mh-outcome" ref={outcome} tabIndex={-1}>
        {hibernated && <HibernateResult {...hibernated} />}
        {status && <p role="status" className="mh-result">{status}</p>}
        {error && <p role="alert" className="mh-error">{error}</p>}
      </div>}
    </div>
  </ChipPopover>;
}
