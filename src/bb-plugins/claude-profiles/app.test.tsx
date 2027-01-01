// @vitest-environment jsdom
import { afterEach, beforeAll, expect, test } from 'vitest';
import { act, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { loadPluginApp, renderSlot } from '@get-bb/plugin-sdk/testing/app';
import type { PluginRpcTestHandlers, RenderSlotOptions } from '@get-bb/plugin-sdk/testing/app';
import { useComposer } from '@get-bb/plugin-sdk/app';
import type { ComposerSelection, PluginComposerApi } from '@get-bb/plugin-sdk/app';
import type { rpcContract } from './contracts.ts';
import { close, openedState } from './ui/switcher/store.ts';

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
});
afterEach(() => { close(); cleanup(); });

const profiles = [
  { id: 'default', label: 'Default', configDir: null, key: 'D' },
  { id: 'work', label: 'Work', configDir: '/profiles/work', key: 'W' },
];
const newThread = { scope: { kind: 'new-thread' as const, projectId: 'project-test' },
  selection: { providerId: 'claude-code', model: 'opus', reasoningLevel: 'high', environment: { type: 'host' as const, hostId: 'host-test', workspace: { type: 'personal' as const } } } };
const thread = { scope: { kind: 'thread' as const, threadId: 'thread-test', projectId: 'project-test', environmentId: null }, selection: { providerId: 'claude-code', model: 'opus', reasoningLevel: 'high' } };
type Composer = NonNullable<RenderSlotOptions<typeof rpcContract>['composer']>;

// Renders every composer action and the picker overlay together, as BB shows them.
async function render(composer: Composer, rpc: Partial<PluginRpcTestHandlers<typeof rpcContract>> = {}) {
  const app = await loadPluginApp(() => import('./app.tsx'));
  const actions = app.composerCustomizations.flatMap(customization => customization.actions ?? []);
  const overlay = app.appOverlays.find(registration => registration.id === 'switcher');
  if (!overlay) throw new Error('Missing switcher overlay.');
  const Picker = overlay.component;
  const commands = (app as unknown as { commandPaletteActions: { id: string; title: string; defaultShortcut: unknown;
    run: (context: { composer: ReturnType<typeof useComposer> }) => void }[] }).commandPaletteActions;
  const switcher = commands.find(command => command.id === 'open-switcher');
  let handle: PluginComposerApi | null = null;
  function Surface() {
    const api = useComposer();
    handle = api;
    return <>
      {actions.map(action => <action.component key={action.id} />)}
      <button type="button" data-testid="run-switcher" onClick={() => switcher?.run({ composer: api })} />
      <Picker />
    </>;
  }
  let currentId = 'default';
  // Methods without a handler reject, which keeps the usage RPCs out of this surface.
  const slot = renderSlot<object, typeof rpcContract>({ component: Surface }, {}, { composer, rpc: {
    accounts: () => ({ supported: true, target: 'thread', profiles, currentId, pendingId: null }),
    'connectors.get': () => ({ enabled: false, launch: 'pending', mode: 'account', accounts: {}, profileId: 'default', restartPending: false }),
    choose: input => { currentId = input.profileId; return { currentId, conflict: null }; },
    'favourites.list': () => [],
    usage: () => ({ status: 'unavailable', windows: [], message: null, observedAt: null }),
    ...rpc,
  } as PluginRpcTestHandlers<typeof rpcContract> });
  const select = (selection: ComposerSelection) => act(async () => { await handle?.setSelection(selection); });
  return { slot, app, switcher, select };
}

test('the chip shows the model, effort and the remembered account in a new-thread Claude composer', async () => {
  const { slot } = await render(newThread, { accounts: () => ({ supported: true, target: 'next', profiles, currentId: 'work', pendingId: null }) });
  const chip = await slot.findByRole('button', { name: /^Switch model: opus, high, Work account/ });
  expect(chip.textContent).toContain('Work');
  expect(slot.inspection.rpcCalls.find(call => call.method === 'accounts')?.input).toEqual({ threadId: null });
});

test('the chip leaves out the account for another provider', async () => {
  const { slot } = await render({ ...newThread, selection: { ...newThread.selection, providerId: 'codex', model: 'sol' } });
  await slot.findByRole('button', { name: /^Switch model: sol/ });
  expect(slot.inspection.rpcCalls.some(call => call.method === 'accounts')).toBe(false);
});

