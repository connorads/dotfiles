import type { KeyedProfile } from '../../contracts.ts';
import type { Usage } from '../../src/accounts/quota.ts';
import type { Effort, Favourite, Setup } from '../../src/models/contract.ts';
import { availability, matches } from '../../src/models/favourites.ts';
import { groupLabel } from '../../src/accounts/usage/format.ts';
import { antigravityAccountId } from '../../src/accounts/antigravity-account.ts';

export type CatalogModel = {
  model: string;
  displayName?: string | null;
  defaultReasoningEffort: Effort;
  supportedReasoningEfforts: readonly { reasoningEffort: Effort }[];
  supportedServiceTiers?: readonly { id: string; label?: string | null }[] | null;
  sessionOptions?: readonly { id: string; type: string; value: string | boolean; fixed?: boolean }[];
};
export type LoadFailure = { code: string; detail: string | null };
// `models` holds the last list the provider gave, so a loading or failed provider can still offer them.
// `error` is set only when a failure leaves no models to offer.
export type ProviderCatalog = { providerId: string; providerName: string; models: readonly CatalogModel[]; error: string | null;
  status: 'loading' | 'ready' | 'failed'; failure: LoadFailure | null };

const FAILURES: Record<string, (name: string) => string> = {
  auth_required: name => `${name} says it’s signed out. Sign in, or retry if your connection dropped.`,
  timeout: name => `${name} didn’t respond in time.`,
  missing_executable: name => `${name} isn’t installed on this machine.`,
  provider_unavailable: name => `${name} isn’t available on this machine.`,
};
export function failureText(providerName: string, failure: LoadFailure, kept: boolean): string {
  const text = (FAILURES[failure.code] ?? (name => `Couldn’t load ${name} models.`))(providerName);
  return kept ? `${text} Showing the models it listed earlier.` : text;
}
export const awaitingModels = (provider: ProviderCatalog) => provider.status === 'loading' && !provider.models.length;
export type Current = { providerId: string | undefined; model: string | undefined; reasoningLevel: string | null | undefined;
  serviceTier: string | null | undefined; daybreak: boolean | undefined };

export const isGo = (providerId: string | undefined, model: string | undefined) => providerId === 'acp-opencode' && Boolean(model?.startsWith('opencode-go/'));

// The harness name, refined for OpenCode, whose one provider fronts several subscriptions.
export function providerLabel(catalog: readonly ProviderCatalog[], providerId: string, model: string): string {
  if (providerId === 'acp-opencode') {
    if (isGo(providerId, model)) return 'OpenCode Go';
    if (model.startsWith('opencode/')) return model.endsWith('-free') ? 'OpenCode Free' : 'OpenCode';
  }
  return catalog.find(p => p.providerId === providerId)?.providerName ?? providerId;
}

export function modelOf(catalog: readonly ProviderCatalog[], providerId: string | undefined, model: string | undefined) {
  return catalog.find(p => p.providerId === providerId)?.models.find(m => m.model === model);
}

export function tierLabel(id: string, model: CatalogModel | undefined): string {
  return model?.supportedServiceTiers?.find(tier => tier.id === id)?.label || id.charAt(0).toUpperCase() + id.slice(1);
}

export function displayName(catalog: readonly ProviderCatalog[], setup: Setup): string {
  return `${modelOf(catalog, setup.providerId, setup.model)?.displayName ?? setup.model}${setup.daybreak ? ' · Daybreak' : ''}`;
}

export type Row = {
  id: string; setup: Setup; slot: number | null; name: string; providerId: string; provider: string;
  levels: Effort[]; effort: Effort | null; selected: boolean; reason: string | null; pending: boolean;
  /** The saved speed that picking this row applies, or null when it applies the default or the row is already current. */
  tier: string | null;
};

