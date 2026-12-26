import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ChipPopover } from '@bb-plugins/chip';
import type { Details, CaffeineView, ActionResult } from './src/domain.ts';
import { GRACE_MS } from './src/agents.ts';
import { clockAt, durationLabel, EXTEND_OPTIONS, remainingFraction, START_OPTIONS, untilLabel } from './src/format.ts';
import { press, type Armed } from './src/confirm.ts';
import { keyAction, rowId, type Action } from './src/keys.ts';
import {
  headerTag, initialRow, needsRowFocus, offCheckingNote, onSupportingLine,
  pointerGuarded, recoveryPromise, recoveryTarget, screenOf, shouldGuardLayout,
  shownErrorMessage, showRecovery, splitCodeSpans, tickDelayMs, timedLead,
  type LayoutSnapshot,
} from './src/present.ts';
import { act, dismissError, message, refresh, rpc, useClock, visibleChip, type ActionError, type ActionLabel, type Anchor } from './store.ts';

const UNSUPPORTED: Record<Extract<CaffeineView, { kind: 'unsupported' }>['reason'], string> = {
  'not-macos': 'Keep awake works only on macOS.',
  'no-caffeinate': 'This Mac has no caffeinate binary, so there is nothing to toggle.',
  'no-lib': 'Keep awake drives the caffeine shell lib, and ~/src/caffeine/caffeine-lib.sh is missing.',
  'no-host': 'BB has no primary host.',
};

type Tone = 'off' | 'on' | 'lid';

function renderCodeText(text: string): ReactNode {
  return splitCodeSpans(text).map((part, index) =>
    part.code ? <code key={index}>{part.text}</code> : part.text);
}

/**
 * disabled is aria-only: a disabled button drops focus to <body>, outside the popover's keys. dispatch ignores the click.
 * A double-click is one press, so it cannot pass a second-press confirm on its own.
 */
function Row({ id, keycap, label, aside, sub, armed, disabled, onClick }: {
  id: string; keycap: string; label: ReactNode; aside?: ReactNode; sub?: string;
  armed?: boolean; disabled?: boolean; onClick: (detail: number) => void;
}) {
  return <button type="button" className="cf-row" data-row={id} data-armed={armed || undefined}
    aria-disabled={disabled || undefined} onClick={event => { if (event.detail < 2) onClick(event.detail); }}>
    <kbd className="bbp-kbd">{keycap}</kbd>
    <span className="cf-row-label">{label}</span>
    {aside !== undefined && <span className="cf-row-aside">{aside}</span>}
    {sub && <span className="cf-row-sub">{sub}</span>}
  </button>;
}

function Meter({ fraction, label, valueText }: { fraction: number; label: string; valueText: string }) {
  const pct = Math.round(fraction * 100);
  return <span className="bbp-meter cf-meter" data-size="sm" role="meter" aria-valuemin={0} aria-valuemax={100}
    aria-valuenow={pct} aria-valuetext={valueText} aria-label={label}>
    <i style={{ width: `${pct}%` }} />
  </span>;
}

function Header({ id, tone, glyph, title, tag, onBack, children }: {
  id: string; tone: Tone; glyph: string; title: string; tag?: string; onBack?: () => void; children?: ReactNode;
}) {
  return <header id={id} className="cf-header" data-tone={tone}>
    <div className="cf-title">
      {onBack && <button type="button" className="bbp-icon-button cf-back" aria-label="Back" title="Back (Esc)" onClick={onBack}>
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M10 3.5 5.5 8 10 12.5" />
        </svg>
      </button>}
      <span className="cf-glyph cf-title-glyph" data-tone={tone} aria-hidden="true">{glyph}</span>
      <h2 className="bbp-title">{title}</h2>
      {tag && <span className="cf-tag">{tag}</span>}
    </div>
    {children}
  </header>;
}

