import { BrandIcon } from './brand-icon.tsx';
import { RollingValue } from './rolling-value.tsx';
import { CodexReset } from './codex-reset.tsx';
import { ClaudeReset } from './claude-reset.tsx';
import { AmpUsage } from './amp.tsx';
import type { AmpOverview } from '../../src/accounts/usage/amp-reading.ts';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { experimental_ProviderIcon as ProviderIcon, useBbNavigate, useRealtime, useRpc } from '@get-bb/plugin-sdk/app';
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogDescription } from '../components/ui/dialog.tsx';
import { Icon } from '../components/ui/icon.tsx';
import type { rpcContract } from '../../contracts.ts';
import { usageQuotasEventSchema, type Account, type Inspection, type UsageWindow } from '../../src/accounts/usage/contract.ts';
import { bindingWindow, clock, duration, expiryClock, groupLabel, percent, readingAge, readingState, viewWindow, type ReadingState, type WindowView } from '../../src/accounts/usage/format.ts';
import type { ResetCredits } from '../../src/accounts/usage/reset-credits.ts';
import type { ClaudeResets } from '../../src/accounts/usage/claude-resets.ts';
import { closeUsage, restoreUsageFocus, useUsageOpen } from './overlay-store.ts';
import { useNow } from './use-now.ts';
import '@bb-plugins/chip'; // Loads the shared .bbp-* styles.
import './usage.css';
import { openCodeAccountHost } from '../../src/accounts/usage/opencode.ts';
import { grokAccountHost } from '../../src/accounts/usage/grok-source.ts';
import { antigravityAccountId } from '../../src/accounts/antigravity-account.ts';

const METER_TONE = { normal: undefined, warning: 'warn', critical: 'danger' } as const;

function Meter({ window, view, stale }: { window: UsageWindow; view: WindowView; stale: boolean }) {
  const elapsed = view.pace.kind === 'elapsed';
  const fill = elapsed ? 0 : Math.min(100, Math.max(0, window.usedPercent));
  const marker = view.pace.kind === 'paced' || view.pace.kind === 'early' ? view.pace.expectedPercent : null;
  return <span className="bbp-meter" data-tone={METER_TONE[view.tone]} data-elapsed={elapsed || undefined} data-stale={stale || undefined} aria-hidden="true">
    <i style={{ width: `${fill}%` }} />
    {marker !== null && <span className="au-meter-pace" style={{ left: `${marker}%` }} />}
  </span>;
}

/** The label a row shows, so the account status can name the same window. */
function windowName(window: UsageWindow, antigravity: boolean): { group: string; period: string | null } {
  return antigravity ? groupLabel(window.label) : { group: window.label, period: null };
}

/** `named` marks the window the account status already gives a run-out time for, so its row shows the reset instead. */
function WindowRow({ window, now, reading, antigravity, named }: { window: UsageWindow; now: Date; reading: ReadingState; antigravity: boolean; named: boolean }) {
  const view = viewWindow(window, now, reading);
  const even = view.pace.kind === 'paced' || view.pace.kind === 'early' ? `Even pace would be ${percent(view.pace.expectedPercent)}` : null;
  const description = view.pace.kind === 'elapsed' ? view.status : `${percent(window.usedPercent)} used. ${view.status}`;
  const { group, period } = windowName(window, antigravity);
  const runsOut = view.pace.kind === 'paced' && view.pace.runsOutAt !== null;
  const detail = named && runsOut && window.resetsAt !== null
    ? `in ${duration(new Date(window.resetsAt).getTime() - now.getTime())}` : view.detail;
  return <div className="au-row" role="row" aria-label={`${window.label}: ${description}.${even ? ` ${even}.` : ''}`}>
    <span className="au-row-label" role="rowheader" title={window.label}>
      {period === null ? group : <><span>{group}</span><small>{period}</small></>}
    </span>
    <span className="au-row-meter" role="cell" title={even ?? undefined}><Meter window={window} view={view} stale={reading === 'stale'} /></span>
    <span className="au-row-value" role="cell" data-tone={view.tone}>{view.pace.kind === 'elapsed' ? '–' : <RollingValue value={percent(window.usedPercent)} />}</span>
    <span className="au-row-detail" role="cell" data-tone={runsOut && !named ? view.tone : undefined} title={view.reset ?? undefined}>{detail ?? ''}</span>
  </div>;
}

