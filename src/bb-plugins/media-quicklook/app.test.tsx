// @vitest-environment jsdom
import { act, fireEvent, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { useSdk } from '@get-bb/plugin-sdk/app';
import { mediaStore, MediaTab } from './src/bridge.tsx';
import { loadPluginApp, mountPluginContentScripts, renderSlot, type PluginSdkTestFakes, type RenderedSlot } from '@get-bb/plugin-sdk/testing/app';

type Sdk = ReturnType<typeof useSdk>;
type Page = Extract<Awaited<ReturnType<Sdk['threads']['timeline']>>, { rows: unknown }>;
type Thread = Awaited<ReturnType<Sdk['threads']['get']>>;

const row = (seq: number) => ({ id: `thr_demo:${seq}`, threadId: 'thr_demo', turnId: 'turn-1', sourceSeqStart: seq, sourceSeqEnd: seq, startedAt: seq, createdAt: seq });
const rows: Page['rows'] = [
  { ...row(1), kind: 'conversation', role: 'user', messageSeq: 1, text: 'Capture it', attachments: null, initiator: 'user', senderThreadId: null, turnRequest: { kind: 'message', status: 'accepted' } } as Page['rows'][number],
  { ...row(2), kind: 'conversation', role: 'assistant', messageSeq: 2, text: '[shot](/work/demo/shot.png)', attachments: null, turnRequest: null } as Page['rows'][number],
];
const page: Page = {
  rows, maxSeq: 2, contextBoundarySeq: null, completedTurnDisplay: 'collapse', activePromptMode: null, activeThinking: null, activeWorkflows: [], activeBackgroundCommands: [],
  pendingTodos: null, extensionStates: {}, pendingSteers: [], providerCommands: [], sessionOptions: null, tag: 'demo', modelFallback: null, contextWindowUsage: { estimated: false, modelContextWindow: 1000, usedTokens: 0 },
  timelinePage: { historySnapshot: 'demo', returnedSegmentCount: 1, olderRowsSourceSeqEnd: null, olderCursor: null },
};
// The bridge reads three fields of the record.
const sdk: PluginSdkTestFakes = {
  threads: { timeline: () => Promise.resolve(page), get: () => Promise.resolve({ environmentId: 'env_demo', projectId: 'proj_demo', environment: { path: '/work/demo' } } as Thread) },
};

const slots: RenderedSlot[] = [];
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
});
afterEach(() => { slots.splice(0).forEach(slot => slot.lifecycle.unmount()); vi.unstubAllGlobals(); document.body.replaceChildren(); });

test('the panel lists what the thread\'s rows show, jumps, and opens the lightbox over the app', async () => {
  const app = await loadPluginApp(() => import('./app.tsx'));
  const overlay = renderSlot(app.appOverlays[0], {}, { sdk });
  slots.push(overlay);
  const panel = renderSlot({ component: MediaTab }, { threadId: 'thr_demo' }, { sdk });
  slots.push(panel);
  const open = await waitFor(() => within(document.body).getByRole('button', { name: /^Open shot\.png/ }));
  expect(open.querySelector('img')?.getAttribute('src')).toBe('/api/v1/threads/thr_demo/host-files/work/demo/shot.png');
  fireEvent.click(within(document.body).getByRole('button', { name: 'Jump to turn 1' }));
  expect(panel.inspection.navigateCalls).toEqual([{ method: 'toThread', threadId: 'thr_demo', options: { messageSeq: 1 } }]);
  fireEvent.click(open);
  const dialog = within(document.body).getByRole('dialog', { name: 'shot.png' });
  expect(dialog.textContent).toContain('Turn 1');
  fireEvent.keyDown(dialog, { key: 'Escape' });
  await act(() => Promise.resolve());
  expect(within(document.body).queryByRole('dialog')).toBeNull();
});