function Recovery({ id, disabled, clearFailed, onClear }: {
  id: string; disabled?: boolean; clearFailed: boolean; onClear: (detail: number) => void;
}) {
  const note = recoveryPromise(clearFailed);
  return <section id={id} className="cf-recovery" aria-label="Sleep is still disabled">
    <p className="cf-recovery-title">
      <span className="cf-warn-glyph" aria-hidden="true">⚠</span> This Mac cannot sleep, lid included.
    </p>
    <div className="cf-recovery-row">
      {note && <span className="cf-muted cf-recovery-note">{note}</span>}
      <button type="button" className="cf-clear" data-row="clear" aria-disabled={disabled || undefined}
        onClick={event => { if (event.detail < 2) onClear(event.detail); }}>
        <kbd className="bbp-kbd">c</kbd>
        <span>Clear now</span>
      </button>
    </div>
  </section>;
}

const LABELS = {
  start: { doing: 'Starting keep-awake', failed: 'Start' },
  startLid: { doing: 'Starting lid mode', failed: 'Lid start' },
  extend: { doing: 'Extending', failed: 'Extend' },
  agents: { doing: 'Starting agents mode', failed: 'Agents mode' },
  off: { doing: 'Turning off', failed: 'Turn off' },
  clear: { doing: 'Clearing the sleep flag', failed: 'Clear' },
} satisfies Record<string, ActionLabel>;

const noChip = () => null;