function accountName(account: Account): string {
  return account.accountLabel ?? (account.usage?.status === 'ok' ? account.usage.accountEmail : null) ?? account.displayName;
}

const MAX_NOTE_LENGTH = 140;

/** Keeps multiline or verbose CLI errors to one readable line while retaining the full message on hover. */
function compactNote(text: string): { text: string; title: string | undefined } {
  const lines = text.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  const first = lines[0] ?? text.trim();
  const truncated = first.length > MAX_NOTE_LENGTH ? `${first.slice(0, MAX_NOTE_LENGTH - 1).trimEnd()}…` : first;
  return lines.length > 1 || truncated !== first ? { text: truncated, title: text } : { text, title: undefined };
}

/** What stops the account next, or null while nothing will. */
function limitText(window: UsageWindow, view: WindowView, antigravity: boolean, now: Date): string | null {
  const { group, period } = windowName(window, antigravity);
  const name = period === null ? group : `${group} ${period}`;
  return view.pace.kind === 'limited' ? `${name} limit · back ${clock(view.pace.resetsAt, now)}`
    : view.pace.kind === 'paced' && view.pace.runsOutAt ? `${name} out ${clock(view.pace.runsOutAt, now)}` : null;
}

function AccountBlock({ account, now, observedAt, unread, resetCredits, autoReset, claudeResets, hostId, connected }: { account: Account; now: Date; observedAt: number | null;
  unread: string[]; resetCredits: ResetCredits | null; autoReset: boolean; claudeResets: Inspection['claudeResets'][number] | null; hostId: string; connected: boolean }) {
  const navigate = useBbNavigate();
  const usage = account.usage;
  const name = accountName(account);
  const go = openCodeAccountHost(account.id) !== null;
  const grok = grokAccountHost(account.id) !== null;
  const antigravity = antigravityAccountId(account.providerId) !== null;
  const needsLogin = usage?.status === 'expired' || usage?.status === 'unauthenticated';
  const canLogin = needsLogin
    && (antigravity || grok || account.providerId === 'claude-code' && (account.id.startsWith('claude-profiles:') || account.id.startsWith('provider-claude-code:'))
      || account.providerId === 'codex' && account.id.startsWith('provider-codex:')
      || go);
  const email = usage?.status === 'ok' && usage.accountEmail !== name ? usage.accountEmail : null;
  const reading = readingState(observedAt, usage?.status === 'ok' ? usage.windows : [], now);
  const message = canLogin && connected ? (go ? 'Go usage unavailable. Check OpenCode Console.' : usage?.status === 'expired' ? 'Session expired' : 'Not signed in')
    : usage === null ? 'Usage not reported'
    : usage.status === 'unauthenticated' ? account.signInHint
    : usage.status === 'expired' ? account.expiredHint
    : usage.status === 'error' ? usage.message
    : usage.status === 'ok' && usage.windows.length === 0 ? 'No limits reported' : null;
  const note = message && !(canLogin && connected) ? compactNote(message) : null;
  const plan = usage?.status === 'ok' ? usage.planLabel : null;
  const signInLabel = go ? 'Connect Go' : (antigravity || grok) && usage?.status !== 'expired' ? 'Sign in' : 'Sign in again';
  const signIn = canLogin && <button type="button" className="au-login-button" disabled={!connected}
    title={connected ? `Sign in to ${name} on this machine` : 'Connect this machine before signing in'}
    aria-label={go ? undefined : `${signInLabel} to ${name}`} onClick={() => {
      closeUsage();
      // BB encodes route segments; pass the target without URL encoding.
      navigate.toPluginPanel('claude-login', { subPath: JSON.stringify({ hostId, accountId: account.id }) });
    }}>{signInLabel}</button>;
  // Only a fresh reading can say what happens next.
  const binding = usage?.status === 'ok' && reading === 'fresh' ? bindingWindow(usage.windows, now) : null;
  const limit = binding && limitText(binding.window, binding.view, antigravity, now);
  const status = canLogin ? <span className="au-status">{connected && <span data-tone="warning">{message}</span>}{signIn}</span>
    : usage?.status !== 'ok' ? null
    : reading !== 'fresh' ? <span className="au-status" data-tone={reading === 'stale' ? 'warning' : undefined}
      title={observedAt === null ? undefined : new Date(observedAt).toLocaleString()}>{readingAge(observedAt, now)}</span>
    : limit && <span className="au-status" data-tone={binding.view.tone}>{limit}</span>;
  const hasExtras = Boolean(resetCredits || autoReset || claudeResets && usage?.status === 'ok');
  return <section className="au-account" aria-label={`${account.displayName} · ${name}`}>
    {(name !== account.displayName || plan || email || status) && <header className="au-line">
      {(name !== account.displayName || plan || email) && <div className="au-account-heading">
        <span className="au-account-name" title={name}>{name}</span>
        {plan && <span className="au-plan">{plan}</span>}
        {email && <span className="au-email" title={email}>{email}</span>}
      </div>}
      {status}
    </header>}
    {note && <p className="au-note" title={note.title}>{note.text}</p>}
    {usage?.status === 'ok' && usage.windows.length > 0 && <div role="table" aria-label={`${name} limits`} className="au-rows">
      {usage.windows.map(window => <WindowRow key={window.label} window={window} now={now} reading={reading} antigravity={antigravity}
        named={Boolean(limit) && window === binding?.window} />)}
    </div>}
    {hasExtras && <div className="au-extras">
      {resetCredits && <CreditResets reading={resetCredits} now={now} accountEmail={usage?.status === 'ok' ? usage.accountEmail : null}
        signedOut={usage?.status === 'expired' || usage?.status === 'unauthenticated'} />}
      {autoReset && <CodexReset hostId={hostId} connected={connected} />}
      {claudeResets && usage?.status === 'ok' && <>
        <ClaudeResetRows reading={claudeResets.reading} now={now} />
        <ClaudeReset hostId={hostId} profileId={claudeResets.profileId} name={name} connected={connected} />
      </>}
    </div>}
    {usage?.status === 'ok' && unread.length > 0 && <p className="au-note"
      title="The provider reported these fields with values this plugin does not read, so a limit may be missing above.">
      Unread usage fields: {unread.join(', ')}</p>}
  </section>;
}

