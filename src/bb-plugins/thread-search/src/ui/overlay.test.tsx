// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import {
  installTestPluginRuntime,
  loadPluginApp,
  renderSlot,
  type PluginRpcTestHandlers,
} from '@get-bb/plugin-sdk/testing/app';
import type { PluginComposerApi } from '@get-bb/plugin-sdk/app';
import {
  rpcContract,
  type IndexStatus,
  type ProjectOption,
  type SearchHit,
  type SearchInput,
  type SearchOutput,
} from '../../contracts.ts';
import { SearchOverlay, SearchPage } from './overlay.tsx';
import { closeOverlay, getState, openOverlay } from './store.ts';

const NOW = Date.now();

const DEFAULT_STATUS: IndexStatus = {
  indexedThreads: 2803,
  totalVisibleThreads: 2803,
  embeddedThreads: 2803,
  totalChunks: 7400,
  backfilling: false,
  embedderState: 'ready',
  embedderDetail: null,
};

const PROJECTS: readonly ProjectOption[] = [
  { id: 'proj_core', name: 'Core Platform', threadCount: 14 },
  { id: 'proj_ui', name: 'Design System', threadCount: 6 },
];

const INITIAL_HITS: readonly SearchHit[] = [
  {
    threadId: 'thr_alpha',
    projectId: 'proj_core',
    projectName: 'Core Platform',
    title: 'Migrate auth middleware',
    archived: false,
    updatedAt: NOW - 5 * 60_000,
    score: 0.94,
    matchKind: 'hybrid',
    snippet: 'Switched session cookie verification to rotating keys.',
    highlightRanges: [{ start: 9, end: 16 }],
    messageSeq: 12,
  },
  {
    threadId: 'thr_beta',
    projectId: 'proj_ui',
    projectName: 'Design System',
    title: 'Archived palette audit',
    archived: true,
    updatedAt: NOW - 3 * 3_600_000,
    score: 0.81,
    matchKind: 'bm25',
    snippet: 'Reviewing archived overlay contrast tokens and focus rings.',
    highlightRanges: [
      { start: 10, end: 18 },
      { start: 27, end: 35 },
    ],
    messageSeq: 4,
  },
];

interface BbRuntimeHolder {
  __bbPluginRuntime?: {
    pluginSdkApp: {
      experimental_useActiveComposer: () => PluginComposerApi | null;
    };
  };
}

function searchInputs(rpcCalls: ReadonlyArray<{ method: string; input: unknown }>): SearchInput[] {
  const inputs: SearchInput[] = [];
  for (const call of rpcCalls) {
    if (call.method === 'search') {
      inputs.push(call.input as SearchInput);
    }
  }
  return inputs;
}

function searchQueries(rpcCalls: ReadonlyArray<{ method: string; input: unknown }>): string[] {
  const queries: string[] = [];
  for (const input of searchInputs(rpcCalls)) {
    queries.push(input.query);
  }
  return queries;
}

function makeOutput(overrides: Partial<SearchOutput> = {}): SearchOutput {
  return {
    hits: [...INITIAL_HITS],
    durationMs: 14,
    mode: 'hybrid',
    status: DEFAULT_STATUS,
    ...overrides,
  };
}

function mountOverlay(
  searchHandler: (input: SearchInput) => SearchOutput | Promise<SearchOutput> = () => makeOutput(),
  projects: readonly ProjectOption[] = PROJECTS,
  mode: 'browse' | 'mention' = 'browse',
) {
  openOverlay(mode);
  const rpc: PluginRpcTestHandlers<typeof rpcContract> = {
    search: searchHandler,
    projects: () => ({ projects: [...projects] }),
    status: () => DEFAULT_STATUS,
    reindex: () => ({ started: true }),
  };
  return renderSlot(
    { component: SearchOverlay },
    {},
    {
      rpc,
      experimental_rpcContract: rpcContract,
      context: { threadId: 'thr_current', projectId: 'proj_core' },
    },
  );
}

