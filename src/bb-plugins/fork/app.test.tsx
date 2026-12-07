// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { loadPluginApp, renderSlot, type CapturedPluginApp, type RenderedSlot } from '@get-bb/plugin-sdk/testing/app';

let slot: RenderedSlot | undefined;
let panels: unknown[] = [];
let panelAccepts = true;
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
});
beforeEach(() => {
  panels = [];
  panelAccepts = true;
});
afterEach(() => { slot?.lifecycle.unmount(); slot = undefined; });

interface Call { method: string; args: unknown }
interface Command { id: string; defaultShortcut?: unknown; run(context: unknown): unknown }
// A BB action context: its openPanel reaches the focused thread's side panel.
const context = (extra: object = {}) =>
  ({ threadId: 'src', projectId: null, openPanel: (options: unknown) => { panels.push(options); return panelAccepts; }, ...extra });

const models = {
  modelLoadError: null,
  models: [
    { model: 'opus', displayName: 'Opus', defaultReasoningEffort: 'high', isDefault: true,
      supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] },
    { model: 'fable', displayName: 'Fable', defaultReasoningEffort: 'medium', isDefault: false,
      supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'max' }] },
  ],
};

function fakeSdk(calls: Call[], fork: (args: unknown) => Promise<{ id: string; title: string | null }> = async () => ({ id: 'fork1', title: '(1) Plan' })) {
  const record = <T,>(method: string, result: (args: unknown) => Promise<T>) =>
    async (args: unknown) => { calls.push({ method, args }); return result(args); };
  return {
    threads: {
      fork: record('fork', fork),
      open: record('open', async () => ({})),
      update: record('update', async () => ({})),
      get: record('get', async () => ({ id: 'src', environmentId: 'env1', providerId: 'claude-code' })),
    },
    providers: { models: record('models', async () => models) },
  };
}

async function load(sdk: ReturnType<typeof fakeSdk>) {
  const app = await loadPluginApp(() => import('./app.tsx'));
  slot = renderSlot(app.appOverlays[0]!, {}, { sdk: sdk as never, openThreadPanel: () => false });
  return app;
}

const command = (app: CapturedPluginApp, id: string) =>
  (app as unknown as { commandPaletteActions: Command[] }).commandPaletteActions.find(c => c.id === id);

function threadAction(app: CapturedPluginApp, sdk: ReturnType<typeof fakeSdk>, opened: unknown[] = []) {
  const registration = app.threadActions.find(action => action.id === 'fork')!;
  const navigate = { openThreadPanel: (options: unknown) => { opened.push(options); return true; } };
  return registration.item({ thread: { id: 'src' } as never, data: undefined, sdk: sdk as never, navigate: navigate as never })!;
}

async function openMenu(app: CapturedPluginApp) {
  await act(async () => { await command(app, 'menu')!.run(context()); });
  return screen.getByRole('dialog', { name: 'Fork thread' });
}
const press = (key: string) => act(async () => { fireEvent.keyDown(document.activeElement ?? document.body, { key }); });
const forkCalls = (calls: Call[]) => calls.filter(call => call.method !== 'get' && call.method !== 'models');

test('Alt+B opens the 3-row menu with Fork in new chat focused, and Enter switches the pane to the fork', async () => {
  const calls: Call[] = [];
  const app = await load(fakeSdk(calls));
  expect(command(app, 'menu')?.defaultShortcut).toMatchObject({ key: 'b', alt: true, mod: false, shift: false });
  expect((app as unknown as { commandPaletteActions: Command[] }).commandPaletteActions.map(c => c.id)).toEqual(['menu']);
  const dialog = await openMenu(app);
  const rows = Array.from(dialog.querySelectorAll('.fork-menu-row')).map(row => row.textContent);
  expect(rows).toEqual(['⏎Fork in new chat', 'sFork in side panelstay here', 'mModelsame']);
  expect(document.activeElement?.textContent).toContain('Fork in new chat');
  expect(calls).toEqual([]);
  await act(async () => { (document.activeElement as HTMLButtonElement).click(); });
  expect(calls).toEqual([
    { method: 'fork', args: { sourceThreadId: 'src' } },
    { method: 'open', args: { threadId: 'fork1', split: 'replace', file: null } },
  ]);
  expect(screen.queryByRole('dialog')).toBeNull();
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Now in fork (1) Plan. Original kept in the sidebar.'));
});

