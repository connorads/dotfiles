import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { experimental_Icon as Icon, definePluginApp, experimental_useAppPanel, useComposer, useRpc, useSdk, type PluginBrowserBbSdk } from '@get-bb/plugin-sdk/app';
import { ContextInspectorView } from './view';
import { targetKey, type ObservationState, type Target } from './observation';
import { rpcContract, type OwnerResult } from './contracts';
import { mountNativeContextDetails } from './native-popup';
import { registerThreadHeaderChip } from '../chip/header.ts';
import { ConnectedContextPanel } from './src/connected-panel';
import { FixturePage } from './src/fixture-page';
import { NativePanel, useNativeReport } from './src/native-panel';
import { readObservation, useThreadChanges } from './src/observe';
import { contextTabOpener, openPanels, registerContextTab } from './src/panel-tab';
import { settleWithin } from './src/settle';
import { TraceChip } from './src/trace-chip';
import './app.css';

const popupId = 'context';
const composerBindings = new Map<HTMLElement, { threadId: string; open: () => void }>();

/** An invisible anchor binds native meter placement to its actual composer. */
export function NativeContextAnchor() {
  const composer = useComposer();
  const openTab = contextTabOpener(experimental_useAppPanel());
  const show = useRef(openTab);
  useEffect(() => { show.current = openTab; });
  const anchor = useRef<HTMLSpanElement>(null);
  const threadId = composer.scope.kind === 'thread' ? composer.scope.threadId : null;
  useEffect(() => {
    const element = anchor.current;
    if (!element || !threadId) return;
    composerBindings.set(element, { threadId, open: () => {
      // With the panel already open, the popup would only repeat it.
      if (openPanels.has(threadId) && show.current?.()) return;
      composer.experimental_openPopup(popupId);
    } });
    return () => { composerBindings.delete(element); };
  }, [composer, threadId]);
  return <span ref={anchor} data-ci-native-anchor="" hidden />;
}

function nativeBinding(trigger: HTMLElement) {
  const shell = trigger.closest('[data-promptbox-shell]');
  if (!shell) return null;
  const matches = [...composerBindings].filter(([anchor]) => shell.contains(anchor));
  if (matches.length !== 1) return null;
  const binding = matches[0][1];
  // The action callback receives a thread ID. Ambiguous duplicate panes stay undecorated.
  return [...composerBindings.values()].filter(value => value.threadId === binding.threadId).length === 1 ? binding : null;
}

type InventoryRow = { pluginId: string; enabled: boolean; kind: string; id: string; label: string };
type Inventory = { rows: InventoryRow[]; truncated: boolean };
type Settings = { value?: boolean; error?: string };
type Data = { providerId: string; target: Target; state: ObservationState; owner: OwnerResult; settings: Settings; inventory: Inventory | null; inventoryError?: string };

/** Metadata only. Never retain capability bodies, descriptions or setting dumps. */
export function inventoryRows(plugins: Awaited<ReturnType<PluginBrowserBbSdk['plugins']['list']>>): Inventory {
  const rows: InventoryRow[] = [];
  let count = 0;
  for (const plugin of plugins.plugins) for (const capability of plugin.capabilities) {
    if (capability.kind !== 'agent-tool' && capability.kind !== 'skill') continue;
    count++;
    if (rows.length < 200) rows.push({ pluginId: plugin.id.slice(0, 160), enabled: plugin.enabled,
      kind: capability.kind, id: capability.id.slice(0, 160), label: capability.label.slice(0, 160) });
  }
  return { rows, truncated: count > rows.length };
}