/** Sits after a reset table, whose children may only be rows. */
function ResetNote({ reading, stale, now }: { reading: { observedAt: number; message?: string | undefined }; stale: boolean; now: Date }) {
  if (!stale && !reading.message) return null;
  return <p className="au-note" data-tone={stale ? 'warning' : undefined} role={reading.message ? 'status' : undefined}
    title={new Date(reading.observedAt).toLocaleString()}>
    {[stale && readingAge(reading.observedAt, now), reading.message].filter(Boolean).join(' · ')}
  </p>;
}

function ClaudeResetRows({ reading, now }: { reading: ClaudeResets; now: Date }) {
  if (reading.status === 'ok' && reading.groups.length === 0 && !reading.message) return null;
  if (reading.status === 'unavailable') return <div role="table" aria-label="Claude saved resets" className="au-rows">
    <div className="au-row au-reset-row" role="row">
      <span className="au-row-label" role="rowheader">Saved resets</span>
      <span className="au-note" role="cell">{reading.message}</span>
    </div>
  </div>;
  const stale = now.getTime() - reading.observedAt >= 15 * 60_000;
  return <>
    {reading.groups.length > 0 && <div role="table" aria-label="Claude saved resets" className="au-rows">
      {reading.groups.map(group => {
        const deadline = group.expiresAt === null ? null : new Date(group.expiresAt);
        const expired = deadline !== null && deadline <= now;
        const soon = deadline !== null && deadline.getTime() - now.getTime() <= 3 * 86_400_000;
        const left = deadline === null || expired ? null : duration(deadline.getTime() - now.getTime());
        const detail = left !== null ? `Expires in ${left}` : expired ? 'Expiry passed' : 'Expiry unavailable';
        const availability = group.paused ? 'Paused' : group.usable < group.count ? `${group.usable} usable now` : null;
        const title = [deadline && expiryClock(deadline), availability,
          group.label === 'Fable reset' && 'Returns weekly Fable usage and refills the session limit.'].filter(Boolean).join(' · ');
        return <div className="au-row au-reset-row" role="row" key={JSON.stringify([group.label, group.expiresAt, group.paused])}
          aria-label={`${group.label}: ${group.count} saved. ${detail}.${availability ? ` ${availability}.` : ''}`}>
          <span className="au-row-label" role="rowheader" title={title}>{group.label}</span>
          <span className="au-resets-held" role="cell"><span>{group.count} saved</span></span>
          <span role="cell" />
          <span className="au-row-detail" role="cell" data-tone={expired || soon ? 'warning' : undefined} title={title}>
            {availability ? `${availability} · ${left ?? detail}` : detail}
          </span>
        </div>;
      })}
    </div>}
    <ResetNote reading={reading} stale={stale} now={now} />
  </>;
}