test('s opens the fork in a side panel tab beside this thread', async () => {
  const calls: Call[] = [];
  const app = await load(fakeSdk(calls));
  await openMenu(app);
  await press('s');
  expect(calls.map(call => call.method)).toEqual(['fork']);
  expect(panels).toEqual([{ actionId: 'fork', title: '(1) Plan', params: { threadId: 'fork1' } }]);
  expect(screen.queryByRole('status')).toBeNull();
});

test('s says where the fork went when BB has no side panel', async () => {
  panelAccepts = false;
  const app = await load(fakeSdk([]));
  await openMenu(app);
  await press('s');
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('No side panel here. The fork is in the sidebar.'));
});

test('the panel tab shows the fork conversation, and a tab without one says so', async () => {
  const app = await loadPluginApp(() => import('./app.tsx'));
  const panel = app.threadPanelActions.find(action => action.id === 'fork')!;
  const tab = renderSlot(panel, { threadId: 'src', params: { threadId: 'fork1' } });
  expect(screen.queryByRole('alert')).toBeNull();
  tab.lifecycle.unmount();
  const broken = renderSlot(panel, { threadId: 'src', params: null });
  expect(screen.getByRole('alert').textContent).toBe('This fork tab has lost its thread.');
  broken.lifecycle.unmount();
});

test('the panel launcher forks this thread into a new tab', async () => {
  const calls: Call[] = [];
  const app = await load(fakeSdk(calls));
  const opened: unknown[] = [];
  const panel = app.threadPanelActions.find(action => action.id === 'fork')!;
  await act(async () => { await panel.run!({ threadId: 'src', openPanel: options => { opened.push(options); return true; } }); });
  expect(calls.map(call => call.method)).toEqual(['fork']);
  expect(opened).toEqual([{ title: '(1) Plan', params: { threadId: 'fork1' } }]);
});

test('m picks a model and effort that is applied to the fork before opening', async () => {
  const calls: Call[] = [];
  const app = await load(fakeSdk(calls));
  await openMenu(app);
  await press('m');
  await waitFor(() => expect(screen.getByText('Fable')).toBeTruthy());
  expect(calls).toContainEqual({ method: 'models', args: { providerId: 'claude-code', environmentId: 'env1' } });
  await press('2');
  await press('2');
  expect(screen.getByRole('dialog').querySelector('header')?.textContent).toContain('Fable · max');
  await act(async () => { (document.activeElement as HTMLButtonElement).click(); });
  expect(forkCalls(calls)).toEqual([
    { method: 'fork', args: { sourceThreadId: 'src' } },
    { method: 'update', args: { threadId: 'fork1', model: 'fable', reasoningLevel: 'max' } },
    { method: 'open', args: { threadId: 'fork1', split: 'replace', file: null } },
  ]);
});

test('Enter on the effort step takes the model default', async () => {
  const calls: Call[] = [];
  const app = await load(fakeSdk(calls));
  await openMenu(app);
  await press('m');
  await waitFor(() => expect(screen.getByText('Opus')).toBeTruthy());
  await press('1');
  await act(async () => { (document.activeElement as HTMLButtonElement).click(); });
  await press('s');
  expect(forkCalls(calls)).toContainEqual({ method: 'update', args: { threadId: 'fork1', model: 'opus', reasoningLevel: 'high' } });
});

test('Escape steps back through effort and model before it closes', async () => {
  const calls: Call[] = [];
  const app = await load(fakeSdk(calls));
  const dialog = await openMenu(app);
  await press('m');
  await waitFor(() => expect(screen.getByText('Opus')).toBeTruthy());
  await press('1');
  await act(async () => { dialog.dispatchEvent(new Event('cancel', { cancelable: true })); });
  expect(screen.getByText('Keep the source model')).toBeTruthy();
  await act(async () => { dialog.dispatchEvent(new Event('cancel', { cancelable: true })); });
  expect(screen.getByText('Fork in new chat')).toBeTruthy();
  await act(async () => { dialog.dispatchEvent(new Event('cancel', { cancelable: true })); });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(forkCalls(calls)).toEqual([]);
});

test('Fork from here opens the menu anchored on the message', async () => {
  const calls: Call[] = [];
  const app = await load(fakeSdk(calls));
  const action = app.messageActions.find(a => a.id === 'fork-here')!;
  await act(async () => { await action.run(context({ message: { sourceSeqEnd: 42 } }) as never); });
  expect(screen.getByRole('dialog', { name: 'Fork from this message' })).toBeTruthy();
  await press('s');
  expect(calls[0]).toEqual({ method: 'fork', args: { sourceThreadId: 'src', sourceSeqEnd: 42 } });
});

