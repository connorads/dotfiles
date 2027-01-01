// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { defineRpcContract } from '@get-bb/plugin-sdk';
import type { PluginSidebarThread } from '@get-bb/plugin-sdk/app';
import { loadPluginApp, renderSlot, type RenderedSlot } from '@get-bb/plugin-sdk/testing/app';
import { z } from 'zod';

const prContract = defineRpcContract({
  pullRequests: {
    input: z.object({ keys: z.array(z.string()) }),
    output: z.record(z.string(), z.unknown()),
  },
});

let slot: RenderedSlot | undefined;
afterEach(() => { slot?.lifecycle.unmount(); slot = undefined; });

function thread(id: string, environmentId: string | null): PluginSidebarThread {
  return {
    id, projectId: 'p', title: id, titleFallback: null, displayTitle: id, parentThreadId: null, lifecycleOwnerThreadId: null,
    parentNotifications: 'auto', sourceThreadId: null, sectionId: null, originKind: null, originPluginId: null, providerId: 'test',
    status: 'idle', runtimeStatus: 'idle', queuedWork: 'none', hasPendingInteraction: false, indicator: 'none', indicatorLabel: null,
    activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: 0 },
    isUnread: false, isPinned: false, pinnedAt: null, pinSortKey: null, isArchived: false, archivedAt: null, href: '/', isHidden: false,
    environment: environmentId ? { id: environmentId, providerId: 'git-worktree', name: null, branchName: null,
      path: null, isWorktree: true, workspaceDisplayKind: null } : null,
    experimental_workEnvironmentIds: [], host: null, createdAt: 0, updatedAt: 0, lastReadAt: null, latestAttentionAt: 0,
    experimental_statusChangedAt: 0,
  };
}

it('shows the repo name before PR badges only for rows with an available PR', async () => {
  const app = await loadPluginApp(() => import('./app.tsx'));
  const dirty = app.threadRowMetadata.find(({ id }) => id === 'dirty-worktree');
  const item = app.threadRowMetadata.find(({ id }) => id === 'pr-repo');
  if (!item?.useData) throw new Error('Missing pr-repo collector');
  expect(item.order).toBeGreaterThan(dirty?.order ?? -1);
  const Badge = item.component;
  const useData = item.useData.bind(item);
  const threads = [
    thread('pr-one', 'e1'),
    thread('pr-two', 'e1'),
    thread('absent', 'e2'),
    thread('unavailable', 'e3'),
    thread('none', null),
  ];
  function List() {
    const data = useData({ threads });
    return <>{threads.map(row => <div key={row.id} data-testid={row.id}><Badge thread={row} data={data} /></div>)}</>;
  }
  slot = renderSlot<object, typeof prContract>({ component: List }, {}, {
    rpc: {
      pullRequests: ({ keys }) => Object.fromEntries(keys.map(key => {
        if (key === 'e1') return [key, { outcome: 'available', pullRequest: { url: 'https://github.com/acme/example-web/pull/374' } }];
        if (key === 'e2') return [key, { outcome: 'absent' }];
        return [key, { outcome: 'unavailable', message: 'offline' }];
      })),
    },
  });
  const repos = await slot.findAllByText('example-web');
  expect(repos).toHaveLength(2);
  for (const el of repos) expect(el.title).toBe('acme/example-web');
  for (const id of ['absent', 'unavailable', 'none']) expect(slot.getByTestId(id).textContent).toBe('');
  expect(slot.inspection.rpcCalls.map(call => call.input)).toEqual([{ keys: ['e1', 'e2', 'e3'] }]);
});