function CreditResets({ reading, now, accountEmail, signedOut }: { reading: ResetCredits; now: Date; accountEmail: string | null; signedOut: boolean }) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  if (reading.status === 'ok' && reading.held === 0 && !reading.message) return null;
  if (reading.status === 'unavailable') return <div role="table" aria-label="Codex reset credits" className="au-rows">
    <div className="au-row au-reset-row" role="row">
      <span className="au-row-label" role="rowheader">Reset credits</span>
      <span className="au-note" role="cell">{reading.message}</span>
    </div>
  </div>;
  const first = reading.expiries[0];
  const deadline = first ? new Date(first.expiresAt) : null;
  const expired = deadline !== null && deadline <= now;
  const soon = deadline !== null && deadline.getTime() - now.getTime() <= 3 * 86_400_000;
  const stale = now.getTime() - reading.observedAt >= 15 * 60_000;
  const next = deadline === null ? null : expired ? 'Expiry passed' : `Expires in ${duration(deadline.getTime() - now.getTime())}`;
  // One expiry date is already the row's detail; a list only earns space when it adds dates.
  const listed = reading.expiries.length > 1 || (reading.expiries.length > 0 && reading.unknownExpiryCount > 0);
  const source = reading.accountLabel !== null && reading.accountLabel !== accountEmail ? reading.accountLabel : null;
  const sourceText = source && !signedOut ? `From CLI login · ${source}` : null;
  const plural = (count: number) => `${count} ${count === 1 ? 'reset' : 'resets'}`;
  return <>
    <div role="table" aria-label="Codex reset credits" className="au-rows">
      <div className="au-row au-reset-row" role="row" aria-label={`Reset credits: ${reading.held} saved.${
        next && deadline ? ` ${next}, ${expiryClock(deadline)}.` : ''}`}>
        <span className="au-row-label" role="rowheader">Reset credits</span>
        <span className="au-resets-held" role="cell"><span>{reading.held} saved</span>
          {sourceText && <span className="au-resets-source" title={sourceText}>{sourceText}</span>}</span>
        <span role="cell" />
        <span className="au-row-detail" role="cell" data-tone={expired || soon ? 'warning' : undefined} title={deadline ? expiryClock(deadline) : undefined}>
          {listed ? <button type="button" className="au-resets-toggle" aria-expanded={open} aria-controls={listId} onClick={() => setOpen(value => !value)}>
            {next}<Icon name="ChevronDown" className="au-chevron size-3" />
          </button> : next ?? ''}
        </span>
      </div>
      {listed && open && <div id={listId} role="rowgroup" className="au-resets-list">
        {reading.expiries.map(expiry => {
          const date = new Date(expiry.expiresAt);
          return <div key={expiry.expiresAt} className="au-row au-reset-row au-resets-expiry" role="row">
            <span role="cell" />
            <span role="cell" aria-colspan={2}>{plural(expiry.count)} · {expiryClock(date)}</span>
            <span className="au-row-detail" role="cell">{date <= now ? 'Expired' : `in ${duration(date.getTime() - now.getTime())}`}</span>
          </div>;
        })}
        {reading.unknownExpiryCount > 0 && <div className="au-row au-reset-row au-resets-expiry" role="row">
          <span role="cell" /><span role="cell" aria-colspan={2}>{plural(reading.unknownExpiryCount)} · expiry unavailable</span><span role="cell" />
        </div>}
      </div>}
    </div>
    {/* A signed-out login cannot refresh, so sign-in is the only fix and the collector's details add nothing. */}
    {signedOut ? stale && <p className="au-note" title={new Date(reading.observedAt).toLocaleString()}>
      {readingAge(reading.observedAt, now)} · updates after sign-in
    </p> : <ResetNote reading={reading} stale={stale} now={now} />}
  </>;
}