test('the composer chip names Ultrafast when it is selected', async () => {
  const { slot } = await render({ ...newThread, selection: { ...newThread.selection, providerId: 'codex', model: 'sol', serviceTier: 'ultrafast' } });
  const chip = await slot.findByRole('button', { name: /^Switch model: sol, high, ultrafast$/i });
  expect(chip.textContent).toMatch(/ultrafast/i);
});

test('clicking the chip opens the switcher', async () => {
  const { slot } = await render(thread);
  expect(slot.queryByRole('dialog', { name: 'Switch model' })).toBeNull();
  fireEvent.click(await slot.findByRole('button', { name: /^Switch model:/ }));
  await slot.findByRole('dialog', { name: 'Switch model' });
});

test('one switcher command and nine favourite shortcuts replace the old pickers', async () => {
  const { slot, app, switcher } = await render(thread);
  expect(switcher?.title).toBe('Switch model');
  expect(switcher?.defaultShortcut).toMatchObject({ key: 'm', mod: true, shift: true });
  const commands = (app as unknown as { commandPaletteActions: { id: string; defaultShortcut?: { key: string; alt?: boolean } }[] }).commandPaletteActions;
  expect(commands.filter(command => command.id.startsWith('select-favourite-')).map(command => ({ key: command.defaultShortcut?.key, alt: command.defaultShortcut?.alt })))
    .toEqual(Array.from({ length: 9 }, (_, index) => ({ key: String(index + 1), alt: true })));
  expect(commands.some(command => command.id === 'open-picker' || command.id === 'next-favourite')).toBe(false);
  fireEvent.click(slot.getByTestId('run-switcher'));
  await slot.findByRole('dialog', { name: 'Switch model' });
});

test('the switcher does not open in a queued editor', async () => {
  const { slot } = await render({ scope: { kind: 'queued-message', threadId: 'thread-test', queuedMessageId: 'queue-test', projectId: 'project-test', environmentId: null },
    selection: { providerId: 'claude-code' } });
  fireEvent.click(slot.getByTestId('run-switcher'));
  expect(openedState()).toBeNull();
  expect(slot.inspection.rpcCalls.filter(call => call.method === 'choose')).toEqual([]);
});

test('connector preferences live in the plugin settings', async () => {
  const app = await loadPluginApp(() => import('./app.tsx'));
  expect((app as unknown as { settingsSections: { id: string }[] }).settingsSections.map(section => section.id)).toEqual(['connectors']);
});

test('the composer customisation registers no popups', async () => {
  const app = await loadPluginApp(() => import('./app.tsx'));
  expect(app.composerCustomizations.flatMap(customization => customization.experimental_popups ?? [])).toEqual([]);
});

test('the badge bridge loads thread accounts and reloads when an account changes', async () => {
  const { getBadges } = await import('./ui/badges/store.ts');
  const app = await loadPluginApp(() => import('./app.tsx'));
  const bridge = app.appOverlays.find(registration => registration.id === 'account-badges');
  if (!bridge) throw new Error('Missing badge bridge.');
  let label = 'beta';
  const slot = renderSlot<object, typeof rpcContract>({ component: bridge.component }, {}, { rpc: {
    threadAccounts: () => [{ threadId: 't1', profileId: 'beta', label, key: null }],
  } as Partial<PluginRpcTestHandlers<typeof rpcContract>> as PluginRpcTestHandlers<typeof rpcContract> });
  await waitFor(() => expect(getBadges().get('t1')?.label).toBe('beta'));
  label = 'alpha';
  await slot.behavior.emitRealtime('profiles-changed', { threadId: 't1' });
  await waitFor(() => expect(getBadges().get('t1')?.label).toBe('alpha'));
  expect(app.contentScripts.map(script => script.id)).toEqual(expect.arrayContaining(['account-badges', 'hide-native-picker']));
});

