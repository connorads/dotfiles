import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useComposer, useComposers, useRealtime, useRpc, useSdk } from '@get-bb/plugin-sdk/app';
import type { PluginComposerApi } from '@get-bb/plugin-sdk/app';
import { toast } from 'sonner';
import type { CopySummary, HistoryConflict, KeyedProfile, rpcContract } from '../../contracts.ts';
import type { Usage } from '../../src/accounts/quota.ts';
import type { Effort, Favourite, Setup } from '../../src/models/contract.ts';
import { createController, type Controller } from './controller.ts';
import { close, open, openedState, reanchor, subscribe, type Anchor } from './store.ts';
import { accountChips, awaitingModels, failureText, missingAccount, modelOf, placement, quickRows, ring, searchGroups, stepEffort, tierLabel, tightest, type AccountChip, type ProviderCatalog, type Result, type Row } from './view.ts';
import '@bb-plugins/chip'; // Loads the shared .bbp-* styles.
import './switcher.css';
import { antigravityAccountId } from '../../src/accounts/antigravity-account.ts';
import { Icon } from '../components/ui/icon.tsx';
import { BrandIcon } from '../usage/brand-icon.tsx';
import { openUsage } from '../usage/overlay-store.ts';

type Accounts = { supported: boolean; target: 'thread' | 'next'; profiles: KeyedProfile[]; currentId: string; pendingId: string | null };
const controllers = new Map<string, Controller>();
// One change at a time per composer, across switcher instances: closing and reopening must not start a second change.
type Work = { done: Promise<void>; status: string; accountId: string | null };
const running = new Map<string, Work>();
const selectionKey = (composer: PluginComposerApi) => JSON.stringify([composer.selection?.providerId, composer.selection?.model]);
const message = (error: unknown) => error instanceof Error ? error.message : 'Could not update the selection.';
const isTyping = (target: EventTarget | null) => target instanceof HTMLElement && Boolean(target.closest('input, textarea, select'));
const isButton = (target: EventTarget | null) => target instanceof HTMLElement && Boolean(target.closest('button'));
// Touch and narrow phone screens get a full-width sheet at the bottom instead of a popover beside the chip.
const SHEET = '(pointer: coarse) and (max-width: 640px)';
function sheetChanges(listener: () => void) {
  const query = window.matchMedia?.(SHEET);
  query?.addEventListener('change', listener);
  return () => query?.removeEventListener('change', listener);
}

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
function CopyLine({ name, copy }: { name: string; copy: CopySummary }) {
  return <li><b>{name}: {copy.prompts} {copy.prompts === 1 ? 'prompt' : 'prompts'}, last written {day(copy.modifiedAt)}.</b>
    {copy.lastPrompt && <> Last prompt: “{copy.lastPrompt}”</>}</li>;
}
// The target account already holds this session with turns this thread lacks, so only the user can pick a side.
function ConflictNotice({ conflict, onReplace, onCancel }: { conflict: HistoryConflict; onReplace: () => void; onCancel: () => void }) {
  const ids = useId();
  return <div role="alertdialog" className="sw-conflict" aria-labelledby={`${ids}-title`} aria-describedby={`${ids}-body`}>
    <p id={`${ids}-title`} className="sw-conflict-title">{conflict.label} has a different copy of this conversation</p>
    <ul id={`${ids}-body`}>
      <CopyLine name="This thread" copy={conflict.source} />
      <CopyLine name={conflict.label} copy={conflict.target} />
    </ul>
    <p>Replace keeps this thread’s history. The {conflict.label} copy moves to its <code>replaced-history</code> folder.</p>
    <div className="sw-conflict-actions">
      <button type="button" onClick={onCancel}>Cancel</button>
      <button type="button" className="sw-conflict-replace" onClick={onReplace}>Replace {conflict.label} copy</button>
    </div>
  </div>;
}

export function useController(composer: PluginComposerApi) {
  const sdk = useSdk();
  const rpc = useRpc<typeof rpcContract>();
  return useMemo(() => createController(composer, sdk, rpc), [composer, sdk, rpc]);
}

// Each composer registers its controller so shortcuts work while the switcher is closed.
export function CommandOwner() {
  const composer = useComposer();
  const controller = useController(composer);
  useEffect(() => {
    controllers.set(composer.key, controller);
    return () => { if (controllers.get(composer.key) === controller) controllers.delete(composer.key); };
  }, [composer, controller]);
  return null;
}