function ProviderGroup({ accounts, now, readings, resetCredits, claudeResets, hostId, connected }: { accounts: Account[]; now: Date;
  readings: Inspection['readings']; resetCredits: ResetCredits | null; claudeResets: Inspection['claudeResets']; hostId: string; connected: boolean }) {
  const [first] = accounts;
  if (!first) return null;
  return <section className="au-provider" aria-label={first.displayName}>
    <h3 className="au-provider-heading">
      <>{first.providerId === 'acp-grok' ? <BrandIcon brand="grok" />
        : antigravityAccountId(first.providerId) !== null ? <BrandIcon brand="antigravity" />
        : <ProviderIcon providerKind="agent" provider={{ ...first, id: first.providerId }} fallback="Bot" className="size-4" />}</>
      {first.displayName}
    </h3>
    {/* Reset credits belong to the CLI login, which is the machine's one Codex account. */}
    {accounts.map(account => <AccountBlock key={account.id} account={account} now={now} hostId={hostId} connected={connected}
      observedAt={readings.find(reading => reading.accountId === account.id)?.observedAt ?? null}
      unread={readings.find(reading => reading.accountId === account.id)?.unread ?? []}
      claudeResets={claudeResets.find(value => value.accountId === account.id) ?? null}
      autoReset={account === first && first.providerId === 'codex'}
      resetCredits={account === first && first.providerId === 'codex' ? resetCredits : null} />)}
  </section>;
}

function byProvider(accounts: Account[]): Account[][] {
  const groups = new Map<string, Account[]>();
  for (const account of accounts) {
    const family = antigravityAccountId(account.providerId) !== null ? 'antigravity' : account.providerId;
    groups.set(family, [...groups.get(family) ?? [], account]);
  }
  return [...groups.values()];
}