test('a thread left behind takes its media with it', async () => {
  const app = await loadPluginApp(() => import('./app.tsx'));
  slots.push(renderSlot(app.appOverlays[0], {}, { sdk }));
  for (const threadId of ['thr_demo', 'thr_other']) {
    const panel = renderSlot({ component: MediaTab }, { threadId }, { sdk });
    await waitFor(() => expect(mediaStore.get(threadId).turns).toHaveLength(1));
    panel.lifecycle.unmount();
    await waitFor(() => expect(mediaStore.get(threadId).turns).toHaveLength(0));
  }
});

test('the command, the header button and the panel entry are registered once', async () => {
  const app = await loadPluginApp(() => import('./app.tsx'));
  expect(app.commands.map(command => command.id)).toEqual(['toggle-media']);
  expect(app.commands[0]?.defaultShortcut).toBeUndefined();
  expect(app.tabs[0]).toMatchObject({ id: 'media', availability: 'action' });
  expect(app.threadActions.map(({ id, placement }) => ({ id, placement }))).toEqual([{ id: 'media', placement: 'header' }]);
  expect(app.threadHeaderActions).toEqual([]);
  expect(app.messageMetadata[0]?.placement).toBe('above');
});

type ThreadAction = Awaited<ReturnType<typeof loadPluginApp>>['threadActions'][number];

/** Evaluates a header action for one thread the way BB does: one hook for the app, then a pure item. */
function renderHeaderAction(action: ThreadAction, threadId: string) {
  const toggleTab = vi.fn(() => true);
  const shown: { current: ReturnType<ThreadAction['item']> } = { current: null };
  const Host = () => {
    const data = action.useData?.({ threadIds: [threadId], experimental_threads: [] });
    // SAFETY: the action reads only these three fields of its input.
    shown.current = action.item({ thread: { id: threadId }, data, panel: { toggleTab } } as unknown as Parameters<ThreadAction['item']>[0]);
    return null;
  };
  slots.push(renderSlot({ component: Host }, {}, { sdk }));
  return { shown, toggleTab };
}

test('the header button counts a thread\'s media and toggles the panel', async () => {
  const app = await loadPluginApp(() => import('./app.tsx'));
  const action = app.threadActions[0];
  if (!action) throw new Error('No header action');
  const { shown, toggleTab } = renderHeaderAction(action, 'thr_demo');
  expect(shown.current).toBeNull();
  slots.push(renderSlot(app.appOverlays[0], {}, { sdk }));
  await waitFor(() => expect(shown.current).toMatchObject({ label: 'Media 1', detail: 'Media by turn, 1 item', icon: 'Image' }));
  await shown.current?.run({ requestRename: () => {} });
  expect(toggleTab).toHaveBeenCalledWith({ tab: expect.objectContaining({ id: 'media' }), title: 'Media' });
});

test('a thread that stays unreadable says so, and Try again reads it', async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    let isOffline = true;
    const flaky: PluginSdkTestFakes = { threads: { ...sdk.threads, timeline: async () => { if (isOffline) throw new Error('offline'); return page; } } };
    const app = await loadPluginApp(() => import('./app.tsx'));
    slots.push(renderSlot(app.appOverlays[0], {}, { sdk: flaky }));
    slots.push(renderSlot({ component: MediaTab }, { threadId: 'thr_demo' }, { sdk: flaky }));
    const body = within(document.body);
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(body.queryByRole('alert')).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(body.getByRole('alert').textContent).toContain('could not be read');
    isOffline = false;
    fireEvent.click(body.getByRole('button', { name: 'Try again' }));
    expect(body.getByRole('status').textContent).toContain('Reading this thread');
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(body.getByRole('button', { name: /^Open shot\.png/ })).toBeTruthy();
  } finally {
    warn.mockRestore();
    vi.useRealTimers();
  }
});

test('the page script mounts and leaves cleanly', async () => {
  const app = await loadPluginApp(() => import('./app.tsx'));
  const mounted = await mountPluginContentScripts(app, { pluginId: 'media-quicklook' });
  expect(mounted.inspection.mountedIds).toEqual(['chat-media']);
  await mounted.lifecycle.dispose();
  expect(mounted.inspection.disposed).toBe(true);
});