export async function command(composer: PluginComposerApi, work: (controller: Controller) => Promise<void>) {
  const controller = controllers.get(composer.key);
  if (!controller) { open(composer); return; }
  const earlier = running.get(composer.key);
  if (earlier) { toast.error(`Wait for the current change to finish: ${earlier.status}`); return; }
  try { await work(controller); }
  catch (cause) { toast.error(message(cause)); }
}

export function Overlay() {
  const opened = useSyncExternalStore(subscribe, openedState);
  const composers = useComposers();
  const composer = composers.find(candidate => candidate.key === opened?.key);
  useEffect(() => { if (opened && !composer) close(); }, [opened, composer]);
  if (!composer) return null;
  return <Switcher key={composer.key} composer={composer} anchor={opened?.anchor ?? null} onClose={() => { close(); composer.focus(); }} />;
}

const GLYPHS: Record<string, string> = { 'claude-code': '✳', codex: '◎', 'acp-opencode': 'O', pi: 'π' };
export function Glyph({ providerId }: { providerId: string }) {
  if (antigravityAccountId(providerId) !== null) return <BrandIcon brand="antigravity" />;
  return <span className="sw-glyph" data-provider={providerId} aria-hidden="true">{GLYPHS[providerId] ?? providerId.charAt(0).toUpperCase()}</span>;
}
function Dots({ id, levels, effort }: { id: string; levels: readonly Effort[]; effort: Effort | null }) {
  if (!levels.length) return null;
  if (!effort) return <span id={id} className="sw-auto" aria-label="Effort auto">auto</span>;
  const filled = levels.indexOf(effort) + 1;
  return <span id={id} className="sw-dots" title={effort} aria-label={`Effort ${effort}`}>{levels.map((level, index) => <i key={level} data-on={index < filled || undefined} />)}</span>;
}
function Quota({ usage }: { usage: Usage | undefined }) {
  const window = tightest(usage);
  // The empty line keeps its height, so a reading that arrives does not move the row.
  return <span className="sw-account-quota">{window && <><span>{window.label}</span> <b>{window.figure}</b></>}</span>;
}
export function AccountBadge({ chip, usage }: { chip: Pick<AccountChip, 'profile'>; usage?: Usage }) {
  const view = ring(usage);
  const r = 13, length = 2 * Math.PI * r;
  return <span className="sw-ring" data-tone={view.tone} title={`${chip.profile.label} · ${view.label}`}>
    <svg viewBox="0 0 30 30" aria-hidden="true"><circle cx="15" cy="15" r={r} className="sw-ring-track" />
      {view.percent !== null && <circle cx="15" cy="15" r={r} className="sw-ring-fill" strokeDasharray={`${length * Math.min(100, view.percent) / 100} ${length}`} />}</svg>
    <span className="sw-key" data-account={chip.profile.id}>{chip.profile.key ?? '?'}</span>
  </span>;
}

// A provider that failed says why, keeps any models it listed earlier, and offers the next step.
function Notice({ provider, onRetry, onSignIn }: { provider: ProviderCatalog; onRetry: () => void; onSignIn: () => void }) {
  if (!provider.failure) return null;
  const retrying = provider.status === 'loading';
  const signIn = provider.failure.code === 'auth_required' && antigravityAccountId(provider.providerId) !== null;
  return <div className="sw-notice" title={provider.failure.detail ?? undefined}>
    <p role="status">{failureText(provider.providerName, provider.failure, provider.models.length > 0)}</p>
    <div className="sw-notice-actions">
      {signIn && <button type="button" aria-label={`Sign in to ${provider.providerName}`} onClick={onSignIn}>Sign in</button>}
      <button type="button" aria-label={`Retry ${provider.providerName}`} aria-disabled={retrying || undefined}
        onClick={() => { if (!retrying) onRetry(); }}>{retrying ? 'Retrying…' : 'Retry'}</button>
    </div>
  </div>;
}

