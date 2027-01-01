import { defineRpcContract } from '@get-bb/plugin-sdk';
import { experimental_useRpcKeyedQuery, type ExperimentalThreadRowMetadataDataInput,
  type ExperimentalThreadRowMetadataProps } from '@get-bb/plugin-sdk/app';
import { z } from 'zod';
import { parsePullRequestRepo } from './src/format.ts';

const prLimit = 200;

const pullRequestRow = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('available'), pullRequest: z.object({ url: z.string() }) }),
  z.object({ outcome: z.literal('absent') }),
  z.object({ outcome: z.literal('unavailable') }),
]);

const githubPrStatus = defineRpcContract({
  pullRequests: {
    input: z.object({ keys: z.array(z.string()) }),
    output: z.record(z.string(), pullRequestRow),
  },
});

type PullRequestRows = Record<string, z.infer<typeof pullRequestRow>> | undefined;

export function usePullRequestRepos({ threads }: ExperimentalThreadRowMetadataDataInput): PullRequestRows {
  const ids = new Set<string>();
  for (const thread of threads) {
    const id = thread.environment?.id;
    if (id) ids.add(id);
    if (ids.size === prLimit) break;
  }
  return experimental_useRpcKeyedQuery({
    pluginId: 'bb--github-pr-status',
    contract: githubPrStatus,
    method: 'pullRequests',
    keys: [...ids],
    enabled: ids.size > 0,
  }).data;
}

export function PrRepoBadge({ thread, data }: ExperimentalThreadRowMetadataProps<PullRequestRows>) {
  const id = thread.environment?.id;
  const row = id ? data?.[id] : undefined;
  if (row?.outcome !== 'available') return null;
  const repo = parsePullRequestRepo(row.pullRequest.url);
  if (!repo) return null;
  return <span className="gg-pr-repo" title={`${repo.owner}/${repo.repo}`}>{repo.repo}</span>;
}
