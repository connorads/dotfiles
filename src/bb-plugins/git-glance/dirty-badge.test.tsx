// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import type { PluginSidebarThread } from '@get-bb/plugin-sdk/app';
import { loadPluginApp, renderSlot, type RenderedSlot } from '@get-bb/plugin-sdk/testing/app';
import type { Worktree, rpcContract } from './contracts.ts';

let slot: RenderedSlot | undefined;
afterEach(() => { slot?.lifecycle.unmount(); slot = undefined; });

function thread(id: string, environmentId: string | null, providerId: string | null = 'git-worktree'): PluginSidebarThread {
  return {
    id, projectId: 'p', title: id, titleFallback: null, displayTitle: id, parentThreadId: null, lifecycleOwnerThreadId: null,
    parentNotifications: 'auto', sourceThreadId: null, sectionId: null, originKind: null, originPluginId: null, providerId: 'test',
    status: 'idle', runtimeStatus: 'idle', queuedWork: 'none', hasPendingInteraction: false, indicator: 'none', indicatorLabel: null,
    activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: 0 },
    isUnread: false, isPinned: false, pinnedAt: null, pinSortKey: null, isArchived: false, archivedAt: null, href: '/', isHidden: false,
    environment: environmentId ? { id: environmentId, providerId, name: null, branchName: null,
      path: null, isWorktree: true, workspaceDisplayKind: null } : null,
    experimental_workEnvironmentIds: ['extra'], host: null, createdAt: 0, updatedAt: 0, lastReadAt: null, latestAttentionAt: 0,
    experimental_statusChangedAt: 0,
  };
}

async function rows(threads: PluginSidebarThread[], answers: Record<string, Worktree>) {
  const app = await loadPluginApp(() => import('./app.tsx'));
  const item = app.threadRowMetadata.find(({ id }) => id === 'dirty-worktree');
  if (!item?.useData) throw new Error('Missing worktree badge collector');
  expect(item.order).toBe(0);
  const Badge = item.component;
  const useData = item.useData.bind(item);
  function List() {
    const data = useData({ threads });
    return <>{threads.map(row => <div key={row.id} data-testid={row.id}><Badge thread={row} data={data} /></div>)}</>;
  }
  slot = renderSlot<object, Pick<typeof rpcContract, 'worktrees'>>({ component: List }, {}, {
    rpc: { worktrees: ({ keys }) => Object.fromEntries(keys.map(key => [key, answers[key] ?? { state: 'unknown' }])) },
  });
  return slot;
}

const dirt = { files: 3, staged: 1, unstaged: 0, conflicted: 0, untracked: 2, operation: null };
it('batches shared worktrees, skips project rows and updates accessible badges on invalidation', async () => {
  const answers: Record<string, Worktree> = { a: { state: 'dirty', dirt }, b: { state: 'clean' }, c: { state: 'unknown' } };
  const list = await rows([thread('first', 'a'), thread('second', 'a'), thread('clean', 'b'), thread('unknown', 'c'),
    thread('project', 'd', null), thread('none', null)], answers);
  const badges = await list.findAllByText('3 dirty');
  expect(badges).toHaveLength(2);
  for (const badge of badges) {
    expect(badge.dataset.tone).toBe('warn');
    expect(badge.getAttribute('role')).toBe('img');
    expect(badge.title).toContain('3 uncommitted files');
    expect(badge.getAttribute('aria-label')).toBe(badge.title);
  }
  for (const id of ['clean', 'unknown', 'project', 'none']) expect(list.getByTestId(id).textContent).toBe('');
  expect(list.inspection.rpcCalls.map(call => call.input)).toEqual([{ keys: ['a', 'b', 'c'] }]);
  answers.b = { state: 'dirty', dirt: { ...dirt, operation: 'merge' } };
  await list.behavior.experimental_invalidateRpc(['worktree:b']);
  expect((await list.findByText('Merge · 3')).dataset.tone).toBe('danger');
  answers.b = { state: 'clean' };
  await list.behavior.experimental_invalidateRpc(['worktree:b']);
  await expect.poll(() => list.getByTestId('clean').textContent).toBe('');
});
