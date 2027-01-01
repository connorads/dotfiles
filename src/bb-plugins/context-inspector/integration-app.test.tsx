// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent } from '@testing-library/react';
import { loadPluginApp, renderSlot } from '@get-bb/plugin-sdk/testing/app';
import { InspectorPopup } from './app';
import { createFakeSdk } from '@get-bb/plugin-sdk/testing';

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function deferred<T>() {
  let resolve: (value: T) => void = () => { throw new Error('Not initialised'); };
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
let sessionEvent: { type: string; data: object } | null = null;
afterEach(() => { sessionEvent = null; });
const usage = (usedTokens: number) => ({ usage: { usedTokens, modelContextWindow: 1000, estimated: false } });
let changed: () => void = () => {};
function setup(firstContext?: Promise<ReturnType<typeof usage>>, anchored = false, hangInventory = false) {
  let contextReads = 0;
  const { sdk } = createFakeSdk({ pluginId: 'context-inspector', overrides: {
      threads: { get: ({ threadId }) => ({ id: threadId, environmentId: 'environment-synthetic' }), events: { list: ({ types }) => types?.[0] === 'thread/identity' && sessionEvent ? [sessionEvent] : [] },
        context: ({ threadId }) => {
          contextReads++;
          return threadId === 'thread-first' && firstContext && contextReads === 1 ? firstContext : usage(222);
        } },
      environments: { get: () => ({ hostId: 'host-synthetic' }) },
      plugins: { list: async () => hangInventory ? new Promise<never>(() => {}) : ({ plugins: [{ id: 'synthetic-owner', enabled: true, capabilities: [
        { kind: 'agent-tool', id: 'synthetic-tool', label: 'Synthetic tool', detail: 'Do not display this body.' },
        { kind: 'skill', id: 'synthetic-skill', label: 'Synthetic skill', detail: null },
      ] }] }), getSettings: () => ({ schema: { introduction: { type: 'boolean' } }, values: { introduction: true } }) },
    },
  });
  return renderSlot({ component: anchored ? () => <div data-promptbox-typeahead-menu="" style={{ position: 'absolute', bottom: 200 }}><InspectorPopup /></div> : InspectorPopup }, {}, {
    composer: { scope: { kind: 'thread', threadId: 'thread-first', projectId: 'proj-synthetic', environmentId: null }, text: 'Synthetic draft' },
    rpc: { owner: () => ({ kind: 'unavailable', reason: 'Synthetic remote owner unavailable.' }), native: () => ({ providerId: 'codex', tracingEnabled: false, report: { kind: 'unavailable', reason: 'No trace recorded.' } }) },
    sdk: {
      // The popup follows its thread, so it needs a subscription to hold.
      subscribe: ({ callback }) => { changed = () => { Reflect.apply(callback, undefined, []); }; return () => { changed = () => {}; }; },
      threads: { get: args => sdk.threads.get(args), context: args => sdk.threads.context(args), events: { list: args => sdk.threads.events.list(args) } },
      environments: { get: args => sdk.environments.get(args) },
      plugins: { list: args => sdk.plugins.list(args), getSettings: args => sdk.plugins.getSettings(args) },
    },
  });
}
test('late context response from another target never replaces the selected thread', async () => {
  const pending = deferred<ReturnType<typeof usage>>();
  const slot = setup(pending.promise);
  await slot.setComposerScope({ kind: 'thread', threadId: 'thread-second', projectId: 'proj-synthetic', environmentId: null });
  await slot.findByText('thread-second');
  await slot.findByText(/222 \/ 1,000 tokens/);
  await act(async () => { pending.resolve(usage(111)); await pending.promise; });
  expect(slot.queryByText(/111 \/ 1,000 tokens/)).toBeNull();
  expect(slot.getByText('thread-second')).toBeTruthy();
  expect(slot.composer.draft.text).toBe('Synthetic draft');
});
test('current inventory stays separate and an unavailable owner cannot be previewed', async () => {
  const slot = setup();
  await slot.findByText('thread-first');
  fireEvent.click(slot.getByRole('button', { name: /Sources/ }));
  expect(slot.getByText('synthetic-owner')).toBeTruthy();
  expect(slot.getByText(/Synthetic tool/)).toBeTruthy();
  expect(slot.getByText(/Synthetic skill/)).toBeTruthy();
  expect(slot.queryByText('Do not display this body.')).toBeNull();
  fireEvent.click(slot.getByRole('button', { name: 'Configure' }));
  expect(slot.getByRole('alert').textContent).toBe('Synthetic remote owner unavailable.');
  expect(slot.getByRole('checkbox').hasAttribute('disabled')).toBe(true);
  expect(slot.queryByRole('button', { name: 'Export private patch' })).toBeNull();
  expect(slot.getByText('Saved').textContent).toContain('On');
});
test('refresh discards an older response for the same thread', async () => {
  const pending = deferred<ReturnType<typeof usage>>();
  const slot = setup(pending.promise);
  // Wait until the first context request is outstanding.
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  fireEvent.click(slot.getByRole('button', { name: 'Refresh recorded data' }));
  await slot.findByText(/222 \/ 1,000 tokens/);
  await act(async () => { pending.resolve(usage(111)); await pending.promise; });
  expect(slot.queryByText(/111 \/ 1,000 tokens/)).toBeNull();
});
test('a change in the thread updates the counts without a manual refresh or a lost tab', async () => {
  const slot = setup(Promise.resolve(usage(111)));
  await slot.findByText(/111 \/ 1,000 tokens/);
  fireEvent.click(slot.getByRole('button', { name: 'Configure' }));
  await act(async () => { changed(); changed(); await new Promise(resolve => setTimeout(resolve, 600)); });
  expect(slot.getByText(/222 \/ 1,000 tokens/)).toBeTruthy();
  expect(slot.queryByText('Refreshing')).toBeNull();
  expect(slot.getByRole('button', { name: 'Configure' }).getAttribute('aria-pressed')).toBe('true');
  expect(slot.sdkCalls.filter(call => call.method === 'plugins.list')).toHaveLength(1);
});
test('leaving the thread clears pending reads and removes the previous target', async () => {
  const slot = setup();
  await slot.findByText('thread-first');
  await slot.setComposerScope({ kind: 'new-thread', projectId: null });
  expect(slot.getByText('Select an existing thread.')).toBeTruthy();
  expect(slot.queryByText('thread-first')).toBeNull();
});
test('registers a thread-only popup and plus menu without an extra composer button', async () => {
  const app = await loadPluginApp(() => import('./app'));
  expect(app.composerCustomizations).toHaveLength(1);
  const registration = app.composerCustomizations[0];
  expect(registration?.scopes).toEqual(['thread']);
  expect(registration?.experimental_popups?.map(popup => popup.id)).toEqual(['context']);
  expect(registration?.actions?.map(action => action.id)).toEqual(['native-context-anchor']);
  expect(registration?.plusMenu?.map(item => item.label)).toEqual(['Inspect context']);
  expect(app.navPanels).toEqual([]);
  expect(app.threadHeaderActions.map(action => action.id)).toEqual(['trace-recording']);
});

test('caps an anchored popup at the space above the composer and responds to resizing', async () => {
  let bottom = 240;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ bottom, top: 0, left: 0, right: 725, width: 725, height: bottom, x: 0, y: 0, toJSON: () => ({}) }));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const slot = setup(undefined, true);
  await slot.findByText('thread-first');
  const popup = slot.getByRole('region', { name: 'Context inspector' }).parentElement;
  expect(popup?.style.getPropertyValue('--ci-max-height')).toBe('228px');
  bottom = 180;
  fireEvent(window, new Event('resize'));
  expect(popup?.style.getPropertyValue('--ci-max-height')).toBe('168px');
});