test('a switcher reopened while an account change runs shows that change and sends no second one', async () => {
  let release = (_value: { currentId: string; conflict: null }) => {};
  const { slot } = await render(thread, { choose: () => new Promise<{ currentId: string; conflict: null }>(resolve => { release = resolve; }) });
  const chip = await slot.findByRole('button', { name: /^Switch model:/ });
  fireEvent.click(chip);
  fireEvent.click(await slot.findByRole('button', { name: 'Work' }));
  await slot.findByText('Switching to Work…');
  fireEvent.keyDown(slot.getByRole('dialog', { name: 'Switch model' }), { key: 'Escape' });
  await waitFor(() => expect(slot.queryByRole('dialog', { name: 'Switch model' })).toBeNull());
  fireEvent.click(chip);
  const reopened = await slot.findByRole('dialog', { name: 'Switch model' });
  expect(slot.getByText('Switching to Work…')).toBeTruthy();
  expect(reopened.getAttribute('aria-busy')).toBe('true');
  fireEvent.click(await slot.findByRole('button', { name: 'Work' }));
  fireEvent.keyDown(reopened, { key: 'w' });
  expect(slot.inspection.rpcCalls.filter(call => call.method === 'choose')).toHaveLength(1);
  release({ currentId: 'work', conflict: null });
  await waitFor(() => expect(slot.queryByText('Switching to Work…')).toBeNull());
});

test('the chip flags a bound account that was removed from the machine', async () => {
  const { slot } = await render(thread, {
    accounts: () => ({ supported: true, target: 'thread', profiles: profiles.slice(0, 1), currentId: 'retired', pendingId: null }),
  });
  const chip = await slot.findByRole('button', { name: /^Switch model: opus, high, retired account \(missing\)/ });
  expect(chip.textContent).toContain('retired (missing)');
});

test('the chip marks Antigravity composers in Full Access so the redundant ACP Mode menu hides', async () => {
  const agyAccounts = () => [{ id: 'acp-antigravity', label: 'Default', configDir: null, key: 'D' }];
  const full = await render(
    { ...thread, selection: { providerId: 'acp-antigravity', model: 'gemini-4-neon', reasoningLevel: 'high', permissionMode: 'full' } },
    { antigravityAccounts: agyAccounts },
  );
  expect((await full.slot.findByRole('button', { name: /^Switch model:/ })).hasAttribute('data-antigravity-mode-redundant')).toBe(true);
  full.slot.lifecycle.unmount();

  const secondary = await render(
    { ...thread, selection: { providerId: 'acp-antigravity-profile-secondary', model: 'gemini-4-neon', reasoningLevel: 'high', permissionMode: 'full' } },
    { antigravityAccounts: agyAccounts },
  );
  expect((await secondary.slot.findByRole('button', { name: /^Switch model:/ })).hasAttribute('data-antigravity-mode-redundant')).toBe(true);
  secondary.slot.lifecycle.unmount();

  const edits = await render(
    { ...thread, selection: { providerId: 'acp-antigravity', model: 'gemini-4-neon', reasoningLevel: 'high', permissionMode: 'accept-edits' } },
    { antigravityAccounts: agyAccounts },
  );
  expect((await edits.slot.findByRole('button', { name: /^Switch model:/ })).hasAttribute('data-antigravity-mode-redundant')).toBe(false);
  edits.slot.lifecycle.unmount();

  const opencode = await render(
    { ...thread, selection: { providerId: 'acp-opencode', model: 'openai/gpt-6', reasoningLevel: 'high', permissionMode: 'full' } },
  );
  expect((await opencode.slot.findByRole('button', { name: /^Switch model:/ })).hasAttribute('data-antigravity-mode-redundant')).toBe(false);
});

test('a slow Claude reply does not label the provider chosen since', async () => {
  let finish = () => {};
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const { slot, select } = await render(thread, {
    accounts: async () => { await gate; return { supported: true, target: 'thread', profiles, currentId: 'work', pendingId: null }; },
    'connectors.get': async () => { await gate; return { enabled: false, launch: 'on', mode: 'account', accounts: {}, profileId: 'work', restartPending: false }; },
  });
  await slot.findByRole('button', { name: /^Switch model: opus/ });
  await select({ providerId: 'codex', model: 'sol' });
  await act(async () => { finish(); await gate; });
  expect((await slot.findByRole('button', { name: /^Switch model:/ })).getAttribute('aria-label')).toBe('Switch model: sol, high');
});

test('the chip drops the Claude account while Antigravity accounts load', async () => {
  const { slot, select } = await render(newThread, { antigravityAccounts: () => new Promise<never>(() => {}) });
  await slot.findByRole('button', { name: /^Switch model: opus, high, Default account/ });
  await select({ providerId: 'acp-antigravity', model: 'argon' });
  expect(slot.getByRole('button', { name: /^Switch model:/ }).getAttribute('aria-label')).toBe('Switch model: argon, high');
});