// Favourites in slot order; the current model leads when it is not a favourite, so ⌘S can keep it.
export function quickRows(favourites: readonly Favourite[], catalog: readonly ProviderCatalog[], current: Current,
  scopeReason: (setup: Setup) => string | null): Row[] {
  const selection = current.providerId && current.model ? { providerId: current.providerId, model: current.model } : null;
  const levelsOf = (setup: Setup) => modelOf(catalog, setup.providerId, setup.model)?.supportedReasoningEfforts.map(e => e.reasoningEffort) ?? [];
  const rows: Row[] = [...favourites].sort((a, b) => a.slot - b.slot).map(favourite => {
    const selected = matches(favourite, selection as never, current.daybreak);
    const provider = catalog.find(p => p.providerId === favourite.providerId);
    const pending = provider !== undefined && awaitingModels(provider);
    const model = modelOf(catalog, favourite.providerId, favourite.model);
    const tier = selected ? undefined : model?.supportedServiceTiers?.find(option => option.id !== 'default' && option.id === favourite.serviceTier);
    return { id: favourite.id, setup: favourite, slot: favourite.slot, name: displayName(catalog, favourite),
      providerId: favourite.providerId, provider: providerLabel(catalog, favourite.providerId, favourite.model),
      levels: levelsOf(favourite), effort: selected ? current.reasoningLevel ?? null : favourite.reasoningLevel ?? null, selected, pending,
      tier: tier ? tierLabel(tier.id, model) : null,
      reason: !provider ? 'Provider unavailable on this machine'
        : scopeReason(favourite) ?? (pending ? null : availability(favourite, { available: true, error: provider.error, models: provider.models })) };
  });
  if (selection && !rows.some(row => row.selected)) {
    const setup: Setup = { ...selection, ...(current.daybreak ? { daybreak: true } : {}) };
    rows.unshift({ id: 'current', setup, slot: null, name: displayName(catalog, setup), providerId: selection.providerId,
      provider: providerLabel(catalog, selection.providerId, selection.model), levels: levelsOf(setup),
      effort: current.reasoningLevel ?? null, selected: true, reason: null, pending: false, tier: null });
  }
  return rows;
}

function savedSlot(favourites: readonly Favourite[], providerId: string, model: string, daybreak: boolean): number | null {
  for (const f of favourites) if (f.providerId === providerId && f.model === model && (f.daybreak ?? false) === daybreak) return f.slot;
  return null;
}

export type Result = { id: string; setup: Setup; name: string; slot: number | null };
export type Group = { providerId: string; provider: string; source: ProviderCatalog; results: Result[] };

// Search matches model, provider and route names. A provider still loading its first list shows as loading
// unless the search names something else; a failed catalogue shows only when its provider is searched for.
// A standard result states Daybreak off only where BB can apply it: a thread already on that provider.
export function searchGroups(catalog: readonly ProviderCatalog[], favourites: readonly Favourite[], query: string, applyOff: (providerId: string) => boolean): Group[] {
  const search = query.trim().toLowerCase();
  return catalog.flatMap((provider): Group[] => {
    if (!provider.models.length) {
      const named = Boolean(search) && provider.providerName.toLowerCase().includes(search);
      const shown = awaitingModels(provider) ? !search || named : provider.error !== null && named;
      return shown ? [{ providerId: provider.providerId, provider: provider.providerName, source: provider, results: [] }] : [];
    }
    const results = provider.models.flatMap(model => {
      const option = model.sessionOptions?.find(o => o.id === 'daybreak' && o.type === 'boolean');
      const programmes = option ? (option.fixed ? [option.value === true] : [false, true]) : [false];
      return programmes.map(programme => {
        const setup: Setup = { providerId: provider.providerId, model: model.model, ...(option && (programme || applyOff(provider.providerId)) ? { daybreak: programme } : {}) };
        return { id: `${provider.providerId}:${model.model}:${programme}`, setup, name: displayName(catalog, setup),
          slot: savedSlot(favourites, setup.providerId, setup.model, programme) };
      });
    }).filter(result => `${result.name} ${result.setup.model} ${provider.providerName} ${providerLabel(catalog, provider.providerId, result.setup.model)}`
      .toLowerCase().includes(search));
    return results.length ? [{ providerId: provider.providerId, provider: provider.providerName, source: provider, results }] : [];
  });
}

// Effort steps from the model's lightest to heaviest level; it never steps off either end.
export function stepEffort(levels: readonly Effort[], current: Effort | null, direction: -1 | 1, fallback: Effort): Effort | null {
  if (!levels.length) return null;
  const index = levels.indexOf(current ?? fallback);
  const next = levels[Math.max(0, Math.min(levels.length - 1, (index === -1 ? levels.indexOf(fallback) : index) + direction))];
  return next ?? null;
}

