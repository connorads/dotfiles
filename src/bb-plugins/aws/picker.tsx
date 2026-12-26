import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type Ref } from 'react';
import { ChipPopover } from '@bb-plugins/chip';
import { experimental_Icon as Icon, type PluginRpcClient } from '@get-bb/plugin-sdk/app';
import { SSO_EXPIRING_SOON_MS, type rpcContract, type StateView, type ThreadView } from './contracts.ts';
import { MiddleEllipsis } from './middle-ellipsis.tsx';
import { REGION_PATTERN } from './src/profiles.ts';
import { applyChoice, formatRemaining, snapshot, useExpiryClock, visibleChip, type Anchor } from './store.ts';

type Rpc = PluginRpcClient<typeof rpcContract>;
type RowTone = 'warn' | 'danger';
type Row = {
  profile: string | null;
  label: string;
  asidePrefix?: string;
  aside: string;
  asideTitle?: string;
  tone?: RowTone;
};
type RowAside = {
  prefix?: string;
  text: string;
  tone?: RowTone;
};
type ActionError = {
  text: string;
  profile: string | null;
  source: 'check' | 'sign-in' | 'save';
  stateAtSet: StateView | null;
  pendingRefresh: boolean;
};

const noChip = () => null;

function ago(at: number, now: number): string {
  const mins = Math.round((now - at) / 60_000);
  return mins < 1 ? 'just now' : mins < 60 ? `${mins}m ago` : `${Math.round(mins / 60)}h ago`;
}

export function rowsFor(state: StateView, filter: string, now: number = Date.now()): Row[] {
  const query = filter.trim().toLowerCase();
  const profiles = state.profiles
    .filter(p => p.name.toLowerCase().includes(query))
    .map((p): Row => {
      const ssoExpiresAt = p.ssoExpiresAt ?? null;
      const ssoExpired = p.status === 'ok' && ssoExpiresAt !== null && ssoExpiresAt <= now;
      const ssoExpiringSoon = p.status === 'ok' && ssoExpiresAt !== null && ssoExpiresAt > now && ssoExpiresAt - now <= SSO_EXPIRING_SOON_MS;
      if (p.status === 'signing-in') {
        return { profile: p.name, label: p.name, aside: 'signing in…', tone: 'warn' };
      }
      if (p.status === 'sign-in' || ssoExpired) {
        return { profile: p.name, label: p.name, aside: 'needs sign-in', tone: 'warn' };
      }
      if (p.status === 'error') {
        return {
          profile: p.name,
          label: p.name,
          aside: 'error',
          asideTitle: p.error ?? 'Could not get credentials for this profile.',
          tone: 'danger',
        };
      }
      if (ssoExpiringSoon && ssoExpiresAt !== null) {
        return {
          profile: p.name,
          label: p.name,
          asidePrefix: p.region ? `${p.region} · ` : undefined,
          aside: `expires in ${formatRemaining(ssoExpiresAt, now)}`,
          tone: 'warn',
        };
      }
      return {
        profile: p.name,
        label: p.name,
        aside: p.region ?? '',
      };
    });
  const off: Row = { profile: null, label: 'Off', aside: '' };
  return query && !'off'.includes(query) ? profiles : [off, ...profiles];
}

const message = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