test('refresh keeps the open tab while the new read settles', async () => {
  const slot = setup();
  await slot.findByText('thread-first');
  fireEvent.click(slot.getByRole('button', { name: 'Configure' }));
  fireEvent.click(slot.getByRole('button', { name: 'Refresh recorded data' }));
  expect(slot.getByText('Refreshing')).toBeTruthy();
  expect(slot.getByRole('checkbox')).toBeTruthy();
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  expect(slot.queryByText('Refreshing')).toBeNull();
  expect(slot.getByRole('button', { name: 'Configure' }).getAttribute('aria-pressed')).toBe('true');
});
test('a read that never settles fails alone instead of holding the popup on loading', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const slot = setup(undefined, false, true);
    await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
    expect(slot.getByText('Loading selected thread.')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
    expect(slot.getByText(/222 \/ 1,000 tokens/)).toBeTruthy();
    fireEvent.click(slot.getByRole('button', { name: /Sources/ }));
    expect(slot.getByText('Current inventory read failed.')).toBeTruthy();
  } finally { vi.useRealTimers(); }
});
test('a cleared session drops its identity, its draft and its diagnostics', async () => {
  sessionEvent = { type: 'thread/identity', data: { providerThreadId: 'session-first' } };
  const slot = setup();
  await slot.findByText('session-first');
  fireEvent.click(slot.getByRole('button', { name: /Sources/ }));
  fireEvent.change(slot.getByRole('searchbox'), { target: { value: 'synthetic draft filter' } });
  const nativeReads = () => slot.rpcCalls.filter(call => call.method === 'native').length;
  const before = nativeReads();
  sessionEvent = { type: 'thread/context/cleared', data: {} };
  await act(async () => { changed(); await new Promise(resolve => setTimeout(resolve, 600)); });
  expect(slot.queryByText('session-first')).toBeNull();
  expect(slot.getByRole('button', { name: 'Overview' }).getAttribute('aria-pressed')).toBe('true');
  expect(nativeReads()).toBe(before + 1);
});