export function CaffeinePopover({ view, readError, pending, actionError, anchor, instant, fromChip, onClose }: {
  view: CaffeineView | null; readError: string | null; pending: ActionLabel | null; actionError: ActionError | null;
  anchor: Anchor; instant: boolean; fromChip: boolean; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const shiftedAt = useRef(-Infinity);
  const userNavigated = useRef(false);
  const lastLayout = useRef<LayoutSnapshot>({ screenKey: '', aboveKey: '', top: null });
  const headerId = useId();
  const recoveryId = useId();
  const statusId = useId();
  const [picker, setPicker] = useState(false);
  const [details, setDetails] = useState<Details | null>(null);
  const [detailsError, setDetailsError] = useState<string | null>(null);
  const waiting = pending !== null;
  /** The row that needs a second press: a lid session on battery or with power unknown. */
  const [armed, setArmed] = useState<Armed | null>(null);
  const now = useClock(t => tickDelayMs(view, t), view);

  /** A success that keeps the popover open has no chip change to confirm it, so the status line says it. */
  const [notice, setNotice] = useState<string | null>(null);
  const stuck = details?.sleepDisabled === true;
  const screen = screenOf(view, picker, stuck, readError);
  const onBattery = details?.onBattery === true;
  /** Only a known mains reading skips the lid confirm: details may still be loading, or may have failed. */
  const onMains = details?.onBattery === false;

  /** Only the latest reading counts: an older one may answer last. */
  const reading = useRef(0);
  const loadDetails = useCallback(() => {
    const id = ++reading.current;
    rpc().call('details', {}).then(
      detail => { if (id === reading.current) { setDetails(detail); setDetailsError(null); } },
      cause => { if (id === reading.current) setDetailsError(message(cause)); });
  }, []);

  useEffect(() => { loadDetails(); }, [loadDetails]);
  // A session that starts or ends while the popover is open changes the sleep flag and the power facts,
  // so an earlier reading would claim a stuck flag that has gone, or miss one. Read them again.
  const kind = view?.kind ?? null;
  const lastKind = useRef(kind);
  useEffect(() => {
    const was = lastKind.current;
    lastKind.current = kind;
    if (was === null || was === kind) return;
    setDetails(null);
    setDetailsError(null);
    loadDetails();
  }, [kind, loadDetails]);
  // Leaving OFF (a start from outside BB, say) closes the lid picker with it.
  useEffect(() => { if (view?.kind !== 'off') setPicker(false); }, [view?.kind]);
  // Details confirming mains power clear any pending battery confirmation.
  useEffect(() => { if (onMains) setArmed(null); }, [onMains]);
  // Disarm on pointer press anywhere outside the armed row so the row stays armed for slow screen readers
  // without expiring on a timer, yet clears immediately if the user clicks elsewhere.
  useEffect(() => {
    if (!armed) return;
    const node = dialog.current;
    if (!node) return;
    const disarmOutside = (event: PointerEvent) => {
      const row = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-row]')?.dataset.row;
      if (row !== armed.row) setArmed(null);
    };
    node.addEventListener('pointerdown', disarmOutside);
    return () => node.removeEventListener('pointerdown', disarmOutside);
  }, [armed]);

  const focusRow = useCallback((id: string | null) => {
    const row = id ? dialog.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(id)}"]`) : null;
    (row ?? dialog.current?.querySelector<HTMLElement>('[data-row]'))?.focus({ preventScroll: true });
  }, []);
  const screenKey = !view && !readError
    ? 'loading'
    : screen.kind === 'on'
    ? `on:${screen.timed}`
    : screen.kind;
  // An armed row and a notice belong to their screen: a lid session that ends or becomes a normal one needs no confirm.
  useEffect(() => { setArmed(null); setNotice(null); }, [screenKey]);
  /** Where focus goes when a screen opens in place of initialRow: the row the user came back from. */
  const returnTo = useRef<string | null>(null);
  /** Last row that held focus, and last main (non-clear) row on this screen for unmount recovery. */
  const lastRow = useRef<string | null>(null);
  const lastMainRow = useRef<string | null>(null);
  const initial = initialRow(screen);
  useEffect(() => {
    const target = returnTo.current ?? initial;
    returnTo.current = null;
    lastRow.current = target;
    lastMainRow.current = target && target !== 'clear' ? target : initial;
    focusRow(target);
  }, [screenKey, focusRow, initial]);

  const hasRecovery = showRecovery(view, screen, stuck);
  const prevHadRecovery = useRef(hasRecovery);
  // Recover focus only when a focused row unmounts (for example Clear after a stuck flag clears).
  // Clicking blank panel space or tabbing out leaves focus untouched.
  useEffect(() => {
    const had = prevHadRecovery.current;
    prevHadRecovery.current = hasRecovery;
    if (!had || hasRecovery) return;
    const element = dialog.current;
    if (!needsRowFocus(element, document.activeElement, lastRow.current)) return;
    const next = recoveryTarget(element, lastMainRow.current, initial);
    lastRow.current = next;
    focusRow(next);
  }, [hasRecovery, focusRow, initial]);

  /** done: keep the popover open on success and say this instead; otherwise success closes it. */
  async function perform(label: ActionLabel, call: () => Promise<ActionResult>, done?: string) {
    setArmed(null);
    setNotice(null);
    if (await act(label, call, done === undefined) && done !== undefined) {
      setNotice(done);
      loadDetails();
    }
  }

  /** Lid sessions take a second press unless on mains; declining costs a running session nothing. */
  function confirmed(id: string): boolean {
    // performance.now: a gap between two presses, so wall-clock changes must not count.
    const result = press(armed, id, performance.now(), onMains);
    if (result.go) return true;
    // Focus before arming so synchronous onFocus sees the prior armed state instead of clearing the new one.
    focusRow(id);
    setArmed(result.armed);
    return false;
  }

  function dispatch(action: Action) {
    // One action at a time: while one runs, only moving, going back and closing work.
    if (waiting && action.kind !== 'close' && action.kind !== 'focus' && action.kind !== 'back') return;
    switch (action.kind) {
      case 'close': onClose(); return;
      case 'back': userNavigated.current = true; returnTo.current = 'lidPicker'; setPicker(false); return;
      case 'focus': focusRow(action.row); return;
      case 'lidPicker': userNavigated.current = true; dismissError(); setPicker(true); return;
      case 'retry': void refresh(); loadDetails(); return;
      case 'start': void perform(LABELS.start, () => rpc().call('start', { secs: action.secs })); return;
      case 'startLid':
        if (confirmed(rowId(action))) void perform(LABELS.startLid, () => rpc().call('startLid', { secs: action.secs }));
        return;
      case 'extend':
        if (view?.kind === 'lid' && !confirmed(rowId(action))) return;
        void perform(LABELS.extend, () => rpc().call('extend', { add: action.add }));
        return;
      case 'agents': void perform(LABELS.agents, () => rpc().call('startAgents', {})); return;
      case 'off': void perform(LABELS.off, () => rpc().call('stop', {})); return;
      case 'clear': void perform(LABELS.clear, () => rpc().call('clearSleepDisabled', {}), 'Sleep flag cleared.'); return;
    }
  }

  function keyboard(event: React.KeyboardEvent<HTMLDialogElement>) {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    // Disarm here, before the dialog's cancel: Chromium makes a second Escape cancel with no key between them
    // uncancelable, so a disarm spent on cancel would make the next Escape close the dialog instead of going back.
    if (event.key === 'Escape') {
      if (armed) { event.preventDefault(); setArmed(null); }
      return;
    }
    if (event.key === 'Tab') {
      if (armed) setArmed(null);
      return;
    }
    const rows = Array.from(dialog.current?.querySelectorAll<HTMLElement>('[data-row]:not(:disabled)') ?? []);
    const current = rows.indexOf(document.activeElement as HTMLElement);
    const move = (step: number) => {
      event.preventDefault();
      const next = rows[current < 0 ? (step > 0 ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, current + step))];
      next?.focus();
    };
    if (event.key === 'ArrowDown' || event.key === 'j') return move(1);
    if (event.key === 'ArrowUp' || event.key === 'k') return move(-1);
    // A held key is one press: auto-repeat must not pass a second-press confirm or fire Enter's click again.
    if (event.repeat) return event.preventDefault();
    if (event.key === 'Enter') return; // the focused row's own click
    const action = keyAction(screen, event.key);
    if (action) event.preventDefault();
    if (action) dispatch(action);
  }

  const tone: Tone = view?.kind === 'lid' || screen.kind === 'lid-picker' ? 'lid' : view?.kind === 'on' || view?.kind === 'agents' ? 'on' : 'off';
  const tag = headerTag(view, screen, readError);
  const clearFailed = actionError?.label.failed === LABELS.clear.failed;
  const showBanner = (screen.kind === 'lid-picker' || view?.kind === 'lid') && onBattery;
  const isArmed = (id: string) => armed?.row === id;
  /** Until the flag is read, no line may claim the Mac sleeps: the flag may be stuck. */
  const flagUnknown = details === null;

  /** What the armed row's next press does, for the live region: a changed button name is often not announced. */
  let armedNote: string | null = null;
  if (armed) {
    const power = onBattery ? 'on battery. Drains battery and runs hot' : 'power source unknown';
    if (screen.kind === 'lid-picker') {
      const index = START_OPTIONS.findIndex(secs => rowId({ kind: 'startLid', secs }) === armed.row);
      if (index >= 0) armedNote = `Press ${index + 1} again for ${durationLabel(START_OPTIONS[index])} with lid closed, ${power}.`;
    } else if (view?.kind === 'lid') {
      const index = EXTEND_OPTIONS.findIndex(add => rowId({ kind: 'extend', add }) === armed.row);
      if (index >= 0) armedNote = `Press ${index + 1} again to add ${durationLabel(EXTEND_OPTIONS[index])} to lid mode, ${power}.`;
    }
  }

  const failure = actionError && (actionError.missed
    ? `${actionError.label.failed} failed at ${clockAt(actionError.at, now)}: ${actionError.reason}`
    : `${actionError.label.failed} failed: ${actionError.reason}`);
  const shownError = shownErrorMessage(failure, detailsError, readError, view !== null);
  const statusContent = pending ? <p className="cf-pending">{pending.doing}…</p>
    : shownError ? <p className="cf-error">{renderCodeText(shownError)}</p>
    : notice ? <p className="cf-notice">{notice}</p>
    : null;
  const checking = offCheckingNote(view, details, detailsError);

  // Absorb in-flight pointer clicks briefly when async content or an external state change shifts rows under the cursor.
  const aboveKey = `${hasRecovery}:${showBanner}:${statusContent !== null}`;
  useLayoutEffect(() => {
    const next: LayoutSnapshot = { screenKey, aboveKey, top: sectionRef.current?.offsetTop ?? null };
    if (shouldGuardLayout(lastLayout.current, next, userNavigated.current)) {
      shiftedAt.current = performance.now();
    }
    userNavigated.current = false;
    lastLayout.current = next;
  }, [screenKey, aboveKey, flagUnknown, stuck, detailsError]);

  const clickAction = (detail: number, action: Action) => {
    if (pointerGuarded(detail, performance.now(), shiftedAt.current)) return;
    dispatch(action);
  };

  let header: ReactNode;
  let banner: ReactNode = null;
  let sections: ReactNode = null;

  if (!view) {
    header = <Header id={headerId} tone="off" glyph="☼" title="Keep awake" tag={tag}>
      <p className="cf-line cf-muted">{readError ? "Could not read this Mac's state." : "Reading this Mac's state…"}</p>
    </Header>;
    if (readError) {
      sections = <section ref={sectionRef} className="cf-section">
        <Row id="retry" keycap="r" label="Try again" disabled={waiting} onClick={detail => clickAction(detail, { kind: 'retry' })} />
      </section>;
    }
  } else if (view.kind === 'unsupported') {
    header = <Header id={headerId} tone="off" glyph="☼" title="Keep awake" tag={tag}>
      <p className="cf-line cf-muted">{UNSUPPORTED[view.reason]}</p>
    </Header>;
  } else if (screen.kind === 'lid-picker') {
    header = <Header id={headerId} tone="lid" glyph="✷" title="Lid closed" tag={tag} onBack={() => dispatch({ kind: 'back' })}>
      <p className="cf-line cf-muted">Nothing will sleep this Mac, lid or not.</p>
    </Header>;
    banner = onBattery ? <p className="cf-banner" role="note">
      On battery. This drains it flat, and a closed shell has no airflow, so it runs hot. Plug in first, or move the work with <code>atp --host dev</code>.
    </p> : null;
    sections = <section ref={sectionRef} className="cf-section">
      {START_OPTIONS.map((secs, index) => {
        const id = rowId({ kind: 'startLid', secs });
        return <Row key={secs} id={id} keycap={String(index + 1)} armed={isArmed(id)} disabled={waiting}
          label={isArmed(id) ? (onBattery ? 'Press again to start on battery' : 'Press again to start, power unknown') : durationLabel(secs)}
          aside={untilLabel(now + secs * 1000, now)} onClick={detail => clickAction(detail, { kind: 'startLid', secs })} />;
      })}
    </section>;
  } else if (view.kind === 'off') {
    const unread = detailsError ? 'unknown' : '…';
    const busy = details ? (details.busyNow ? `${details.busyNow} running` : 'none running') : unread;
    const powerLabel = details
      ? (details.onBattery === true ? <span className="cf-battery">on battery</span> : details.onBattery === false ? 'on mains' : 'power unknown')
      : detailsError ? 'power unknown' : '…';
    header = <Header id={headerId} tone="off" glyph="☼" title="Keep awake" tag={tag} />;
    sections = <>
      <section ref={sectionRef} className="cf-section">
        <Row id={rowId({ kind: 'start', secs: 0 })} keycap="i" label="Indefinitely" disabled={waiting}
          onClick={detail => clickAction(detail, { kind: 'start', secs: 0 })} />
        {START_OPTIONS.map((secs, index) => <Row key={secs} id={rowId({ kind: 'start', secs })} keycap={String(index + 1)} disabled={waiting}
          label={durationLabel(secs)} aside={untilLabel(now + secs * 1000, now)} onClick={detail => clickAction(detail, { kind: 'start', secs })} />)}
      </section>
      <section className="cf-section">
        <Row id="agents" keycap="a" label="While agents run" aside={busy} disabled={waiting}
          sub="Stops 5 min after the last thread goes idle."
          onClick={detail => clickAction(detail, { kind: 'agents' })} />
        <Row id="lidPicker" keycap="l" disabled={waiting}
          label={<>Lid closed <span className="cf-glyph" data-tone="lid" aria-hidden="true">✷</span></>}
          aside={<>{powerLabel}<span className="cf-chevron" aria-hidden="true">›</span></>} onClick={detail => clickAction(detail, { kind: 'lidPicker' })} />
      </section>
    </>;
  } else if (view.kind === 'on' || view.kind === 'lid') {
    const lid = view.kind === 'lid';
    const deadline = view.deadline;
    const lead = timedLead(deadline, now);
    header = <Header id={headerId} tone={lid ? 'lid' : 'on'} glyph={lid ? '✷' : '☼'} title="Keep awake" tag={tag}>
      <p className="cf-lead">
        <span className="cf-lead-value">{lead.value}</span>
        {lead.until && <span className="cf-lead-until">{lead.until}</span>}
      </p>
      {deadline !== null && <Meter fraction={remainingFraction(now, view.startedAt, deadline)} label="Time left" valueText={lead.meterText} />}
      <p className={lid ? 'cf-line cf-muted' : 'cf-line cf-muted cf-on-note'}>{lid
        ? 'You can close the lid. This Mac cannot sleep at all.'
        : onSupportingLine(flagUnknown, stuck)}</p>
    </Header>;
    banner = lid && onBattery ? <p className="cf-banner" role="note">On battery. Extending keeps it draining, and a closed shell runs hot.</p> : null;
    sections = deadline !== null ? <>
      <section ref={sectionRef} className="cf-section">
        {EXTEND_OPTIONS.map((add, index) => {
          const id = rowId({ kind: 'extend', add });
          return <Row key={add} id={id} keycap={String(index + 1)} armed={isArmed(id)} disabled={waiting}
            label={isArmed(id) ? (onBattery ? 'Press again to extend on battery' : 'Press again to extend, power unknown') : `+${durationLabel(add)}`}
            aside={untilLabel(deadline + add * 1000, now)} onClick={detail => clickAction(detail, { kind: 'extend', add })} />;
        })}
      </section>
      <section className="cf-section">
        <Row id="off" keycap="o" label="Turn off" disabled={waiting} onClick={detail => clickAction(detail, { kind: 'off' })} />
      </section>
    </> : <section ref={sectionRef} className="cf-section">
      <Row id="off" keycap="o" label="Turn off" disabled={waiting} onClick={detail => clickAction(detail, { kind: 'off' })} />
    </section>;
  } else {
    const grace = view.graceUntil;
    const graceLead = grace !== null ? timedLead(grace, now) : null;
    const graceValue = grace !== null && grace - now < 1_000 ? 'Stopping now' : graceLead?.value ?? '';
    header = <Header id={headerId} tone="on" glyph="☼" title="Keep awake" tag={tag}>
      {grace !== null
        ? <>
          <p className="cf-lead">
            <span className="cf-lead-value">{graceValue}</span>
            {graceLead?.until && <span className="cf-lead-until">{graceLead.until}</span>}
          </p>
          <Meter fraction={Math.min(1, Math.max(0, (grace - now) / GRACE_MS))} label="Grace period left" valueText={graceValue} />
          <p className="cf-line cf-muted">No agents running.</p>
        </>
        : view.busy !== null
        ? <>
          <p className="cf-lead">
            <span className="cf-lead-value">{view.busy === 1 ? '1 agent running' : `${view.busy} agents running`}</span>
          </p>
          <p className="cf-line cf-muted">Stops 5 min after the last one goes idle.</p>
        </>
        : <p className="cf-line cf-muted">Counting agents on this Mac…</p>}
    </Header>;
    sections = <section ref={sectionRef} className="cf-section">
      <Row id="off" keycap="o" label="Turn off" disabled={waiting} onClick={detail => clickAction(detail, { kind: 'off' })} />
    </section>;
  }

  const describedBy = hasRecovery ? `${headerId} ${recoveryId} ${statusId}` : `${headerId} ${statusId}`;
  return <ChipPopover ref={dialog} className="cf-dialog cf-root" aria-label="Keep awake" aria-busy={waiting || undefined}
    aria-describedby={describedBy} onKeyDown={keyboard}
    onFocus={event => {
      const row = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-row]')?.dataset.row;
      if (row) {
        lastRow.current = row;
        if (row !== 'clear') lastMainRow.current = row;
      }
      if (armed && row !== armed.row) setArmed(null);
    }}
    onBlur={event => {
      if (!armed) return;
      const next = event.relatedTarget as Node | null;
      if (next && !dialog.current?.contains(next)) setArmed(null);
    }}
    trigger={fromChip ? visibleChip : noChip} anchor={anchor} width={320} instant={instant} data-tone={tone} onClose={onClose}
    onEscape={() => {
      const action = keyAction(screen, 'Escape');
      if (action) dispatch(action);
    }}>
    {header}
    {hasRecovery && <Recovery id={recoveryId} disabled={waiting} clearFailed={clearFailed} onClear={detail => clickAction(detail, { kind: 'clear' })} />}
    {banner}
    {/* One live region, present from the first render, so a later error or status is announced. */}
    <div role="status" id={statusId} className="cf-status">
      {statusContent}
      {armedNote && <p className="cf-sr-only">{armedNote}</p>}
    </div>
    {sections}
    {checking && <p className="cf-pending cf-checking">{checking}</p>}
  </ChipPopover>;
}