test('the thread menu offers new chat and side panel choices', async () => {
  const calls: Call[] = [];
  const sdk = fakeSdk(calls);
  const app = await load(sdk);
  const opened: unknown[] = [];
  const action = threadAction(app, sdk, opened);
  expect(action.choices?.items.map(item => item.id)).toEqual(['switch', 'sidebar']);
  await act(async () => { await action.run({ value: 'sidebar', requestRename: () => {} }); });
  expect(calls.map(call => call.method)).toEqual(['fork']);
  expect(opened).toEqual([{ actionId: 'fork', title: '(1) Plan', params: { threadId: 'fork1' } }]);
});

test('a failed fork shows why', async () => {
  const calls: Call[] = [];
  const app = await load(fakeSdk(calls, async () => { throw new Error('provider cannot fork mid-turn'); }));
  await openMenu(app);
  await press('s');
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Fork failed: provider cannot fork mid-turn'));
});

test('a failure after creating the fork reports that the fork was made', async () => {
  const calls: Call[] = [];
  const sdk = fakeSdk(calls);
  sdk.threads.open = async () => { throw new Error('pane unavailable'); };
  const app = await load(sdk);
  await openMenu(app);
  await act(async () => { (document.activeElement as HTMLButtonElement).click(); });
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Made the fork, then failed: pane unavailable'));
});

test('a second fork while one is running does not fork twice', async () => {
  const calls: Call[] = [];
  let finish!: (value: { id: string; title: string | null }) => void;
  const sdk = fakeSdk(calls, () => new Promise(resolve => { finish = resolve; }));
  const app = await load(sdk);
  const first = threadAction(app, sdk).run({ value: 'switch', requestRename: () => {} }) as Promise<void>;
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Forking…'));
  await threadAction(app, sdk).run({ value: 'switch', requestRename: () => {} });
  await act(async () => { finish({ id: 'fork1', title: null }); await first; });
  expect(calls.map(call => call.method)).toEqual(['fork', 'open']);
  expect(screen.getByRole('status').textContent).toBe('Now in the fork. Original kept in the sidebar.');
});

test('the menu opens centred near the top, not under the focused composer', async () => {
  const composer = document.body.appendChild(document.createElement('textarea'));
  composer.getBoundingClientRect = () => ({ right: 900, bottom: 700 }) as DOMRect;
  composer.focus();
  const app = await load(fakeSdk([]));
  const dialog = await openMenu(app);
  expect(dialog.style.top).toBe(`${Math.round(window.innerHeight * 0.15)}px`);
  expect(dialog.style.left).toBe(`${(window.innerWidth - 380) / 2}px`);
  await press('Escape');
  await act(async () => { dialog.dispatchEvent(new Event('cancel', { cancelable: true })); });
  expect(document.activeElement).toBe(composer);
  composer.remove();
});

test('a failed model load keeps x in reach and loads again when the model step reopens', async () => {
  const calls: Call[] = [];
  const sdk = fakeSdk(calls);
  let failures = 1;
  sdk.providers.models = async () => {
    calls.push({ method: 'models', args: null });
    if (failures-- > 0) throw new Error('directory timed out');
    return models;
  };
  const app = await load(sdk);
  const dialog = await openMenu(app);
  await press('m');
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Models failed to load: directory timed out'));
  expect(document.activeElement?.textContent).toContain('Keep the source model');
  await act(async () => { dialog.dispatchEvent(new Event('cancel', { cancelable: true })); });
  await press('m');
  await waitFor(() => expect(screen.getByText('Fable')).toBeTruthy());
  expect(screen.queryByRole('alert')).toBeNull();
  await press('x');
  expect(screen.getByText('Fork in new chat')).toBeTruthy();
});

test('models past the ninth are listed and can be picked', async () => {
  const sdk = fakeSdk([]);
  const many = Array.from({ length: 11 }, (_, i) => ({ ...models.models[0]!, model: `m${i + 1}`, displayName: `Model ${i + 1}` }));
  sdk.providers.models = async () => ({ modelLoadError: null, models: many });
  const app = await load(sdk);
  await openMenu(app);
  await press('m');
  await waitFor(() => expect(screen.getByText('Model 11')).toBeTruthy());
  await act(async () => { fireEvent.click(screen.getByText('Model 11')); });
  await act(async () => { (document.activeElement as HTMLButtonElement).click(); });
  expect(screen.getByRole('dialog').querySelector('header')?.textContent).toContain('Model 11 · high');
});
