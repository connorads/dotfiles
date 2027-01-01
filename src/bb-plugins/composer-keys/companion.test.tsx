// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, fireEvent } from '@testing-library/react';
import { useComposer, type PluginComposerApi } from '@get-bb/plugin-sdk/app';
import { loadPluginApp, renderSlot, type RenderedSlot, type RenderSlotOptions } from '@get-bb/plugin-sdk/testing/app';
import { REFUSED_CHANNEL, type StashEntry } from './contracts.ts';
import type { Draft } from './prompt-input.ts';

let slot: RenderedSlot | undefined;
beforeEach(() => { age = 5_000; vi.useFakeTimers(); });
afterEach(() => { slot?.lifecycle.unmount(); slot = undefined; vi.useRealTimers(); });

let failures = 0;
let age = 5_000;
const event = (seq: number, type: string, data: unknown, id = `e${seq}`) =>
  ({ id, seq, type, createdAt: Date.now() - age, threadId: 'thr_here', data, scope: type.startsWith('client/') ? { kind: 'thread' } : { kind: 'turn', turnId: 'turn_a' } });
// Each refusal is a new failure, because the plugin handles each one once.
const refused = (extra: object[] = []) => [
  event(9, 'turn/completed', { status: 'failed' }),
  event(8, 'provider/error', { message: 'Limit', errorInfo: { category: 'rate-limit', httpStatusCode: 429 } }, `failure-${++failures}`),
  event(6, 'turn/input/accepted', { clientRequestId: 'req_5' }),
  event(5, 'client/turn/requested', { initiator: 'user', originPluginId: null, requestId: 'req_5', input: [{ type: 'text', text: 'refused prompt', mentions: [] }, ...extra] }),
];

// Reads the composer the way a command or menu row is handed it.
let captured: PluginComposerApi | undefined;
function CaptureComposer() { captured = useComposer(); return null; }

interface Command { id: string; defaultShortcut?: object; run(context: { composer: PluginComposerApi }): unknown }
const commandsOf = (app: object) => Reflect.get(app, 'commandPaletteActions') as Command[];
const commandOf = (app: object, id: string) => commandsOf(app).find(command => command.id === id)!;

interface Setup { rows?: unknown[]; queued?: unknown[]; composer?: RenderSlotOptions['composer']; push?: (input: { draft: Draft }) => Promise<unknown>; decision?: () => Promise<unknown>; getThread?: () => Promise<unknown>; banner?: boolean }

// `decision` stands for BB's Provider Retry plugin. Without it, that plugin is off.
async function mount({ rows = [], queued = [], composer = {}, push, decision, getThread, banner = true }: Setup = {}) {
  const app = await loadPluginApp(() => import('./app.tsx'));
  const Banner = app.composerCustomizations.flatMap(item => item.banners ?? [])[0]!.component;
  const Overlay = app.appOverlays[0]!.component;
  const Shell = () => <div data-promptbox-shell="">
    <Overlay />
    <CaptureComposer />
    {banner && <Banner />}
    <form data-promptbox=""><div contentEditable suppressContentEditableWarning tabIndex={0} aria-label="Composer" /></form>
  </div>;
  const state = { rows, queued };
  const pushed: Draft[] = [];
  const stash = push ?? (async ({ draft }: { draft: Draft }): Promise<{ entry: StashEntry }> => { pushed.push(draft); return { entry: { id: 's', createdAt: 1, draft } }; });
  const rendered = renderSlot({ component: Shell }, {}, {
    composer: { scope: { kind: 'thread', threadId: 'thr_here', projectId: 'proj_sample', environmentId: null }, ...composer },
    rpc: { stash_push: stash } as never,
    sdk: { threads: {
      events: { list: async () => state.rows }, queuedMessages: { list: async () => state.queued },
      get: getThread ?? (async () => ({ id: 'thr_here', projectId: 'proj_sample' })),
    }, plugins: {
      experimental_discoverRpc: async () => decision ? [{ pluginId: 'provider-retry', method: 'decision.get' }] : [],
      callRpc: async () => decision?.(),
    } } as never,
  });
  slot = rendered;
  await settle();
  const stashPrompt = () => act(async () => { await commandOf(app, 'stash').run({ composer: captured! }); });
  return { app, slot: rendered, state, pushed, stashPrompt, editor: rendered.getByLabelText('Composer'), draft: () => rendered.inspection.composer.draft };
}

const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const press = async (target: Element, init: KeyboardEventInit) => {
  let passed = true;
  await act(async () => { passed = fireEvent.keyDown(target, init); });
  await settle();
  return passed;
};
const status = () => slot?.queryByRole('status')?.textContent ?? '';

test('a prompt refused moments ago returns when its thread opens', async () => {
  const { draft } = await mount({ rows: refused() });
  expect(draft().text).toBe('refused prompt');
  expect(status()).toBe('Usage limit reached. Your prompt is back in the composer.');
  await settle(4_000);
  expect(status()).toBe('');
});