export function UsageOverlay() {
  const open = useUsageOpen();
  const panel = useRef<HTMLDivElement>(null);
  const scrollArea = useRef<HTMLDivElement>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const rpc = useRpc<typeof rpcContract>();
  const now = useNow(30_000, open);
  const [inspection, setInspection] = useState<Inspection | null>(null);
  const snapshot = inspection?.snapshot ?? null;
  const [amp, setAmp] = useState<AmpOverview | null>(null);
  const [ampMessage, setAmpMessage] = useState<string | null>(null);
  const [ampLoading, setAmpLoading] = useState(false);
  const [quotaLoading, setQuotaLoading] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef<{ id: string; received: boolean } | null>(null);
  const mounted = useRef(true);
  const shown = useRef(false);
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: KeyboardEvent) => {
      const target = event.target;
      if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey
        || !(target instanceof HTMLElement) || target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')
        // A control disabled by its own press leaves focus on the body while this modal is still open.
        || target !== document.body && !panel.current?.closest('[role="dialog"]')?.contains(target)) return;
      if (event.key === 'q' || event.key === 'Q') { event.preventDefault(); event.stopPropagation(); closeUsage(); }
    };
    window.addEventListener('keydown', dismiss);
    return () => window.removeEventListener('keydown', dismiss);
  }, [open]);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useRealtime('usage.quotas', payload => {
    const event = usageQuotasEventSchema.safeParse(payload);
    const request = pending.current;
    if (!event.success || !request || request.received || request.id !== event.data.requestId) return;
    void rpc.call('usage.quotas', event.data).then(quotas => {
      if (!quotas || pending.current !== request || request.received || !mounted.current) return;
      request.received = true;
      shown.current = true;
      // Quotas arrive before reset details, so the previous details stay until the full inspection replaces them.
      setInspection(previous => ({ ...quotas, resetCredits: previous?.resetCredits ?? [], claudeResets: previous?.claudeResets ?? [] }));
      setQuotaLoading(false);
    }, () => {}); // The full inspection still arrives if a progress update is missed.
  });
  const refresh = useCallback(async (force: boolean) => {
    if (pending.current) return;
    const request = { id: crypto.randomUUID(), received: false };
    pending.current = request;
    // Loading disables Refresh, and a disabled button drops its focus outside the dialog.
    if (document.activeElement === refreshButton.current) scrollArea.current?.focus();
    setLoading(true);
    setError(null);
    setQuotaLoading(true);
    setAmpLoading(true);
    setAmpMessage(null);
    // Collection can take seconds when sources are stale, so the first open shows the last saved figures meanwhile.
    if (!shown.current) void rpc.call('usage.saved', {}).then(saved => {
      if (saved && !request.received && mounted.current) { shown.current = true; setInspection(saved); }
    }, () => {});
    await Promise.allSettled([
      rpc.call('usage.inspection', { refresh: force, requestId: request.id }).then(next => {
        request.received = true;
        if (mounted.current) { shown.current = true; setInspection(next); }
      }).catch(cause => {
        if (mounted.current) setError(cause instanceof Error ? cause.message : 'Usage could not be loaded');
      }).finally(() => { if (mounted.current) setQuotaLoading(false); }),
      rpc.call('usage.amp', { refresh: force }).then(next => {
        if (mounted.current) setAmp(next);
      }).catch(() => {
        if (mounted.current) setAmpMessage('Amp usage could not be loaded.');
      }).finally(() => { if (mounted.current) setAmpLoading(false); }),
    ]);
    pending.current = null;
    if (mounted.current) setLoading(false);
  }, [rpc]);
  useEffect(() => {
    if (!open) return;
    void refresh(false);
    const timer = window.setInterval(() => void refresh(false), 300_000);
    return () => window.clearInterval(timer);
  }, [open, refresh]);
  const machines = (snapshot?.machines ?? []).map(machine => ({ ...machine,
    providers: machine.providers.filter(account => account.usage?.status !== 'not_installed') }))
    .filter(machine => machine.providers.length > 0 || machine.error !== null);
  const showMachines = machines.length > 1 || machines.some(machine => machine.status === 'disconnected');
  const activity = loading ? snapshot ? 'Refreshing…' : 'Checking providers…' : inspection === null && !error ? 'Not yet checked' : null;
  return <Dialog open={open} onOpenChange={value => { if (!value) closeUsage(); }}>
    <DialogContent ref={panel} className="au-overlay" compactContentClassName="bg-popover" hideCloseButton tabIndex={-1} onOpenAutoFocus={event => {
      event.preventDefault();
      scrollArea.current?.focus();
    }} onCloseAutoFocus={event => { event.preventDefault(); }} onAfterCloseAutoFocus={restoreUsageFocus}>
      <header className="bbp-head au-head" data-refreshing={loading || undefined}>
        <DialogTitle className="bbp-title">Agent usage</DialogTitle>
        <DialogDescription className={activity ? 'au-activity' : 'sr-only'}>{activity ?? 'Quotas, resets and credits. Times are local.'}</DialogDescription>
        <button ref={refreshButton} className="bbp-icon-button" type="button" aria-label="Refresh" title="Refresh" disabled={loading} onClick={() => { void refresh(true); }}>
          <Icon name="ArrowReloadHorizontal" className="size-4" />
        </button>
        <DialogClose type="button" className="bbp-icon-button" aria-label="Close" title="Close (Esc or Q)"><Icon name="X" className="size-4" /></DialogClose>
      </header>
      <div ref={scrollArea} className="au-body" role="region" aria-label="Usage details" tabIndex={-1} aria-busy={loading}>
        <div className="au-grid">
          {error && <p role="alert" className="au-notice" data-tone="critical"><Icon name="AlertCircle" className="size-4" />{snapshot ? 'Showing previous figures. ' : ''}{error}</p>}
          {quotaLoading && !snapshot && !error && <div className="au-skeleton" role="status" aria-label="Loading usage"><span /><span /><span /></div>}
          {snapshot && machines.length === 0 && <p className="au-empty" role="status">No usage sources reported. Enable Provider usage in BB’s plugin settings.</p>}
          {machines.map(machine => <section className="au-machine" key={machine.id} aria-label={machine.displayName}>
            {showMachines && <h2 className="au-machine-heading">
              <Icon name="Laptop" className="size-3.5" />{machine.displayName}
              {machine.status === 'disconnected' && <span className="au-plan">Offline</span>}
            </h2>}
            {machine.error && <p className="au-notice" data-tone="warning" role="status"><Icon name="AlertTriangle" className="size-3.5" />{machine.error} Some figures may be out of date.</p>}
            {byProvider(machine.providers).map(accounts => <ProviderGroup key={accounts[0]!.providerId} accounts={accounts} now={now}
              hostId={machine.id} connected={machine.status === 'connected'}
              claudeResets={inspection?.claudeResets ?? []}
              readings={inspection?.readings ?? []} resetCredits={inspection?.resetCredits.find(value => value.hostId === machine.id)?.reading ?? null} />)}
          </section>)}
          {(snapshot || error) && <AmpUsage value={amp} message={ampMessage} loading={ampLoading} now={now} machinesNamed={showMachines} />}
        </div>
      </div>
    </DialogContent>
  </Dialog>;
}