function exportPatch(patch: string) {
  const url = URL.createObjectURL(new Blob([patch], { type: 'text/x-diff;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url; link.download = 'context-inspector-private.patch'; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function PopupNative({ threadId, revision }: { threadId: string; revision: number }) { return <NativePanel native={useNativeReport(threadId, revision)} />; }

export function InspectorPopup() {
  const popupRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const popup = popupRef.current;
    const host = popup?.closest<HTMLElement>('[data-promptbox-typeahead-menu]');
    if (!popup || !host) return;
    const viewport = window.visualViewport;
    const resize = () => {
      const style = getComputedStyle(host);
      const height = viewport?.height ?? window.innerHeight;
      const available = style.position === 'absolute' && style.bottom !== 'auto'
        ? host.getBoundingClientRect().bottom - (viewport?.offsetTop ?? 0) - 12 : height * .76;
      popup.style.setProperty('--ci-max-height', `${Math.max(0, Math.min(height * .76, available))}px`);
    };
    const observer = new ResizeObserver(resize);
    observer.observe(host);
    window.addEventListener('resize', resize);
    viewport?.addEventListener('resize', resize);
    viewport?.addEventListener('scroll', resize);
    resize();
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', resize);
      viewport?.removeEventListener('resize', resize);
      viewport?.removeEventListener('scroll', resize);
    };
  }, []);
  const composer = useComposer();
  const sdk = useSdk();
  const rpc = useRpc<typeof rpcContract>();
  const threadId = composer.scope.kind === 'thread' ? composer.scope.threadId : null;
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ threadId: string; revision: number; data?: Data; error?: string } | null>(null);
  useEffect(() => {
    if (!threadId) return;
    const selectedThreadId = threadId;
    const abort = new AbortController();
    let active = true;
    async function read() {
      const thread = await settleWithin(sdk.threads.get({ threadId: selectedThreadId, signal: abort.signal }));
      const environment = thread.environmentId ? await settleWithin(sdk.environments.get({ environmentId: thread.environmentId, signal: abort.signal })) : null;
      const [observed, owner, settings, inventory] = await Promise.allSettled([
        readObservation(sdk, { threadId: thread.id, hostId: environment?.hostId ?? 'Unknown', providerId: thread.providerId }, abort.signal),
        settleWithin(rpc.call('owner', { threadId: thread.id })),
        settleWithin(sdk.plugins.getSettings({ pluginId: 'bb-guide', signal: abort.signal })),
        settleWithin(sdk.plugins.list({ signal: abort.signal }).then(inventoryRows)),
      ]);
      if (!active) return;
      if (observed.status === 'rejected') throw observed.reason;
      let saved: Settings = { error: 'BB Guide introduction schema is unavailable.' };
      if (settings.status === 'fulfilled' && settings.value.schema.introduction?.type === 'boolean') {
        const value = settings.value.values.introduction;
        saved = typeof value === 'boolean' ? { value } : { error: 'Saved introduction value is unavailable.' };
      }
      setResult({ threadId: thread.id, revision, data: {
        providerId: thread.providerId, target: observed.value.target, state: observed.value.state,
        owner: owner.status === 'fulfilled' ? owner.value : { kind: 'unavailable', reason: 'Owner read failed.' },
        settings: saved,
        inventory: inventory.status === 'fulfilled' ? inventory.value : null,
        ...(inventory.status === 'rejected' ? { inventoryError: 'Current inventory read failed.' } : {}),
      } });
    }
    void read().catch(() => { if (active) setResult({ threadId, revision, error: 'Selected thread read failed.' }); });
    return () => { active = false; abort.abort(); };
  }, [threadId, sdk, rpc, revision]);
  // Live updates re-read the counts alone. The inventory, owner and settings wait for Refresh.
  const follow = useCallback(async () => {
    const shown = result?.data;
    if (!shown || result.revision !== revision) return;
    const { target, state, complete } = await readObservation(sdk, { ...shown.target, providerId: shown.providerId });
    // One failed update is no reason to drop the counts on screen.
    if (!complete) return;
    setResult(previous => previous === result ? { ...previous, data: { ...shown, target, state } } : previous);
  }, [result, revision, sdk]);
  useThreadChanges(sdk, threadId, follow);
  const openTab = contextTabOpener(experimental_useAppPanel());
  const panelOpen = useSyncExternalStore(listener => openPanels.subscribe(listener), () => openPanels.has(threadId));
  // Refresh keeps the shown result, and with it the tab, draft and filter, until the new read settles.
  const current = result?.threadId === threadId ? result : null;
  const refreshing = current !== null && current.revision !== revision;
  const data = current?.data;
  const controls = <>{refreshing && <span className="ci-refreshing" role="status">Refreshing</span>}<button className="ci-icon-button" type="button" aria-label="Refresh recorded data" title="Refresh recorded data" onClick={() => setRevision(value => value + 1)}><Icon name="RefreshCw" /></button><button className="ci-icon-button" type="button" aria-label="Close" title="Close" onClick={() => composer.experimental_closePopup()}><Icon name="X" /></button></>;
  return <div className="ci-popup" ref={popupRef} aria-busy={refreshing || undefined}>
    {!data && <header className="ci-loading-header"><strong>Context inspector</strong><span className="ci-spacer" />{controls}</header>}
    {!threadId ? <p>Select an existing thread.</p> : current?.error ? <p role="alert">{current.error}</p> : !data ? <p role="status">Loading selected thread.</p> : <>
      <ContextInspectorView providerId={data.providerId} panelOpen={panelOpen} onOpenPanel={openTab ? () => { if (openTab()) composer.experimental_closePopup(); } : undefined} target={data.target} state={data.state} ownerText={data.owner.kind === 'available' ? data.owner.text : ''}
        ownerUnavailable={data.owner.kind === 'unavailable' ? data.owner.reason : data.settings.error}
        savedIntroduction={data.settings.value} onExportPatch={exportPatch} inventory={data.inventory} inventoryError={data.inventoryError}
        controls={controls} native={<PopupNative key={targetKey(data.target)} threadId={data.target.threadId} revision={revision} />} />
    </>}
  </div>;
}

export default definePluginApp(app => {
  registerContextTab(app, ConnectedContextPanel);
  registerThreadHeaderChip(app, { id: 'trace-recording', title: 'Trace recording', component: TraceChip });
  app.composer.customize({ id: 'inspector', scopes: ['thread'],
    actions: [{ id: 'native-context-anchor', component: NativeContextAnchor }],
    experimental_popups: [{ id: popupId, label: 'Context inspector', component: InspectorPopup }],
    plusMenu: [{ id: 'open', label: 'Inspect context', run: ({ composer }) => {
      const { scope } = composer;
      const matches = scope.kind === 'thread' ? [...composerBindings.values()].filter(value => value.threadId === scope.threadId) : [];
      if (matches.length === 1) matches[0].open(); else composer.experimental_openPopup(popupId);
    } }],
  });
  app.contentScripts.register({ id: 'native-context-details', mount: () => mountNativeContextDetails({ document,
    resolveThread: trigger => nativeBinding(trigger)?.threadId ?? null,
    onInspect: threadId => {
      const matches = [...composerBindings.values()].filter(value => value.threadId === threadId);
      if (matches.length === 1) matches[0].open();
    },
  }) });
  app.slots.navPanel({ id: 'fixtures', title: 'Context inspector fixtures', icon: 'Search', path: 'fixtures', component: FixturePage });
});