const NOTICE = { threadId: 'thr_here', requestId: 'req_5' };
const decided = (kind: 'retry' | 'decline', requestId = 'req_5') => ({ requestId, decision: { kind, reason: 'sample' } });

test('a prompt refused while the thread is open returns at once when nothing retries', async () => {
  const { slot, state, draft } = await mount();
  state.rows = refused();
  await slot.behavior.emitRealtime(REFUSED_CHANNEL, NOTICE);
  await settle();
  expect(draft().text).toBe('refused prompt');
});

test('the prompt waits for a late retry decision about its own request', async () => {
  let latest: unknown = decided('decline', 'req_earlier');
  const { draft } = await mount({ rows: refused(), decision: async () => latest });
  await settle(8_000);
  expect(draft().text).toBe('');
  latest = decided('decline');
  await settle(1_000);
  expect(draft().text).toBe('refused prompt');
});

test('a prompt that will be retried stays out, however late that is decided', async () => {
  let latest: unknown = null;
  const { draft } = await mount({ rows: refused(), decision: async () => latest });
  await settle(8_000);
  latest = decided('retry');
  await settle(60_000);
  expect(draft().text).toBe('');
});

test('without any decision for a minute, or when reading it fails, the prompt still returns', async () => {
  const { draft } = await mount({ rows: refused(), decision: async () => { throw new Error('timed out'); } });
  await settle(50_000);
  expect(draft().text).toBe('');
  await settle(6_000);
  expect(draft().text).toBe('refused prompt');
});

test('a retry or newer request that appears during the wait keeps the prompt out', async () => {
  let latest: unknown = null;
  const first = await mount({ rows: refused(), decision: async () => latest });
  first.state.queued = [{ payload: { kind: 'retry', retryOfTurnRequestId: 'req_5' } }];
  latest = decided('decline');
  await settle(1_000);
  expect(first.draft().text).toBe('');
  slot?.lifecycle.unmount();

  latest = null;
  const second = await mount({ rows: refused(), decision: async () => latest });
  second.state.rows = [event(12, 'client/turn/requested', { initiator: 'user', originPluginId: null, requestId: 'req_12', input: [] }), ...second.state.rows];
  latest = decided('decline');
  await settle(1_000);
  expect(second.draft().text).toBe('');
});

test('a check that failed while preparing the prompt succeeds after reconnecting', async () => {
  let attempts = 0;
  const { slot, draft } = await mount({
    rows: refused([{ type: 'localFile', path: 'uploads/a.txt', name: 'a.txt' }]),
    getThread: async () => { if (++attempts === 1) throw new Error('HTTP 503'); return { id: 'thr_here', projectId: 'proj_sample' }; },
  });
  expect(draft().text).toBe('');
  await slot.behavior.setRealtimeConnectionState('reconnecting');
  await slot.behavior.setRealtimeConnectionState('connected');
  await settle();
  expect(draft()).toMatchObject({ text: 'refused prompt', attachments: [{ path: 'uploads/a.txt', sourceProjectId: 'proj_sample' }] });
});

test('a refusal in another thread is ignored', async () => {
  const { slot, state, draft } = await mount();
  state.rows = refused();
  await slot.behavior.emitRealtime(REFUSED_CHANNEL, { threadId: 'thr_other', requestId: 'req_5' });
  await settle(2_000);
  expect(draft().text).toBe('');
});

test('a prompt BB will retry itself stays out of the composer', async () => {
  const { draft } = await mount({ rows: refused(), queued: [{ payload: { kind: 'retry', retryOfTurnRequestId: 'req_5' } }] });
  expect(draft().text).toBe('');
});

test('a draft in progress is never replaced, not even after it is cleared', async () => {
  const rows = refused();
  const { slot, draft } = await mount({ rows, composer: { text: 'typing' } });
  expect(draft().text).toBe('typing');
  await slot.behavior.setComposerText('');
  await slot.behavior.emitRealtime(REFUSED_CHANNEL, NOTICE);
  await settle(2_000);
  expect(draft().text).toBe('');
});

test('a refusal missed while disconnected is found on reconnect', async () => {
  const { slot, state, draft } = await mount();
  state.rows = refused();
  await slot.behavior.setRealtimeConnectionState('reconnecting');
  await slot.behavior.setRealtimeConnectionState('connected');
  await settle(2_000);
  expect(draft().text).toBe('refused prompt');
});

test('stashing saves the draft and clears the composer', async () => {
  const attachments = [{ type: 'localFile' as const, path: 'uploads/a.txt', name: 'a.txt' }];
  const { stashPrompt, pushed, draft } = await mount({ composer: { text: 'later', attachments } });
  await stashPrompt();
  expect(pushed).toEqual([{ text: 'later', mentions: [], attachments: [{ ...attachments[0], sourceProjectId: 'proj_sample' }] }]);
  expect(draft()).toMatchObject({ text: '', attachments: [] });
  expect(status()).toBe('Prompt stashed.');
  await settle(4_000);
  expect(status()).toBe('');
});

