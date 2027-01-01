import type { PluginBrowserBbSdk, PluginComposerApi } from '@get-bb/plugin-sdk/app';
import { effortSchema, type Favourite, type Setup } from '../../src/models/contract.ts';
import { selectionChanged } from './store.ts';
import { availability, matches, planSelection } from '../../src/models/favourites.ts';
import { failureText, type LoadFailure, type ProviderCatalog } from './view.ts';

// The last catalogue each machine scope gave, kept while BB stays open, so a reopened switcher shows models at once.
type Remembered = { providers: { id: string; name: string }[]; entries: Map<string, ProviderCatalog> };
const remembered = new Map<string, Remembered>();

export function createController(composer: PluginComposerApi, sdk: PluginBrowserBbSdk, rpc: {
  call(method: 'favourites.list', input: Record<string, never>): Promise<Favourite[]>;
}, assertCurrent: () => void = () => {}) {
  let busy = false;
  async function scope() {
    if (composer.scope.kind === 'queued-message') throw new Error('Use the main chat input to switch favourites.');
    if (composer.scope.kind === 'thread') {
      const thread = await sdk.threads.get({ threadId: composer.scope.threadId });
      if (!thread.environmentId) throw new Error('This chat has no environment.');
      return { environmentId: thread.environmentId };
    }
    const environment = composer.selection?.environment;
    if (environment?.type === 'reuse') return { environmentId: environment.environmentId };
    if (environment?.type === 'host' && environment.hostId) return { hostId: environment.hostId };
    if (environment?.type === 'provider' && environment.machine?.type === 'existing') return { hostId: environment.machine.hostId };
    throw new Error('Choose a machine before switching favourites.');
  }
  async function executionOptions(providerId?: string) {
    const options = await sdk.system.executionOptions({ ...await scope(), providerId });
    return { ...options, models: options.models.map(model => ({ ...model,
      defaultReasoningEffort: effortSchema.parse(model.defaultReasoningEffort),
      supportedReasoningEfforts: model.supportedReasoningEfforts.map(effort => ({ ...effort, reasoningEffort: effortSchema.parse(effort.reasoningEffort) })),
    })) };
  }
  function scopeReason(favourite: Setup): string | null {
    if (favourite.daybreak !== undefined && composer.scope.kind !== 'thread') return 'Daybreak favourites are available after starting a thread';
    if (favourite.daybreak !== undefined && composer.selection?.providerId !== favourite.providerId) return 'Switch to Codex before choosing its Daybreak setting';
    return null;
  }
  async function daybreak(): Promise<boolean | undefined> {
    if (composer.scope.kind !== 'thread' || composer.selection?.providerId !== 'codex') return undefined;
    const timeline = await sdk.threads.timeline({ threadId: composer.scope.threadId, segmentLimit: '1', deferContent: 'true' });
    const option = timeline.sessionOptions?.find(option => option.id === 'daybreak');
    return option?.type === 'boolean' ? option.pendingValue ?? option.value : undefined;
  }
  async function statuses(list: Favourite[]) {
    const providers = [...new Set(list.map(f => f.providerId))];
    const catalogs = await Promise.all(providers.map(async providerId => {
      try {
        const options = await executionOptions(providerId);
        return { providerId, available: options.providers.some(p => p.id === providerId && p.available),
          error: options.modelLoadError?.detail ?? (options.modelLoadError ? 'Could not load this provider’s models' : null),
          models: options.models,
        };
      } catch (error) {
        return { providerId, available: false, error: error instanceof Error ? error.message : 'Could not load models', models: [] };
      }
    }));
    return new Map(list.map(favourite => {
      const catalog = catalogs.find(c => c.providerId === favourite.providerId);
      return [favourite.id, catalog ? scopeReason(favourite) ?? availability(favourite, catalog) : 'Could not load models'];
    }));
  }
  async function exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (busy) throw new Error('A favourite is already being applied.');
    busy = true;
    try { return await work(); } finally { busy = false; }
  }
  async function applyChecked(favourite: Setup) {
    if (composer.scope.kind !== 'thread' && composer.scope.kind !== 'new-thread') throw new Error('Use the main chat input to switch models.');
    const scopeError = scopeReason(favourite);
    if (scopeError) throw new Error(scopeError);
    const options = await executionOptions(favourite.providerId);
    const reason = availability(favourite, {
      available: options.providers.some(p => p.id === favourite.providerId && p.available),
      error: options.modelLoadError?.detail ?? null, models: options.models,
    });
    if (reason) throw new Error(reason);
    const model = options.models.find(m => m.model === favourite.model);
    if (!model) throw new Error('Model unavailable on this machine.');
    const plan = planSelection(favourite, model);
    const supportsTier = options.providers.find(p => p.id === favourite.providerId)?.capabilities.supportsServiceTier;
    const serviceTier = supportsTier ? plan.serviceTier ?? 'default' : undefined;
    const requested = { ...plan, ...(serviceTier ? { serviceTier } : {}) };
    assertCurrent();
    const programme = favourite.daybreak ?? (model.sessionOptions?.some(option => option.id === 'daybreak') ? false : undefined);
    if (programme !== undefined && composer.scope.kind === 'thread' && composer.selection?.providerId === favourite.providerId) {
      await sdk.threads.update({ threadId: composer.scope.threadId, model: plan.model,
        reasoningLevel: plan.reasoningLevel, sessionOptions: { daybreak: programme } });
      if (await daybreak() !== programme) throw new Error('BB could not apply the Daybreak setting. Check the native model picker.');
    }
    const settled = await composer.setSelection(requested);
    if (!settled || !matches(requested, settled) || settled.reasoningLevel !== plan.reasoningLevel || (serviceTier !== undefined && settled.serviceTier !== serviceTier)) {
      throw new Error('BB could not apply this selection. Check the current model before sending.');
    }
    selectionChanged(composer.key);
  }
  return {
    statuses, scopeReason, daybreak,
    async hostId() {
      const target = await scope();
      if (target.hostId) return target.hostId;
      if (target.environmentId) return (await sdk.environments.get({ environmentId: target.environmentId })).hostId;
      throw new Error('Choose a machine before choosing an account.');
    },
    async models(providerId: string) {
      return (await executionOptions(providerId)).models;
    },
    // Every provider loads at once and `publish` reports each as it settles, so one slow provider holds back only itself.
    // `seeds` are providers to start before BB lists them, such as those the favourites use.
    async catalog(seeds: readonly string[], publish: (catalog: ProviderCatalog[]) => void): Promise<void> {
      const key = JSON.stringify(await scope());
      const memory = remembered.get(key) ?? { providers: [], entries: new Map<string, ProviderCatalog>() };
      remembered.set(key, memory);
      let listed: { id: string; name: string }[] | null = null;
      const entries = new Map<string, ProviderCatalog>();
      const nameOf = (id: string) => (listed ?? memory.providers).find(p => p.id === id)?.name ?? memory.entries.get(id)?.providerName ?? id;
      const emit = () => publish(listed ? listed.flatMap(p => entries.get(p.id) ?? []) : [...entries.values()]);
      const settle = (entry: ProviderCatalog) => { entries.set(entry.providerId, entry); memory.entries.set(entry.providerId, entry); emit(); };
      const load = async (providerId: string): Promise<void> => {
        const kept = memory.entries.get(providerId);
        entries.set(providerId, { providerId, providerName: nameOf(providerId), models: kept?.models ?? [], error: kept?.error ?? null,
          failure: kept?.failure ?? null, status: 'loading' });
        let failure: LoadFailure | null;
        let models = kept?.models ?? [];
        try {
          const options = await executionOptions(providerId);
          if (!listed) {
            listed = options.providers.filter(p => p.available).map(p => ({ id: p.id, name: p.displayName }));
            memory.providers = listed;
            for (const provider of listed) if (!entries.has(provider.id)) start(provider.id);
          }
          const error = options.modelLoadError;
          failure = error ? { code: error.code, detail: error.detail } : null;
          if (!error) models = options.models;
        } catch (cause) {
          failure = { code: 'failed', detail: cause instanceof Error ? cause.message : null };
        }
        const providerName = nameOf(providerId);
        settle({ providerId, providerName, models, failure, status: failure ? 'failed' : 'ready',
          error: failure && !models.length ? failureText(providerName, failure, false) : null });
      };
      const loads: Promise<void>[] = [];
      const start = (providerId: string) => { loads.push(load(providerId)); };
      for (const id of new Set([composer.selection?.providerId, ...seeds, ...memory.providers.map(p => p.id)])) if (id) start(id);
      emit();
      // A load can start more loads once BB lists its providers, so this waits for those as well.
      for (let index = 0; index < loads.length; index++) await loads[index];
    },
    apply(favourite: Setup) {
      return exclusive(() => applyChecked(favourite));
    },
    select(slot: number) {
      return exclusive(async () => {
        const favourite = (await rpc.call('favourites.list', {})).find(f => f.slot === slot);
        if (!favourite) throw new Error(`Favourite ${slot} is empty. Save a selection in the favourites menu.`);
        await applyChecked(favourite);
        composer.focus();
      });
    },
  };
}
export type Controller = ReturnType<typeof createController>;