function mountPage(
  searchHandler: (input: SearchInput) => SearchOutput | Promise<SearchOutput> = () => makeOutput(),
  projects: readonly ProjectOption[] = PROJECTS,
) {
  const rpc: PluginRpcTestHandlers<typeof rpcContract> = {
    search: searchHandler,
    projects: () => ({ projects: [...projects] }),
    status: () => DEFAULT_STATUS,
    reindex: () => ({ started: true }),
  };
  return renderSlot(
    { component: SearchPage },
    {},
    {
      rpc,
      experimental_rpcContract: rpcContract,
      context: { threadId: null, projectId: null },
    },
  );
}

afterEach(() => {
  closeOverlay();
  cleanup();
  vi.restoreAllMocks();
});

describe('SearchOverlay', () => {
  it('opens with a focused search input, loads initial results and project options', async () => {
    const slot = mountOverlay();

    const input = await slot.findByPlaceholderText('Search active and archived threads…');
    expect(document.activeElement).toBe(input);

    expect(await slot.findByText('Migrate auth middleware')).toBeTruthy();
    expect(slot.getByText('Archived palette audit')).toBeTruthy();
    expect(slot.getByText('Hybrid · 2,803 threads')).toBeTruthy();

    await waitFor(() => {
      const select = slot.getByLabelText('Filter by project');
      expect(select.textContent).toContain('Core Platform (14)');
      expect(select.textContent).toContain('Design System (6)');
    });

    const firstSearch = slot.rpcCalls.find(call => call.method === 'search');
    expect(firstSearch?.input).toEqual({
      query: '',
      lifecycle: 'all',
      projectId: null,
      limit: 20,
    });
  });

  it('debounces typed queries and renders title, Archived badge, project and highlighted snippet', async () => {
    const slot = mountOverlay(input => {
      if (input.query === 'contrast') {
        const hit = INITIAL_HITS[1];
        return makeOutput({
          hits: hit ? [hit] : [],
          mode: 'bm25',
          status: {
            ...DEFAULT_STATUS,
            embedderState: 'unavailable',
            embedderDetail: 'Local GGUF model missing',
          },
        });
      }
      return makeOutput();
    });

    const input = await slot.findByPlaceholderText('Search active and archived threads…');
    await slot.findByText('Migrate auth middleware');

    fireEvent.change(input, { target: { value: 'contrast' } });

    await waitFor(() => {
      expect(searchQueries(slot.rpcCalls)).toContain('contrast');
    });

    const listbox = slot.getByRole('listbox', { name: 'Search results' });
    const option = await within(listbox).findByRole('option');
    expect(within(option).getByText('Archived palette audit')).toBeTruthy();
    expect(within(option).getByText('Archived')).toBeTruthy();
    expect(within(option).getByText('Design System')).toBeTruthy();

    const marks = Array.from(slot.container.querySelectorAll('mark.ts-overlay-mark')).map(
      el => el.textContent,
    );
    expect(marks).toEqual(['archived', 'contrast']);

    const pill = slot.getByText('BM25 only · 2,803 threads');
    expect(pill.getAttribute('title')).toBe('Local GGUF model missing');
  });

  it('ignores stale responses when a newer search resolves first', async () => {
    const slow: { resolve: ((value: SearchOutput) => void) | null } = { resolve: null };
    const slot = mountOverlay(input => {
      if (input.query === 'slow' && input.lifecycle === 'all') {
        return new Promise<SearchOutput>(resolve => {
          slow.resolve = resolve;
        });
      }
      if (input.lifecycle === 'archived') {
        const hit = INITIAL_HITS[1];
        return makeOutput({ hits: hit ? [hit] : [] });
      }
      return makeOutput();
    });

    const input = await slot.findByPlaceholderText('Search active and archived threads…');
    await slot.findByText('Migrate auth middleware');

    fireEvent.change(input, { target: { value: 'slow' } });
    await waitFor(() => expect(slow.resolve).not.toBeNull());

    fireEvent.click(slot.getByRole('tab', { name: 'Archived' }));
    await waitFor(() => {
      expect(slot.queryByText('Migrate auth middleware')).toBeNull();
      expect(slot.getByText('Archived palette audit')).toBeTruthy();
    });

    slow.resolve?.(makeOutput({ hits: INITIAL_HITS[0] ? [INITIAL_HITS[0]] : [] }));
    await new Promise(resolve => {
      window.setTimeout(resolve, 20);
    });

    expect(slot.queryByText('Migrate auth middleware')).toBeNull();
    expect(slot.getByText('Archived palette audit')).toBeTruthy();
  });

  it('switches lifecycle filter and re-queries immediately with lifecycle="archived"', async () => {
    const slot = mountOverlay(input => {
      if (input.lifecycle === 'archived') {
        const hit = INITIAL_HITS[1];
        return makeOutput({ hits: hit ? [hit] : [] });
      }
      return makeOutput();
    });

    await slot.findByText('Migrate auth middleware');
    fireEvent.click(slot.getByRole('tab', { name: 'Archived' }));

    await waitFor(() => {
      const calls = searchInputs(slot.rpcCalls);
      expect(calls[calls.length - 1]).toMatchObject({ lifecycle: 'archived' });
    });

    expect(slot.getByRole('tab', { name: 'Archived' }).getAttribute('aria-selected')).toBe('true');
    expect(slot.queryByText('Migrate auth middleware')).toBeNull();
    expect(slot.getByText('Archived palette audit')).toBeTruthy();
  });

  it('navigates via toThread(id, { messageSeq }) and closes on Enter', async () => {
    const slot = mountOverlay();
    await slot.findByText('Migrate auth middleware');

    const input = slot.getByRole('combobox', { name: 'Search threads' });
    fireEvent.keyDown(input, { key: 'ArrowDown' });

    const listbox = slot.getByRole('listbox', { name: 'Search results' });
    const options = within(listbox).getAllByRole('option');
    expect(options[1]?.getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(input, { key: 'Enter' });

    expect(slot.navigateCalls).toEqual([
      {
        method: 'toThread',
        threadId: 'thr_beta',
        options: { messageSeq: 4 },
      },
    ]);
    expect(slot.queryByRole('dialog')).toBeNull();
  });

  it('navigates with split: true on Meta+Enter and closes', async () => {
    const slot = mountOverlay();
    await slot.findByText('Migrate auth middleware');

    const input = slot.getByRole('combobox', { name: 'Search threads' });
    fireEvent.keyDown(input, { key: 'Enter', metaKey: true });

    expect(slot.navigateCalls).toEqual([
      {
        method: 'toThread',
        threadId: 'thr_alpha',
        options: { split: true, messageSeq: 12 },
      },
    ]);
    expect(slot.queryByRole('dialog')).toBeNull();
  });

  it('inserts @thread:<id> into the active composer on Tab and closes', async () => {
    const slot = mountOverlay();
    await slot.findByText('Migrate auth middleware');

    const input = slot.getByRole('combobox', { name: 'Search threads' });
    fireEvent.keyDown(input, { key: 'Tab' });

    expect(slot.composer.text).toBe('@thread:thr_alpha ');
    expect(slot.composer.focusCount).toBe(1);
    expect(slot.queryByRole('dialog')).toBeNull();
  });

  it('copies @thread:<id> to clipboard and shows confirmation when active composer is null', async () => {
    installTestPluginRuntime();
    const runtimeHolder = globalThis as unknown as BbRuntimeHolder;
    const pluginSdkApp = runtimeHolder.__bbPluginRuntime?.pluginSdkApp;
    expect(pluginSdkApp).toBeDefined();
    vi.spyOn(pluginSdkApp!, 'experimental_useActiveComposer').mockReturnValue(null);

    const slot = mountOverlay();
    await slot.findByText('Migrate auth middleware');

    const input = slot.getByRole('combobox', { name: 'Search threads' });
    fireEvent.keyDown(input, { key: 'Tab' });

    expect(await slot.findByText('Copied @thread:thr_alpha')).toBeTruthy();
    expect(slot.experimental_clipboardWrites).toEqual([{ text: '@thread:thr_alpha' }]);

    await waitFor(() => {
      expect(slot.queryByRole('dialog')).toBeNull();
    });
  });

  it('closes the modal on Escape', async () => {
    const slot = mountOverlay();
    await slot.findByText('Migrate auth middleware');

    const input = slot.getByRole('combobox', { name: 'Search threads' });
    fireEvent.keyDown(input, { key: 'Escape' });

    expect(slot.queryByRole('dialog')).toBeNull();
  });

  it('clears the query via the Clear button and closes via the Close button', async () => {
    const slot = mountOverlay();
    const input = await slot.findByPlaceholderText('Search active and archived threads…');
    await slot.findByText('Migrate auth middleware');

    fireEvent.change(input, { target: { value: 'auth' } });
    const clearButton = slot.getByRole('button', { name: 'Clear search' });
    fireEvent.click(clearButton);

    await waitFor(() => {
      expect((input as HTMLInputElement).value).toBe('');
      const calls = searchInputs(slot.rpcCalls);
      expect(calls[calls.length - 1]?.query).toBe('');
    });

    fireEvent.click(slot.getByRole('button', { name: 'Close search' }));
    expect(slot.queryByRole('dialog')).toBeNull();
  });

  it('inserts @thread:<id> on row click in mention mode and exposes an Open button', async () => {
    const slot = mountOverlay(undefined, PROJECTS, 'mention');
    await slot.findByPlaceholderText('Search threads to mention…');
    const row = await slot.findByText('Migrate auth middleware');

    fireEvent.click(row);

    expect(slot.composer.text).toBe('@thread:thr_alpha ');
    expect(slot.composer.focusCount).toBe(1);
    expect(slot.queryByRole('dialog')).toBeNull();
    slot.unmount();

    const slot2 = mountOverlay(undefined, PROJECTS, 'mention');
    await slot2.findByText('Migrate auth middleware');
    fireEvent.click(slot2.getByRole('button', { name: 'Open Migrate auth middleware' }));

    expect(slot2.navigateCalls).toEqual([
      {
        method: 'toThread',
        threadId: 'thr_alpha',
        options: { messageSeq: 12 },
      },
    ]);
    expect(slot2.queryByRole('dialog')).toBeNull();
  });

  it('blurs input on Enter and avoids refocusing on filter tap for coarse pointers', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(pointer: coarse)',
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));

    const slot = mountOverlay();
    const input = await slot.findByPlaceholderText('Search active and archived threads…');
    await slot.findByText('Migrate auth middleware');

    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(document.activeElement).not.toBe(input);
    expect(slot.navigateCalls).toEqual([]);
    expect(slot.queryByRole('dialog')).not.toBeNull();

    const archivedTab = slot.getByRole('tab', { name: 'Archived' });
    archivedTab.focus();
    fireEvent.click(archivedTab);
    expect(document.activeElement).not.toBe(input);

    vi.unstubAllGlobals();
  });

  it('renders SearchPage as a full-screen search view without dialog chrome', async () => {
    const slot = mountPage();
    expect(slot.queryByRole('dialog')).toBeNull();
    expect(slot.queryByRole('button', { name: 'Close search' })).toBeNull();
    expect(slot.getByRole('search', { name: 'Search threads' })).toBeTruthy();

    const row = await slot.findByText('Migrate auth middleware');
    fireEvent.click(row);

    expect(slot.navigateCalls).toEqual([
      {
        method: 'toThread',
        threadId: 'thr_alpha',
        options: { messageSeq: 12 },
      },
    ]);
  });

  it('registers command, overlay, navPanel, and composer plusMenu in app.tsx', async () => {
    const loaded = await loadPluginApp(() => import('../../app.tsx'));
    expect(loaded.appOverlays.map(slot => slot.id)).toEqual(['search-overlay']);

    const command = loaded.commands.find(entry => entry.id === 'open');
    expect(command).toBeDefined();
    expect(command?.title).toBe('Search threads (semantic)');
    expect(command?.defaultShortcut).toMatchObject({ key: 'k', mod: true, shift: true });

    const navPanel = loaded.navPanels.find(entry => entry.id === 'search');
    expect(navPanel).toMatchObject({
      id: 'search',
      title: 'Semantic search',
      icon: 'Search',
      path: 'search',
    });

    expect(loaded.experimentalSidebarFooterItems).toEqual([]);

    const mentionCustomization = loaded.composerCustomizations.find(
      entry => entry.id === 'mention-thread',
    );
    const plusItem = mentionCustomization?.plusMenu?.[0];
    expect(plusItem).toMatchObject({
      id: 'mention-thread',
      label: 'Mention thread',
      icon: 'Search',
    });

    closeOverlay();
    await plusItem?.run({} as never);
    expect(getState()).toEqual({ open: true, mode: 'mention' });
  });
});