// Opens on the side of the chip with more room, inside the window.
export function placement(anchor: { top: number; bottom: number; left: number } | null, viewport: { width: number; height: number }, width = 420, gap = 8) {
  if (!anchor) return null;
  const left = Math.max(12, Math.min(anchor.left, viewport.width - width - 12));
  // The dialog scrolls inside the room on its side, so its last rows never sit past the window edge.
  const cap = (room: number) => Math.min(560, Math.floor(viewport.height * 0.8), room - 12);
  return anchor.top > viewport.height - anchor.bottom ? { left, bottom: viewport.height - anchor.top + gap, maxHeight: cap(anchor.top - gap) }
    : { left, top: anchor.bottom + gap, maxHeight: cap(viewport.height - anchor.bottom - gap) };
}

type QuotaWindow = Usage['windows'][number];
function shortWindow(window: QuotaWindow): string {
  if (window.id === 'five_hour') return '5h';
  if (window.id === 'seven_day') return 'week';
  if (window.id.startsWith('seven_day_')) {
    const model = window.id.slice('seven_day_'.length).replaceAll('_', ' ');
    return model.charAt(0).toUpperCase() + model.slice(1);
  }
  const { group, period } = groupLabel(window.label);
  return period === null ? group : `${group} ${period}`;
}
const PERIODS: Record<string, string> = { '5-hour': '5h', Weekly: 'week' };
const elapsed = (window: QuotaWindow, now: Date) => window.resetsAt !== null && new Date(window.resetsAt) <= now;
/** The windows that can stop work now: not paid credit, and not a reading from before its own reset. */
function liveWindows(usage: Usage, now: Date): QuotaWindow[] {
  return usage.windows.filter(window => !elapsed(window, now)
    && (window.cost === null || window.id === 'five_hour' || window.id.startsWith('seven_day')));
}
/** The fullest window, which the ring's fill shows without a figure. */
export function tightest(usage: Usage | undefined, now = new Date()): { label: string; figure: string } | null {
  const windows = usage?.status === 'ok' ? liveWindows(usage, now) : [];
  if (!windows.length) return null;
  const window = windows.reduce((fullest, next) => next.usedPercent > fullest.usedPercent ? next : fullest);
  // Several accounts share the row, so a model group is left to the tooltip and its period stays readable.
  const { period } = groupLabel(window.label);
  return { label: period === null ? shortWindow(window) : PERIODS[period] ?? period, figure: `${Math.round(window.usedPercent)}%` };
}

export type Tone = 'normal' | 'warning' | 'critical' | 'unknown';
export function ring(usage: Usage | undefined, now = new Date()): { percent: number | null; tone: Tone; label: string } {
  if (!usage || usage.status !== 'ok' || !usage.windows.length) return { percent: null, tone: 'unknown', label: usage?.message ?? 'Usage unavailable' };
  const windows = liveWindows(usage, now);
  if (!windows.length) return { percent: null, tone: 'unknown',
    label: usage.windows.some(window => elapsed(window, now)) ? 'Reset since last check' : 'No limits reported' };
  const percent = Math.max(...windows.map(w => w.usedPercent));
  const tone = percent >= 90 ? 'critical' : percent >= 70 ? 'warning' : 'normal';
  const label = windows.map(w => `${shortWindow(w)} ${Math.round(w.usedPercent)}%`).join(' · ');
  return { percent, tone, label };
}

export type AccountChip = { profile: KeyedProfile; selected: boolean; pending: boolean };
export function missingAccount(accounts: { profiles: readonly KeyedProfile[]; currentId: string } | null): string | null {
  if (!accounts) return null;
  return accounts.profiles.some(profile => profile.id === accounts.currentId) ? null : accounts.currentId;
}
// The account row appears when more than one account exists, or when the current binding is missing and needs switching away.
export function accountChips(providerId: string | undefined, accounts: { profiles: readonly KeyedProfile[]; currentId: string; pendingId: string | null } | null): AccountChip[] {
  if ((providerId !== 'claude-code' && (providerId === undefined || antigravityAccountId(providerId) === null)) || !accounts) return [];
  if (accounts.profiles.length < 2 && missingAccount(accounts) === null) return [];
  const shown = accounts.pendingId ?? accounts.currentId;
  return accounts.profiles.map(profile => ({ profile, selected: profile.id === shown, pending: profile.id === accounts.pendingId }));
}