export function AwsPicker({ rpc, threadId, state, thread, loadError, threadError = null, anchor, instant, fromChip, autoSignIn, refresh, onClose }: {
  rpc: Rpc; threadId: string; state: StateView | null; thread: ThreadView | null; loadError: string | null; threadError?: string | null;
  anchor: Anchor; instant: boolean; fromChip: boolean; autoSignIn?: boolean;
  refresh: () => Promise<void>; onClose: () => void;
}) {
  const [filter, setFilter] = useState('');
  const [index, setIndex] = useState(-1);
  const [navMode, setNavMode] = useState<'keyboard' | 'pointer'>('keyboard');
  const [region, setRegion] = useState('');
  const [actionError, setActionError] = useState<ActionError | null>(null);
  const [regionError, setRegionError] = useState<string | null>(null);
  /** The row whose choice is being saved: one profile save at a time, while Off remains usable to cut access. */
  const [saving, setSaving] = useState<Row | null>(null);
  /** Profiles with an in-flight sign-in started from this picker, tracked per profile so another profile never inherits it. */
  const [signingInProfiles, setSigningInProfiles] = useState<ReadonlySet<string>>(() => new Set());
  const [signedIn, setSignedIn] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  /** Retries that ended, so a retry that fails again shows, and announces, a new message. */
  const [retries, setRetries] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const regionInput = useRef<HTMLInputElement>(null);
  /** False once this picker closes, so a save that ends later cannot close a picker opened since. */
  const alive = useRef(true);
  const ids = useId();
  const rowId = (i: number) => `${ids}-row-${i}`;
  const list = useRef<HTMLDivElement>(null);
  const placed = useRef(false);
  /** Set by a keyboard move, so the active row scrolls into view; a mouse hover does not scroll. */
  const follow = useRef(false);
  /** Where the pointer last was. A list that scrolls under a still pointer sends mouse events too; only a real move hovers. */
  const pointer = useRef<string | null>(null);
  /** Set while the region differs from the thread's, so a load that lands later cannot overwrite what they typed. */
  const regionEdited = useRef(false);
  /** Monotonic counter so clicking Off during a slow check drops the earlier pick's completion. */
  const pickSeq = useRef(0);
  const signingInRef = useRef<Set<string>>(new Set());
  const stateRef = useRef<StateView | null>(state);
  stateRef.current = state;
  const errorRef = useRef<HTMLParagraphElement>(null);
  const errorRowRef = useRef<HTMLDivElement>(null);
  const regionErrorRef = useRef<HTMLParagraphElement>(null);
  const regionHintRef = useRef<HTMLParagraphElement>(null);
  const problemRef = useRef<HTMLDivElement>(null);
  const signInRef = useRef<HTMLDivElement>(null);
  const autoSignInStarted = useRef(false);
  const hasAnyExpiry = Boolean(state?.profiles.some(p => p.ssoExpiresAt != null));
  const now = useExpiryClock(hasAnyExpiry);
  const rows = useMemo(() => state ? rowsFor(state, filter, now) : [], [state, filter, now]);
  const threadLoaded = thread !== null;
  const current: string | null | undefined = threadLoaded ? thread.choice.profile : undefined;
  const currentRef = useRef<string | null | undefined>(current);
  currentRef.current = current;
  const reveal = (i: number) => list.current?.querySelectorAll('.aws-row')[i]?.scrollIntoView?.({ block: 'nearest' });

  const selected = current ? state?.profiles.find(p => p.name === current) : undefined;
  const missingProfile = Boolean(state && !state.error && threadLoaded && current && !selected);
  const selectedSsoExpiresAt = selected?.ssoExpiresAt ?? null;
  const ssoExpired = selected?.status === 'ok' && selectedSsoExpiresAt !== null && selectedSsoExpiresAt <= now;
  const ssoExpiringSoon = selected?.status === 'ok' && selectedSsoExpiresAt !== null && selectedSsoExpiresAt > now && selectedSsoExpiresAt - now <= SSO_EXPIRING_SOON_MS;
  const selectedSigningIn = Boolean(selected && (signingInProfiles.has(selected.name) || selected.status === 'signing-in'));
  const waiting = selectedSigningIn;
  const needsSignIn = !!selected && (selected.status === 'sign-in' || selected.status === 'signing-in' || ssoExpired || selectedSigningIn);
  const canProactivelySignIn = !!selected && !needsSignIn && selected.status === 'ok' && Boolean(selected.canSignIn);
  const headerShowsExpiry = Boolean(selected && canProactivelySignIn && selectedSsoExpiresAt !== null);
  const signInCode = selected?.signIn?.code ?? null;
  const signInUrl = selected?.signIn?.url ?? null;
  const profileError = selected?.status === 'error' ? (selected.error ?? 'Could not get credentials for this profile.') : null;
  const shownError = actionError?.text ?? profileError;
  const canRetryProfile = Boolean(
    shownError
    && selected
    && !needsSignIn
    && (selected.status === 'error' || (actionError?.source === 'check' && actionError.profile === selected.name)),
  );
  const savedRegion = thread?.choice.region ?? '';
  const trimmedRegion = region.trim();
  const regionHint = !regionError && threadLoaded && trimmedRegion !== savedRegion
    ? current && !missingProfile
      ? trimmedRegion === ''
        ? `Enter clears the region override for ${current}`
        : REGION_PATTERN.test(trimmedRegion)
          ? `Enter applies this to ${current}`
          : null
      : !current && trimmedRegion !== '' && REGION_PATTERN.test(trimmedRegion)
        ? 'Choose a profile to apply this region'
        : null
    : null;
  const refreshProblem = !state
    ? loadError
      ? `${retries ? 'Still could not' : 'Could not'} load AWS profiles: ${loadError}`
      : threadError
        ? `${retries ? 'Still could not' : 'Could not'} load this thread's AWS profile: ${threadError}`
        : null
    : threadError && !threadLoaded
      ? `${retries ? 'Still could not' : 'Could not'} load this thread's AWS profile: ${threadError}`
      : loadError
        ? `Could not refresh AWS profiles: ${loadError}`
        : threadError
          ? `Could not refresh this thread's AWS profile: ${threadError}`
          : state.error;
  const activeRow = index >= 0 ? rows[index] : undefined;
  const focusedRowError = navMode === 'keyboard' && activeRow?.tone === 'danger' && activeRow.asideTitle && activeRow.profile !== current
    ? `${activeRow.label}: ${activeRow.asideTitle}`
    : null;

  useEffect(() => { if (!regionEdited.current) setRegion(thread?.choice.region ?? ''); }, [thread?.choice.region]);
  // Clear a stale check or sign-in failure once fresh state reports that profile healthy again.
  useEffect(() => {
    if (!actionError || actionError.pendingRefresh || !actionError.profile || actionError.source === 'save') return;
    const profile = state?.profiles.find(p => p.name === actionError.profile);
    const expired = Boolean(profile?.ssoExpiresAt != null && profile.ssoExpiresAt <= now);
    const healthy = Boolean(profile && profile.status === 'ok' && !expired);
    if (healthy && (state !== actionError.stateAtSet || profile?.verified)) {
      setActionError(null);
    }
  }, [state, now, actionError]);
  // The message can render below the fold of a short window, under the button that caused it.
  useEffect(() => {
    if (regionError) regionErrorRef.current?.scrollIntoView?.({ block: 'nearest' });
    else if (regionHint) regionHintRef.current?.scrollIntoView?.({ block: 'nearest' });
    else if (shownError) (errorRowRef.current ?? errorRef.current)?.scrollIntoView?.({ block: 'nearest' });
    else if (loadError || threadError) problemRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [regionError, regionHint, shownError, loadError, threadError]);
  useEffect(() => {
    setIndex(i => rows.length === 0 ? -1 : i >= rows.length ? rows.length - 1 : i);
  }, [rows.length]);
  useEffect(() => {
    alive.current = true;
    input.current?.focus();
    return () => { alive.current = false; };
  }, []);
  // A control that leaves while focused, such as Retry after a load or Sign in after a sign-in, drops focus
  // to the page. Return it to the filter, so arrows and Enter keep working and keys stay in the dialog.
  useEffect(() => {
    const focused = document.activeElement;
    if (!focused || focused === document.body) input.current?.focus({ preventScroll: true });
  });
  // Start on the thread's current choice, so Enter on open keeps it rather than picking Off.
  // A layout effect, so no keystroke lands between the rows appearing and the move.
  useLayoutEffect(() => {
    if (placed.current || !state || !thread) return;
    placed.current = true;
    if (filter.trim()) return;
    const at = rows.findIndex(row => row.profile === current);
    setIndex(at);
    if (at > 0) reveal(at);
  });
  useEffect(() => {
    if (!follow.current) return;
    follow.current = false;
    if (index >= 0) reveal(index);
  });

  // Consume the one-shot "Sign in to AWS profile" command once initial state and thread load settle,
  // so running it while Off never arms automatic browser sign-in on a subsequent row pick.
  useEffect(() => {
    if (!autoSignIn || autoSignInStarted.current || !state || !threadLoaded) return;
    autoSignInStarted.current = true;
    if (!selected || selected.status === 'error') return;
    if (selected.status === 'sign-in' || ssoExpired || selected.canSignIn) {
      void signIn(selected.name);
    }
  }, [autoSignIn, state, threadLoaded, selected?.name, selected?.status, selected?.canSignIn, ssoExpired]);

  // Picking a profile that needs a sign-in keeps the picker open; on a short window the box with the next step
  // renders below the fold. The box grows while it waits and when the device verification code arrives.
  useEffect(() => {
    if (needsSignIn) signInRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [needsSignIn, selected?.name, waiting, signInCode, signInUrl]);

  async function pick(row: Row) {
    // Wait for the thread choice before picking a profile so an existing region override is not wiped;
    // Off stays available immediately to cut access.
    if (!threadLoaded && row.profile !== null) return;
    const canPreemptWithOff = saving !== null && saving.profile !== null && row.profile === null;
    if (saving && !canPreemptWithOff) return;
    setActionError(null);
    setSignedIn(null);
    // Off has no region; picking a different profile drops an untouched override.
    const keepRegion = row.profile !== null && (row.profile === current || regionEdited.current);
    const override = keepRegion ? region.trim() : '';
    if (override && !REGION_PATTERN.test(override)) { setRegionError(`${override} is not an AWS region name.`); return; }
    setRegionError(null);
    const seq = ++pickSeq.current;
    setSaving(row);
    try {
      const nextChoice = { profile: row.profile, region: override || null };
      const outcome = await rpc.call('setChoice', { threadId, choice: nextChoice });
      if (pickSeq.current !== seq) return;
      regionEdited.current = false;
      setRegion(nextChoice.region ?? '');
      applyChoice(threadId, nextChoice);
      if (!alive.current) return;
      if (outcome.status === 'ok') {
        onClose();
      } else {
        if (outcome.status === 'failed') {
          setActionError({ text: outcome.message, profile: row.profile, source: 'check', stateAtSet: null, pendingRefresh: true });
        }
        await refresh();
        if (alive.current && pickSeq.current === seq) {
          const latestState = snapshot().state ?? stateRef.current;
          setActionError(prev => prev && prev.pendingRefresh ? { ...prev, pendingRefresh: false, stateAtSet: latestState } : prev);
        }
      }
    } catch (cause) {
      if (pickSeq.current !== seq) return;
      setActionError({ text: `Could not save the choice: ${message(cause)}`, profile: row.profile, source: 'save', stateAtSet: stateRef.current, pendingRefresh: false });
    } finally {
      if (pickSeq.current === seq) setSaving(null);
    }
  }

  async function signIn(profile: string) {
    if (signingInRef.current.has(profile) || state?.profiles.find(p => p.name === profile)?.status === 'signing-in') return;
    setActionError(null);
    setSignedIn(null);
    signingInRef.current.add(profile);
    setSigningInProfiles(prev => new Set(prev).add(profile));
    let failedText: string | null = null;
    try {
      const result = await rpc.call('signIn', { profile });
      if (!result.ok) {
        failedText = currentRef.current === profile ? result.message : `${profile}: ${result.message}`;
      } else if (alive.current) {
        setSignedIn(profile);
      }
    } catch (cause) {
      failedText = currentRef.current === profile
        ? `Could not start the sign-in: ${message(cause)}`
        : `Could not start the sign-in for ${profile}: ${message(cause)}`;
    } finally {
      signingInRef.current.delete(profile);
      setSigningInProfiles(prev => {
        if (!prev.has(profile)) return prev;
        const next = new Set(prev);
        next.delete(profile);
        return next;
      });
    }
    if (failedText && alive.current) {
      setActionError({ text: failedText, profile, source: 'sign-in', stateAtSet: null, pendingRefresh: true });
    }
    // A sign-in can end after the picker closes; a load then would fill the next picker with this one's thread.
    if (alive.current) {
      await refresh();
      if (failedText && alive.current) {
        const latestState = snapshot().state ?? stateRef.current;
        setActionError(prev => prev && prev.pendingRefresh && prev.profile === profile
          ? { ...prev, pendingRefresh: false, stateAtSet: latestState }
          : prev);
      }
    }
  }

  async function retry() {
    if (retrying) return;
    setRetrying(true);
    if (alive.current) await refresh();
    setRetrying(false);
    setRetries(n => n + 1);
  }

  function move(step: number) {
    if (rows.length === 0) return;
    follow.current = true;
    setNavMode('keyboard');
    setIndex(i => i < 0 ? (step > 0 ? 0 : rows.length - 1) : (i + step + rows.length) % rows.length);
  }

  function onKeyDown(event: KeyboardEvent<HTMLDialogElement>) {
    const target = event.target as HTMLElement;
    // A click on plain text focuses the dialog itself; typing and Enter still belong to the filter.
    if (target === event.currentTarget) input.current?.focus({ preventScroll: true });
    const isFilter = target === input.current || target === event.currentTarget;
    const isRegion = target === regionInput.current;
    if (isFilter && event.key === 'ArrowDown') { event.preventDefault(); move(1); }
    else if (isFilter && event.key === 'ArrowUp') { event.preventDefault(); move(-1); }
    // Enter acts only inside the filter or region input; focused buttons and links keep native Enter.
    // An IME's Enter only ends the composition.
    else if (event.key === 'Enter' && (isFilter || isRegion) && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (isRegion) {
        if (!threadLoaded) return;
        if (!current || missingProfile) {
          input.current?.focus();
          return;
        }
        const currentRow = rows.find(row => row.profile === current) ?? { profile: current, label: current, aside: '' };
        void pick(currentRow);
        return;
      }
      const row = index >= 0 ? rows[index] : undefined;
      if (row && (threadLoaded || row.profile === null)) void pick(row);
    }
  }

  const listId = `${ids}-rows`;
  const regionErrorId = `${ids}-region-error`;
  const regionHintId = `${ids}-region-hint`;
  // aria-disabled, not disabled: a disabled button drops focus out of the dialog.
  // A mouse press keeps focus in the filter, as for rows, so Enter afterwards picks the highlighted row.
  const keepFocus = (event: MouseEvent) => event.preventDefault();
  const hover = (event: MouseEvent, i: number) => {
    const at = `${event.clientX},${event.clientY}`;
    const moved = pointer.current !== null && pointer.current !== at;
    pointer.current = at;
    if (moved) { setNavMode('pointer'); setIndex(i); }
  };
  const retryButton = <button type="button" className="aws-btn aws-btn-primary" aria-disabled={retrying || undefined} onMouseDown={keepFocus} onClick={() => void retry()}>
    {retrying ? 'Retrying…' : 'Retry'}
  </button>;
  // Keyed by retries, so a retry that fails again redraws the alert and is announced again.
  const problem = (text: string, ref?: Ref<HTMLDivElement>) => <div ref={ref} className="aws-problem">
    <p key={retries} className="aws-error" role="alert">{text}</p>{retryButton}
  </div>;
  const currentUsed = thread?.lastFetch && current && thread.lastFetch.profile === current
    ? `used ${ago(thread.lastFetch.at, now)}`
    : null;

  function asideFor(row: Row): RowAside {
    if (saving?.profile === row.profile) return { text: row.profile ? 'checking…' : 'saving…' };
    if (row.profile !== null && signingInProfiles.has(row.profile)) {
      return { text: 'signing in…', tone: 'warn' };
    }
    if (row.profile !== null && row.profile === current) {
      if (selected?.status === 'ok' && !ssoExpired) {
        const effectiveRegion = thread?.region ?? selected.region;
        if (ssoExpiringSoon && selectedSsoExpiresAt !== null) {
          return headerShowsExpiry
            ? { text: effectiveRegion ?? '' }
            : {
              prefix: effectiveRegion ? `${effectiveRegion} · ` : undefined,
              text: `expires in ${formatRemaining(selectedSsoExpiresAt, now)}`,
              tone: 'warn',
            };
        }
        const base = effectiveRegion ?? '';
        return { text: currentUsed ? (base ? `${base} · ${currentUsed}` : currentUsed) : base };
      }
      return { prefix: row.asidePrefix, text: row.aside, tone: row.tone };
    }
    return { prefix: row.asidePrefix, text: row.aside, tone: row.tone };
  }

  return <ChipPopover aria-label="AWS profile" trigger={fromChip ? () => visibleChip(threadId) : noChip} anchor={anchor} width={400} instant={instant}
    panelClassName="aws-panel" onKeyDown={onKeyDown} onClose={onClose}>
    <header className="bbp-head">
      <h2 className="bbp-title">AWS profile</h2>
      {selected && canProactivelySignIn && <>
        {selectedSsoExpiresAt !== null && (
          <span className="aws-head-session" data-warn={ssoExpiringSoon ? '' : undefined}>
            SSO expires in {formatRemaining(selectedSsoExpiresAt, now)}
          </span>
        )}
        {ssoExpiringSoon ? (
          <button
            type="button"
            className="aws-btn aws-btn-primary"
            onMouseDown={keepFocus}
            onClick={() => void signIn(selected.name)}
          >
            Renew sign-in
          </button>
        ) : (
          <button
            type="button"
            className="bbp-icon-button"
            aria-label="Re-authenticate"
            title="Re-authenticate"
            onMouseDown={keepFocus}
            onClick={() => void signIn(selected.name)}
          >
            <Icon name="ArrowReloadHorizontal" className="size-4" />
          </button>
        )}
      </>}
    </header>
    {/* Load, refresh and config errors share one slot under the header so a focused Retry stays mounted. */}
    {refreshProblem && problem(refreshProblem, problemRef)}
    <div className="aws-fields">
      <input ref={input} className="aws-input" aria-label="Filter profiles"
        // The count tells a long list from a short one when the cut falls between rows.
        placeholder={state?.profiles.length ? `Filter ${state.profiles.length} profile${state.profiles.length === 1 ? '' : 's'}` : 'Filter profiles'}
        role="combobox" aria-autocomplete="list" aria-expanded={rows.length > 0} aria-controls={listId}
        aria-activedescendant={index >= 0 && rows[index] ? rowId(index) : undefined}
        value={filter} onChange={event => {
          const value = event.target.value;
          setFilter(value);
          setNavMode('keyboard');
          // An empty filter goes back to the current choice, so Enter keeps it rather than picking Off.
          if (!value.trim()) {
            setIndex(state && threadLoaded ? rowsFor(state, '', now).findIndex(row => row.profile === current) : -1);
          } else {
            const nextRows = state ? rowsFor(state, value, now) : [];
            setIndex(nextRows.length > 0 ? 0 : -1);
          }
        }} />
      <input ref={regionInput} className="aws-input aws-region" placeholder={selected?.region || 'Region'} aria-label="Region override"
        title={selected?.region ? `Region override (default ${selected.region})` : 'Region override'}
        aria-invalid={regionError ? true : undefined}
        aria-describedby={regionError ? regionErrorId : regionHint ? regionHintId : undefined}
        value={region} onChange={event => {
          const value = event.target.value;
          // Typing back the thread's own region, or clearing the field before it loads, is not an edit.
          regionEdited.current = value !== (thread?.choice.region ?? '');
          setRegion(value);
          setRegionError(null);
        }} />
    </div>
    {!state ? (!refreshProblem && <p className="aws-empty" role="status">Loading…</p>)
      : <>
        {/* Rows never take focus: it stays in the filter, which points at the active row, so Enter
            always picks the highlighted row and a disabled row cannot drop focus. */}
        <div ref={list} id={listId} className="aws-rows" role="listbox" aria-label="Profiles" aria-busy={saving ? true : undefined}>
          {rows.map((row, i) => {
            const aside = asideFor(row);
            const isSaving = saving?.profile === row.profile;
            const isLockedBySave = Boolean(saving && (saving.profile === null || row.profile !== null));
            const isBlockedBeforeLoad = !threadLoaded && row.profile !== null;
            const isCurrent = threadLoaded && row.profile === current;
            return <button key={row.profile ?? 'off'} id={rowId(i)} type="button" role="option" tabIndex={-1}
              className="aws-row" data-active={i === index ? '' : undefined} data-saving={isSaving ? '' : undefined}
              aria-selected={i === index} aria-current={isCurrent || undefined}
              aria-description={isSaving ? undefined : row.asideTitle}
              aria-disabled={isBlockedBeforeLoad && Boolean(threadError) ? true : undefined}
              disabled={isLockedBySave}
              onMouseDown={event => event.preventDefault()} onMouseMove={event => hover(event, i)}
              // A tap or quick click can arrive without a hover, so the clicked row becomes the highlighted one.
              onClick={() => { if (isBlockedBeforeLoad) return; setIndex(i); void pick(row); }}>
              <span className={row.profile === null ? 'aws-row-label aws-row-label-sans' : 'aws-row-label'} title={row.label}>
                <MiddleEllipsis text={row.label} />
              </span>
              {row.profile === null && <span className="aws-sr-only">no AWS credentials</span>}
              <span
                className="aws-row-aside"
                data-tone={aside.prefix ? undefined : aside.tone}
                title={isSaving ? undefined : row.asideTitle}
              >
                {aside.prefix && <span>{aside.prefix}</span>}
                {aside.prefix
                  ? <span className="aws-row-aside-status" data-tone={aside.tone}>{aside.text}</span>
                  : aside.text}
                {isCurrent && <>{(aside.prefix || aside.text) ? ' ' : ''}<span className="aws-row-check" aria-hidden="true">✓</span></>}
              </span>
            </button>;
          })}
        </div>
        {rows.length === 0 && state.profiles.length > 0 && <p className="aws-empty">No profile matches.</p>}
        {!state.error && state.profiles.length === 0 && <p className="aws-empty">No profiles in the AWS config file.</p>}
      </>}
    {regionError && <p ref={regionErrorRef} id={regionErrorId} className="aws-error aws-region-error" role="alert">{regionError}</p>}
    {regionHint && <p ref={regionHintRef} id={regionHintId} className="aws-region-hint">{regionHint}</p>}
    {missingProfile && (
      <p className="aws-notice" role="status">
        {current} is not in the AWS config file. Choose another profile or Off.
      </p>
    )}
    {/* Always present, so a screen reader hears the box appear after choosing a profile that needs a sign-in. */}
    <div role="status">
      {selected && needsSignIn && <div ref={signInRef} className="aws-signin">
        {/* Granted opens a browser on the computer running BB, which may not be the device in hand. */}
        <p className="aws-signin-text">
          {waiting
            ? signInCode
              ? 'Confirm this code in the browser on the computer running BB.'
              : 'Finish the sign-in in the browser on the computer running BB.'
            : 'This profile needs a sign-in.'}
        </p>
        {waiting && (signInCode || signInUrl) && <div className="aws-signin-code-row">
          {signInCode && <code className="aws-signin-code" aria-label="Verification code">{signInCode}</code>}
          {signInUrl && <a className="aws-signin-link" href={signInUrl} target="_blank" rel="noopener noreferrer">
            {signInCode ? 'Open link' : 'Open sign-in link'}
          </a>}
        </div>}
        <div className="aws-signin-actions">
          <button type="button" className="aws-btn aws-btn-primary" aria-disabled={waiting || undefined} onMouseDown={keepFocus} onClick={() => void signIn(selected.name)}>
            {waiting ? 'Waiting for browser…' : 'Sign in with Granted'}
          </button>
        </div>
      </div>}
      {!needsSignIn && signedIn && signedIn === current && <p className="aws-signed-in">Signed in to {current}.</p>}
    </div>
    {shownError && (canRetryProfile && selected ? (
      <div ref={errorRowRef} className="aws-error-row">
        <p className="aws-error" role="alert">{shownError}</p>
        <button
          type="button"
          className="aws-btn aws-btn-primary"
          aria-disabled={Boolean(saving) || undefined}
          onMouseDown={keepFocus}
          onClick={() => {
            const currentRow = rows.find(r => r.profile === selected.name) ?? { profile: selected.name, label: selected.name, aside: '' };
            void pick(currentRow);
          }}
        >
          {saving?.profile === selected.name ? 'Checking…' : 'Try again'}
        </button>
      </div>
    ) : (
      <p ref={errorRef} className="aws-error" role="alert">{shownError}</p>
    ))}
    {!shownError && focusedRowError && <p className="aws-error">{focusedRowError}</p>}
  </ChipPopover>;
}
