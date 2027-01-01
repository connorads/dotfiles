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

test('the command and the header chip lead to the same tab', async () => {
  const app = await loadPluginApp(() => import('./app.tsx'));
  expect(app.commands.map(command => command.id)).toEqual(['toggle-media']);
  expect(app.commands[0]?.defaultShortcut).toBeUndefined();
  expect(app.tabs[0]).toMatchObject({ id: 'media', availability: 'action' });
  expect(app.threadHeaderActions.map(action => action.id)).toEqual(['media']);
  expect(app.messageMetadata[0]?.placement).toBe('above');
});

test('the page script mounts and leaves cleanly', async () => {
  const app = await loadPluginApp(() => import('./app.tsx'));
  const mounted = await mountPluginContentScripts(app, { pluginId: 'media-quicklook' });
  expect(mounted.inspection.mountedIds).toEqual(['chat-media']);
  await mounted.lifecycle.dispose();
  expect(mounted.inspection.disposed).toBe(true);
});