export function Switcher({ composer, onClose, anchor = null }: { composer: PluginComposerApi; onClose: () => void; anchor?: Anchor | null }) {
  const own = useController(composer);
  const controller = controllers.get(composer.key) ?? own;
  const rpc = useRpc<typeof rpcContract>();
  const dialog = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const mounted = useRef(false);
  const [view, setView] = useState<'quick' | 'search'>('quick');
  const [query, setQuery] = useState('');
  // The highlight follows a model rather than a position, so results arriving above it do not move it.
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const [favourites, setFavourites] = useState<Favourite[]>([]);
  const [catalog, setCatalog] = useState<ProviderCatalog[]>([]);
  const [daybreak, setDaybreak] = useState<boolean | undefined>();
  const [accounts, setAccounts] = useState<Accounts | null>(null);
  const [quotas, setQuotas] = useState<Record<string, Usage>>({});
  const [loading, setLoading] = useState(true);
  const [work, setWork] = useState<Work | null>(() => running.get(composer.key) ?? null);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{ profile: KeyedProfile; conflict: HistoryConflict } | null>(null);
  const threadId = composer.scope.kind === 'thread' ? composer.scope.threadId : null;
  const providerId = composer.selection?.providerId;
  const generation = useRef(0);
  const ids = useId();
  const sheet = useSyncExternalStore(sheetChanges, () => window.matchMedia?.(SHEET).matches ?? false);

  // The newest load and the selection it reads for, so one model change does not load twice.
  const newest = useRef<{ controller: Controller; key: string; done: Promise<void> } | null>(null);
  const loadFor = useCallback((key: string) => newest.current?.controller === controller && newest.current.key === key ? newest.current.done : null, [controller]);
  const loadModels = useCallback(() => {
    const request = ++generation.current;
    const load = async () => {
      try {
        const [saved, programme] = await Promise.all([rpc.call('favourites.list', {}), controller.daybreak()]);
        if (request !== generation.current) return;
        await controller.catalog(saved.map(favourite => favourite.providerId), next => {
          if (request !== generation.current) return;
          setFavourites(saved); setDaybreak(programme); setCatalog(next); setLoading(false);
        });
      } catch (cause) { if (request === generation.current) setError(message(cause)); }
      finally { if (request === generation.current) setLoading(false); }
    };
    const done = load();
    newest.current = { controller, key: selectionKey(composer), done };
    return done;
  }, [rpc, controller, composer]);
  const selected = selectionKey(composer);
  useEffect(() => { if (!loadFor(selected)) void loadModels(); }, [loadModels, loadFor, selected]);
  useRealtime('favourites-changed', () => { void loadModels(); });

  const accountGeneration = useRef(0);
  const loadAccounts = useCallback(async () => {
    const request = ++accountGeneration.current;
    if (providerId && antigravityAccountId(providerId) !== null) {
      try {
        const hostId = await controller.hostId();
        const profiles = await rpc.call('antigravityAccounts', { hostId });
        if (request !== accountGeneration.current) return;
        setAccounts({ supported: true, target: 'thread', profiles, currentId: providerId, pendingId: null });
        for (const profile of profiles) void rpc.call('antigravityQuota', { hostId, providerId: profile.id }).then(usage => {
          if (request === accountGeneration.current) setQuotas(previous => ({ ...previous, [profile.id]: usage }));
        }, () => {});
      } catch (cause) { if (request === accountGeneration.current) setError(message(cause)); }
      return;
    }
    if (providerId !== 'claude-code') { setAccounts(null); return; }
    try {
      const value = await rpc.call('accounts', { threadId });
      if (request !== accountGeneration.current) return;
      setAccounts(value);
      for (const profile of value.profiles) {
        const reading = threadId === null || value.target === 'next' ? rpc.call('nextThreadQuota', { profileId: profile.id }) : rpc.call('usage', { threadId, profileId: profile.id, refresh: false });
        const settle = (usage: Usage) => { if (request === accountGeneration.current) setQuotas(previous => ({ ...previous, [profile.id]: usage })); };
        void reading.then(settle, () => settle({ status: 'error', windows: [], message: 'Usage unavailable', observedAt: null }));
      }
    } catch (cause) { if (request === accountGeneration.current) setError(message(cause)); }
  }, [rpc, threadId, providerId, controller]);
  useEffect(() => { void loadAccounts(); }, [loadAccounts, composer.isRunning]);
  useRealtime('profiles-changed', () => { void loadAccounts(); });

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal?.();
    element.focus();
    return () => { element.close?.(); };
  }, []);
  useEffect(() => { if (view === 'search') search.current?.focus(); else dialog.current?.focus(); }, [view]);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // A resize moves the chip and changes the room beside it, so the anchored dialog re-measures both.
  useEffect(() => {
    window.addEventListener('resize', reanchor);
    return () => window.removeEventListener('resize', reanchor);
  }, []);

  // The switcher can close while work runs, so a late failure becomes a toast instead of a lost alert.
  async function run(task: () => Promise<unknown>, status = 'Applying…', accountId: string | null = null) {
    if (running.has(composer.key)) return;
    let finish = () => {};
    const entry: Work = { done: new Promise<void>(resolve => { finish = resolve; }), status, accountId };
    running.set(composer.key, entry); setWork(entry); setError(null);
    try { await task(); }
    catch (cause) { if (mounted.current) setError(message(cause)); else toast.error(message(cause)); }
    finally { running.delete(composer.key); finish(); if (mounted.current) setWork(null); }
  }
  // A switcher reopened while an earlier one's change runs waits for it, then shows its result.
  const adopted = useRef(work);
  useEffect(() => {
    const earlier = adopted.current;
    if (!earlier) return;
    let alive = true;
    void earlier.done.then(() => {
      if (!alive) return;
      adopted.current = null;
      setWork(current => current === earlier ? null : current);
      void loadAccounts(); void loadModels();
    });
    return () => { alive = false; };
  }, [loadAccounts, loadModels]);
  const busy = work !== null;

  const current = { providerId, model: composer.selection?.model, reasoningLevel: composer.selection?.reasoningLevel,
    serviceTier: composer.selection?.serviceTier, daybreak };
  const rows = quickRows(favourites, catalog, current, setup => controller.scopeReason(setup));
  const currentRow = rows.find(row => row.selected);
  const currentFavourite = favourites.find(f => f.id === currentRow?.id);
  const currentModel = modelOf(catalog, providerId, composer.selection?.model);
  const groups = searchGroups(catalog, favourites, query, id => composer.scope.kind === 'thread' && id === providerId);
  const results = groups.flatMap(group => group.results);
  const highlight = Math.max(0, results.findIndex(result => result.id === highlightId));
  // Failures worth a notice in the quick view: the current provider's and those the favourites use.
  const notices = catalog.filter(provider => provider.failure && (provider.providerId === providerId || favourites.some(f => f.providerId === provider.providerId)));
  const chips = accounts?.supported ? accountChips(providerId, accounts) : [];
  const missingId = providerId === 'claude-code' && accounts?.supported && !accounts.pendingId ? missingAccount(accounts) : null;
  const tiers = (currentModel?.supportedServiceTiers ?? []).filter(tier => tier.id !== 'default');
  const singleTier = tiers.length === 1 ? tiers[0] : undefined;
  const activeTier = current.serviceTier ?? 'default';
  const daybreakOption = currentModel?.sessionOptions?.find(option => option.id === 'daybreak' && option.type === 'boolean');

  // A model change also reloads through the effect above, so this joins that load when it started first.
  // Daybreak can change without a model change, and only a new load reads it.
  const applyAndReload = async (setup: Setup) => {
    const before = selectionKey(composer);
    await controller.apply(setup);
    const after = selectionKey(composer);
    await ((before !== after && loadFor(after)) || loadModels());
  };
  const apply = (setup: Setup) => run(() => applyAndReload(setup));
  const chooseAccount = (profile: KeyedProfile, replace = false) => run(async () => {
    setConflict(null);
    if (providerId && antigravityAccountId(providerId) !== null) {
      if (composer.isRunning) throw new Error('Finish or stop the turn before changing Antigravity accounts.');
      const model = composer.selection?.model;
      if (!model) throw new Error('Choose a model before changing accounts.');
      await applyAndReload({ providerId: profile.id, model,
        ...(composer.selection?.reasoningLevel ? { reasoningLevel: composer.selection.reasoningLevel } : {}) });
      return;
    }
    const result = await rpc.call('choose', { threadId, profileId: profile.id, replace });
    if (result.conflict) { setConflict({ profile, conflict: result.conflict }); return; }
    const { currentId } = result;
    await loadAccounts();
    if (currentId !== profile.id && threadId !== null) toast(`${profile.label} from the next turn`);
  }, `Switching to ${profile.label}…`, profile.id);
  const star = (setup: Setup, saved: Favourite | undefined) => run(async () => {
    if (saved) await rpc.call('favourites.remove', { id: saved.id });
    else {
      const live = setup.providerId === providerId && setup.model === composer.selection?.model;
      await rpc.call('favourites.add', { name: '', providerId: setup.providerId, model: setup.model,
        ...(setup.daybreak !== undefined ? { daybreak: setup.daybreak } : {}),
        ...(live && current.reasoningLevel ? { reasoningLevel: current.reasoningLevel } : {}) });
    }
    await loadModels();
  }, 'Saving favourites…');
  // A dimmed favourite says why instead of ignoring the press; touch has no hover title.
  const pick = (row: Row) => { if (row.reason) setError(row.reason); else void apply(row.setup); };
  const efforts = currentModel?.supportedReasoningEfforts.map(e => e.reasoningEffort) ?? [];
  const isAuto = Boolean(currentModel && currentFavourite && currentFavourite.reasoningLevel === undefined
    && (!current.reasoningLevel || current.reasoningLevel === currentModel.defaultReasoningEffort));
  const changeEffort = (direction: -1 | 1) => {
    if (currentModel) {
      const next = stepEffort(efforts, current.reasoningLevel ?? null, direction, currentModel.defaultReasoningEffort);
      if (next) setEffort(next);
    }
  };
  function setEffort(next: Effort | null) {
    if (!currentModel || !providerId) return;
    if (next === null && isAuto) return;
    if (next === null && !currentFavourite && current.reasoningLevel === currentModel.defaultReasoningEffort) return;
    if (next !== null && next === current.reasoningLevel && (!currentFavourite || currentFavourite.reasoningLevel === next)) return;
    const target = next ?? currentModel.defaultReasoningEffort;
    void run(async () => {
      if (target !== current.reasoningLevel) {
        await composer.setSelection({ providerId, model: currentModel.model, reasoningLevel: target });
      }
      if (currentFavourite) setFavourites(await rpc.call('favourites.remember', { id: currentFavourite.id, reasoningLevel: next }));
    });
  }
  const setServiceTier = (tier: string) => {
    if (!currentModel || !providerId || tier === activeTier) return;
    void run(async () => {
      const settled = await composer.setSelection({ providerId, model: currentModel.model, serviceTier: tier });
      if (!settled || (settled.serviceTier ?? 'default') !== tier) {
        throw new Error('BB could not apply this speed. Check the current model before sending.');
      }
      if (currentFavourite) await rpc.call('favourites.remember', { id: currentFavourite.id, serviceTier: tier === 'default' ? null : tier });
    });
  };
  const toggleDaybreak = () => {
    if (!currentModel || !providerId || !daybreakOption || daybreakOption.fixed) return;
    // The programme change keeps the effort and tier already chosen.
    const kept = { ...(current.reasoningLevel ? { reasoningLevel: current.reasoningLevel } : {}), ...(current.serviceTier ? { serviceTier: current.serviceTier } : {}) };
    void run(() => applyAndReload({ providerId, model: currentModel.model, daybreak: !daybreak, ...kept }));
  };
  // Agent Usage owns Antigravity sign-in, so the switcher hands over to it.
  const signIn = () => { onClose(); openUsage(); };
  const openSearch = () => { setView('search'); setHighlightId(null); };
  const closeSearch = () => { setView('quick'); setQuery(''); };

  // Keyboard and letter-key changes land on rows a height-capped dialog may have scrolled out of view.
  const selectedAccount = chips.find(chip => chip.selected)?.profile.id;
  const shownAccount = useRef(selectedAccount);
  useEffect(() => {
    dialog.current?.querySelector('.sw-row[data-highlight], .sw-row[data-selected]')?.scrollIntoView?.({ block: 'nearest' });
  }, [view, highlight, currentRow?.id]);
  useEffect(() => {
    if (shownAccount.current !== undefined && shownAccount.current !== selectedAccount) {
      dialog.current?.querySelector('.sw-account[aria-pressed=true]')?.scrollIntoView?.({ block: 'nearest' });
    }
    shownAccount.current = selectedAccount;
  }, [selectedAccount]);
  useEffect(() => { if (error) dialog.current?.querySelector('.sw-error')?.scrollIntoView?.({ block: 'nearest' }); }, [error]);
  // A control that re-renders away takes focus with it; the open modal keeps it so its keys still work.
  useEffect(() => {
    const element = dialog.current;
    if (element?.open && !element.contains(document.activeElement)) element.focus({ preventScroll: true });
  });

  function keyboard(event: React.KeyboardEvent<HTMLDialogElement>) {
    event.stopPropagation();
    if (event.nativeEvent.isComposing) return;
    const { key } = event;
    if ((event.metaKey || event.ctrlKey) && key.toLowerCase() === 's') {
      event.preventDefault();
      if (view === 'search') { const result = results[highlight]; if (result) void star(result.setup, favourites.find(f => f.slot === result.slot)); }
      else if (currentRow) void star(currentRow.setup, currentFavourite);
      return;
    }
    if (event.altKey && !event.metaKey && !event.ctrlKey && view === 'quick' && (key === 'ArrowUp' || key === 'ArrowDown')) {
      if (currentFavourite) {
        event.preventDefault();
        void run(async () => {
          setFavourites(await rpc.call('favourites.move', { id: currentFavourite.id, direction: key === 'ArrowUp' ? 'up' : 'down' }));
        });
      }
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (key === 'Escape') {
      event.preventDefault();
      if (view === 'search') closeSearch(); else onClose();
      return;
    }
    if (view === 'search') {
      // The highlight, not a focused result, is what Enter uses, so moving it or typing returns focus to the input.
      if (isButton(event.target) && (key === 'ArrowDown' || key === 'ArrowUp' || (key.length === 1 && key !== ' '))) search.current?.focus();
      if (key === 'ArrowDown' || key === 'ArrowUp') {
        event.preventDefault();
        setHighlightId(results[(highlight + (key === 'ArrowDown' ? 1 : results.length - 1)) % Math.max(1, results.length)]?.id ?? null);
      } else if (key === 'Enter' && !isButton(event.target)) {
        event.preventDefault();
        const result = results[highlight];
        if (result) void run(async () => { await applyAndReload(result.setup); closeSearch(); });
      }
      return;
    }
    if (isTyping(event.target)) return;
    // Arrow, digit and letter keys act on the selection, so Enter afterwards closes rather than pressing a stale focused button.
    if ((key.startsWith('Arrow') || (key.length === 1 && key !== ' ')) && isButton(event.target)) dialog.current?.focus({ preventScroll: true });
    if (key === 'Enter') { if (!isButton(event.target)) { event.preventDefault(); onClose(); } }
    else if (key === '/') { event.preventDefault(); openSearch(); }
    else if (key === 'ArrowLeft' || key === 'ArrowRight') { event.preventDefault(); changeEffort(key === 'ArrowLeft' ? -1 : 1); }
    else if (key === 'ArrowUp' || key === 'ArrowDown') {
      event.preventDefault();
      const slotted = rows.filter(row => row.slot !== null && !row.reason);
      const index = slotted.findIndex(row => row.selected);
      const next = index === -1 ? slotted[key === 'ArrowDown' ? 0 : slotted.length - 1]
        : slotted[(index + (key === 'ArrowDown' ? 1 : slotted.length - 1)) % slotted.length];
      if (next) void apply(next.setup);
    } else if (/^[1-9]$/.test(key)) {
      const row = rows.find(candidate => candidate.slot === Number(key));
      if (row) { event.preventDefault(); pick(row); }
    } else if (/^[a-z]$/i.test(key) && chips.length) {
      const chip = chips.find(candidate => candidate.profile.key === key.toUpperCase());
      if (chip) { event.preventDefault(); if (!chip.selected) void chooseAccount(chip.profile); }
    }
  }

  function quickRow(row: Row) {
    const saved = favourites.find(f => f.id === row.id);
    const effortId = `${ids}-effort-${row.id}`, tierId = `${ids}-tier-${row.id}`;
    return <li key={row.id} className="sw-row" data-selected={row.selected || undefined} data-unavailable={row.reason ? true : undefined} aria-busy={row.pending || undefined}>
      {/* The current row is already applied, so pressing it closes instead of re-applying its saved effort. */}
      <button type="button" className="sw-select" aria-current={row.selected || undefined} aria-disabled={Boolean(row.reason) || undefined}
        aria-label={`${row.slot ? `${row.slot}. ` : ''}${row.name}`} aria-describedby={[row.levels.length && effortId, row.tier && tierId].filter(Boolean).join(' ') || undefined} title={row.reason ?? (row.pending ? `Loading ${row.provider} models…` : row.provider)}
        onClick={() => { if (row.selected && !row.reason) onClose(); else pick(row); }}>
        <span className="sw-slot" aria-hidden="true">{row.slot ?? ''}</span>
        <Glyph providerId={row.providerId} />
        <span className="sw-name">{row.name}</span>
      </button>
      {row.tier && <span id={tierId} className="sw-tier">{row.tier}</span>}
      {/* The strip above shows the current model's effort, so its row only describes it. */}
      {row.pending ? <span className="sw-pending" aria-hidden="true" />
        : row.selected && row.effort && row.levels.length ? <span id={effortId} hidden>Effort {row.effort}</span>
        : <Dots id={effortId} levels={row.levels} effort={row.effort} />}
      {saved ? <button type="button" className="sw-star" aria-pressed="true" aria-label={`Unfavourite ${row.name}`} title={`Remove from favourites${row.selected ? ' (⌘S)' : ''}`}
        onClick={() => { void star(row.setup, saved); }}>★</button>
        : row.slot === null && <button type="button" className="sw-keep" aria-label={`Keep ${row.name} as a favourite`} aria-keyshortcuts="Meta+S"
          title="Keep as a favourite (⌘S)" onClick={() => { void star(row.setup, undefined); }}>☆ Keep</button>}
    </li>;
  }
  function searchRow(result: Result, index: number) {
    const saved = favourites.find(f => f.slot === result.slot);
    return <li key={result.id} className="sw-row" data-highlight={index === highlight || undefined}>
      <button type="button" id={`${ids}-${index}`} className="sw-select" aria-label={result.name} onMouseEnter={() => setHighlightId(result.id)}
        onClick={() => { void run(async () => { await applyAndReload(result.setup); closeSearch(); }); }}>
        <span className="sw-slot" aria-hidden="true" /><Glyph providerId={result.setup.providerId} />
        <span className="sw-name">{result.name}</span>
      </button>
      {result.slot !== null && <span className="sw-slot" aria-hidden="true">{result.slot}</span>}
      <button type="button" className="sw-star" aria-pressed={Boolean(saved)} aria-label={`${saved ? 'Unfavourite' : 'Favourite'} ${result.name}`} title={saved ? 'Remove from favourites (⌘S)' : 'Add to favourites (⌘S)'}
        onClick={() => { void star(result.setup, saved); }}>{saved ? '★' : '☆'}</button>
    </li>;
  }

  const daybreakToggle = Boolean(daybreakOption && !daybreakOption.fixed && composer.scope.kind === 'thread');
  const now = !loading && currentModel && (efforts.length > 0 || tiers.length > 0 || daybreakToggle);
  const offset = (group: number) => groups.slice(0, group).reduce((total, g) => total + g.results.length, 0);
  const position = sheet ? null : placement(anchor, { width: window.innerWidth, height: window.innerHeight });
  return <dialog ref={dialog} tabIndex={-1} className="sw-dialog" data-anchored={position ? true : undefined} data-sheet={sheet || undefined} style={position ?? undefined}
    aria-label="Switch model" aria-busy={busy || loading} data-working={busy || undefined} onKeyDown={keyboard}
    onCancel={event => { event.preventDefault(); }}
    onClick={event => {
      const element = event.currentTarget;
      // Close on click, not pointerdown: the rest of a tap on the backdrop would land on the chip and reopen the switcher.
      if (event.target === element) {
        const box = element.getBoundingClientRect();
        if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) onClose();
        return;
      }
      // A mouse click leaves no focus on the button, so Enter afterwards closes as documented.
      if ((event.nativeEvent as PointerEvent).pointerType === 'mouse' && isButton(event.target)) (view === 'search' ? search.current : element)?.focus({ preventScroll: true });
    }}>
    {view === 'quick' ? <>
      {now && <div className="sw-now" role="group" aria-label="Current model settings">
        {efforts.length > 0 && <div className="sw-seg" role="group" aria-label="Effort">
          <button type="button" aria-pressed={isAuto} title={currentModel ? `Default (${currentModel.defaultReasoningEffort})` : 'Default'} onClick={() => setEffort(null)}>auto</button>
          {efforts.map(level => <button type="button" key={level} aria-pressed={!isAuto && current.reasoningLevel === level} onClick={() => setEffort(level)}>{level}</button>)}
        </div>}
        {singleTier && <button type="button" className="sw-pill" aria-pressed={activeTier === singleTier.id}
          onClick={() => setServiceTier(activeTier === singleTier.id ? 'default' : singleTier.id)}>{tierLabel(singleTier.id, currentModel)}</button>}
        {tiers.length > 1 && <div className="sw-seg" role="group" aria-label="Speed">
          {['default', ...tiers.map(tier => tier.id)].map(tier => <button type="button" key={tier}
            aria-pressed={activeTier === tier} onClick={() => setServiceTier(tier)}>{tierLabel(tier, currentModel)}</button>)}
        </div>}
        {daybreakToggle && <button type="button" className="sw-pill" aria-pressed={Boolean(daybreak)} onClick={toggleDaybreak}>Daybreak</button>}
      </div>}
      {loading ? <p role="status" className="sw-empty">Loading…</p> : <ul className="sw-list" aria-label="Favourites">{rows.map(quickRow)}
        {favourites.length === 0 && <li className="sw-row sw-add"><button type="button" className="sw-select" onClick={openSearch}>
          <span className="sw-slot" aria-hidden="true" /><span className="sw-glyph" aria-hidden="true">+</span><span className="sw-name">Add model…</span></button></li>}
      </ul>}
      {notices.map(provider => <Notice key={provider.providerId} provider={provider} onRetry={() => { void loadModels(); }} onSignIn={signIn} />)}
      {chips.length > 0 && <div className="sw-accounts" role="group" aria-label={providerId === 'claude-code' ? 'Claude account' : 'Antigravity account'}>
        {chips.map(chip => <button type="button" key={chip.profile.id} className="sw-account" aria-pressed={chip.selected}
          data-target={work?.accountId === chip.profile.id || undefined} aria-keyshortcuts={chip.profile.key ?? undefined}
          aria-label={`${chip.profile.label}${chip.pending ? ', next turn' : ''}`}
          aria-describedby={`${ids}-quota-${chip.profile.id}`}
          onClick={() => { if (!chip.selected) void chooseAccount(chip.profile); }}>
          <AccountBadge chip={chip} usage={quotas[chip.profile.id]} />
          <span id={`${ids}-quota-${chip.profile.id}`} hidden>{quotas[chip.profile.id] ? ring(quotas[chip.profile.id]).label : 'Checking usage…'}</span>
          <span className="sw-account-name">{chip.profile.label}</span>
          <Quota usage={quotas[chip.profile.id]} />
          {chip.pending && <span className="sw-next">next turn</span>}
        </button>)}
      </div>}
      {missingId && <p role="status" className="sw-missing">
        {accounts?.target === 'next'
          ? `Remembered account “${missingId}” was removed. Choose another account.`
          : `Account “${missingId}” was removed on this machine. Restore its folder to move history before switching.`}
      </p>}
      {providerId === 'claude-code' && accounts && !accounts.supported && <p className="sw-empty" role="status">
        Account choice opens after the first message. New Claude threads start on your remembered account.</p>}
      <button type="button" className="sw-search-row" aria-label="All models" aria-keyshortcuts="/" onClick={openSearch}>
        <Icon name="Search" className="size-4" aria-hidden="true" /><span>All models</span><kbd className="bbp-kbd">/</kbd></button>
    </> : <>
      <div className="sw-search">
        <button type="button" className="sw-back" aria-label="Back to favourites" title="Back (esc)" onClick={closeSearch}>‹</button>
        <input ref={search} role="combobox" aria-expanded="true" aria-autocomplete="list" aria-controls={`${ids}-results`}
          aria-activedescendant={results[highlight] ? `${ids}-${highlight}` : undefined}
          aria-label="Search models" placeholder="Search models" value={query} autoComplete="off" spellCheck={false}
          onChange={event => { setQuery(event.target.value); setHighlightId(null); }} /></div>
      <div className="sw-results" id={`${ids}-results`}>
        {groups.map((group, groupIndex) => <section key={group.providerId} aria-label={group.provider}>
          <h3 className="sw-group">{group.provider}</h3>
          {group.results.length ? <ul className="sw-list">{group.results.map((result, index) => searchRow(result, offset(groupIndex) + index))}</ul>
            : awaitingModels(group.source) ? <p className="sw-empty">Loading…</p>
              : <Notice provider={group.source} onRetry={() => { void loadModels(); }} onSignIn={signIn} />}
        </section>)}
        {!groups.length && <p role="status" className="sw-empty">{catalog.some(awaitingModels) ? 'Loading models…'
          : query.trim() ? `No models match “${query.trim()}”.` : 'No models available.'}</p>}
      </div>
    </>}
    {conflict && <ConflictNotice conflict={conflict.conflict} onCancel={() => setConflict(null)}
      onReplace={() => void chooseAccount(conflict.profile, true)} />}
    {work && <p role="status" className="sw-working">{work.status}</p>}
    {error && <p role="alert" className="sw-error">{error}</p>}
  </dialog>;
}