test('the command and the menu row stash in a composer without banners, such as the sent-message editor', async () => {
  const { app, slot, stashPrompt, pushed, draft } = await mount({ banner: false, composer: { text: 'edited message' } });
  await stashPrompt();
  expect(draft().text).toBe('');
  await slot.behavior.setComposerText('second');
  const row = app.composerCustomizations.flatMap(item => item.plusMenu ?? []).find(item => item.id === 'stash')!;
  await act(async () => { await row.run({ composer: captured! } as never); });
  expect(pushed.map(entry => entry.text)).toEqual(['edited message', 'second']);
});

test('stashing an empty composer does nothing, and Alt+S is left to other plugins', async () => {
  const { slot, editor, stashPrompt, pushed } = await mount();
  await stashPrompt();
  await slot.behavior.setComposerText('a draft');
  expect(await press(editor, { key: 'ß', code: 'KeyS', altKey: true })).toBe(true);
  expect(pushed).toEqual([]);
});

test('typing while the stash saves keeps the newer draft', async () => {
  let finish = () => {};
  const { slot, app, draft } = await mount({ composer: { text: 'later' }, push: ({ draft }) =>
    new Promise(resolve => { finish = () => resolve({ entry: { id: 's', createdAt: 1, draft } }); }) });
  const run = () => { void commandOf(app, 'stash').run({ composer: captured! }); };
  await act(async () => { run(); });
  await slot.behavior.setComposerText('later and more');
  await act(async () => { finish(); });
  await settle();
  expect(draft().text).toBe('later and more');
  expect(status()).toBe('Prompt stashed. The composer keeps its current draft.');
});

test('stashing again while it saves stashes once', async () => {
  let calls = 0;
  let finish = () => {};
  const { app } = await mount({ composer: { text: 'later' }, push: ({ draft }) => {
    calls++;
    return new Promise(resolve => { finish = () => resolve({ entry: { id: 's', createdAt: 1, draft } }); });
  } });
  const run = () => { void commandOf(app, 'stash').run({ composer: captured! }); };
  await act(async () => { run(); });
  await act(async () => { run(); });
  await act(async () => { finish(); });
  expect(calls).toBe(1);
});

test('a failed stash keeps the draft and says why', async () => {
  const { stashPrompt, draft } = await mount({ composer: { text: 'later' }, push: async () => { throw new Error('The stash is full (100 prompts). Delete one first.'); } });
  await stashPrompt();
  expect(draft().text).toBe('later');
  expect(status()).toBe('Not stashed. The stash is full (100 prompts). Delete one first.');
});

const caretIn = (node: Node, offset: number) => { getSelection()!.collapse(node, offset); };

test('Shift+Up is taken only with the caret at the very start', async () => {
  const { editor } = await mount({ composer: { text: 'one two' } });
  editor.innerHTML = '<p>one</p><p>two</p>';
  editor.focus();
  const up = { key: 'ArrowUp', shiftKey: true };
  caretIn(editor.firstChild!.firstChild!, 0);
  expect(await press(editor, up)).toBe(false);
  caretIn(editor.firstChild!.firstChild!, 2);
  expect(await press(editor, up)).toBe(true);
  caretIn(editor.lastChild!.firstChild!, 0);
  expect(await press(editor, up)).toBe(true);
  getSelection()!.setBaseAndExtent(editor.firstChild!.firstChild!, 0, editor.firstChild!.firstChild!, 2);
  expect(await press(editor, up)).toBe(true);
});

test('Shift+Up below an empty first line still selects text', async () => {
  const { editor } = await mount({ composer: { text: '\n\ntwo' } });
  editor.innerHTML = '<p><br></p><p>two</p>';
  caretIn(editor.lastChild!.firstChild!, 0);
  expect(await press(editor, { key: 'ArrowUp', shiftKey: true })).toBe(true);
  caretIn(editor.firstChild!, 0);
  expect(await press(editor, { key: 'ArrowUp', shiftKey: true })).toBe(false);
});

test('commands and the + menu open the same popups, with free default shortcuts', async () => {
  const app = await loadPluginApp(() => import('./app.tsx'));
  const customization = app.composerCustomizations.flatMap(item => item.plusMenu ?? []);
  expect(customization.map(item => item.label)).toEqual(['Rewind…', 'Prompt history…', 'Prompt outline…', 'Stash prompt', 'Stashed prompts…']);
  expect(commandsOf(app)).toMatchObject([
    { id: 'history' }, { id: 'outline', defaultShortcut: { key: 'j', alt: true } }, { id: 'stash', defaultShortcut: { key: 'x', alt: true } }, { id: 'stash-list', defaultShortcut: { key: 's', alt: true, shift: true } },
  ]);
});
