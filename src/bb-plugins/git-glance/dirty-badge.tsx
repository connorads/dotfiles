import { experimental_Icon as Icon, experimental_useRpcKeyedQuery, type ExperimentalThreadRowMetadataDataInput,
  type ExperimentalThreadRowMetadataProps, type PluginSidebarThread } from '@get-bb/plugin-sdk/app';
import { rpcContract, worktreeLimit, type Worktree } from './contracts.ts';
import { describeDirt } from './src/format.ts';

function worktreeId({ environment }: PluginSidebarThread) {
  return environment?.providerId === 'git-worktree' ? environment.id : null;
}

export function useWorktrees({ threads }: ExperimentalThreadRowMetadataDataInput) {
  const ids = new Set<string>();
  for (const thread of threads) {
    const id = worktreeId(thread);
    if (id) ids.add(id);
    if (ids.size === worktreeLimit) break;
  }
  return experimental_useRpcKeyedQuery({ contract: rpcContract, method: 'worktrees', keys: [...ids], enabled: ids.size > 0 }).data;
}

export function DirtyBadge({ thread, data }: ExperimentalThreadRowMetadataProps<Record<string, Worktree> | undefined>) {
  const id = worktreeId(thread);
  const row = id ? data?.[id] : undefined;
  if (row?.state !== 'dirty') return null;
  const { text, title, danger } = describeDirt(row.dirt);
  return <span className="gg-dirty" role="img" title={title} aria-label={title} data-tone={danger ? 'danger' : 'warn'}>
    <Icon name="AlertTriangle" className="size-3" aria-hidden />{text}
  </span>;
}
