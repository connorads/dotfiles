// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PluginThreadHeaderActionProps } from '@get-bb/plugin-sdk';
import { loadPluginApp, renderSlot, type RenderedSlot } from '@get-bb/plugin-sdk/testing/app';
import type { FetchHealth, Repo, rpcContract } from './contracts.ts';

const repo: Repo = {
  kind: 'repo', name: 'example', branch: { head: 'feat/polish', oid: 'abcdef1234567890abcdef1234567890abcdef12', upstream: 'origin/feat/polish', ahead: 0, behind: 0 },
  operation: null, remotes: ['origin'], stashes: [], hidden: 0, commits: [],
  changes: [{ path: 'README.md', origPath: null, area: 'conflicted', code: 'U', added: null, removed: null }],
};
const offline: FetchHealth = { lastSucceededAt: null, failure: { reason: 'network', message: 'Could not resolve host' } };

let slot: RenderedSlot | undefined;
beforeEach(() => { vi.stubGlobal('CSS', { escape: (value: string) => value }); });
afterEach(() => { slot?.lifecycle.unmount(); slot = undefined; vi.unstubAllGlobals(); });

async function chip(snapshot: Repo, fetch: FetchHealth, isCompactViewport = false) {
  const app = await loadPluginApp(() => import('./app.tsx'));
  slot = renderSlot<PluginThreadHeaderActionProps, Pick<typeof rpcContract, 'watch' | 'unwatch'>>(app.threadHeaderActions[0]!,
    { threadId: crypto.randomUUID(), projectId: 'project-example', isCompactViewport },
    { rpc: { watch: () => ({ root: '/trees/example', selected: false, snapshot, op: null, fetch }), unwatch: () => ({}) } });
  return slot.findByRole('button', { name: /^Git: / });
}

it('keeps conflicts critical on the chip when the remote cannot be reached', async () => {
  const button = await chip(repo, offline);
  expect(button.dataset.tone).toBe('danger');
  expect(button.title).toContain('Fetch failed');
});

it('warns on the chip when only the fetch failed', async () => {
  expect((await chip({ ...repo, changes: [] }, offline)).dataset.tone).toBe('warn');
});

it('names the operation in progress, and otherwise the branch exactly as Git spells it', async () => {
  expect((await chip({ ...repo, operation: 'rebase' }, offline)).textContent).toBe('Rebase· 1');
  slot?.lifecycle.unmount();
  expect((await chip(repo, offline)).textContent).toBe('feat/polish· 1');
});

it('shows the file count without a leading dot when it stands alone', async () => {
  expect((await chip(repo, offline, true)).textContent).toBe('1');
});
