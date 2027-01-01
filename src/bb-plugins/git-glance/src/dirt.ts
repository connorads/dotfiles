import { realpath } from 'node:fs/promises';
import type { Change, Dirt } from '../contracts.ts';
import { parseStatus } from './porcelain.ts';
import { operation, resolveRepo, run } from './repo.ts';

export function tally(changes: readonly Change[], current: Dirt['operation']): Dirt {
  const paths = new Set<string>();
  const counts = { conflicted: 0, staged: 0, unstaged: 0, untracked: 0 };
  for (const { path, area } of changes) {
    paths.add(path);
    counts[area]++;
  }
  return { files: paths.size, ...counts, operation: current };
}

// Share four slots across sidebar requests on this host. Start the deadline on admission.
const waiting: (() => void)[] = [];
let active = 0;
export async function probeDirt(root: string, signal: AbortSignal): Promise<Dirt> {
  if (active < 4) active++;
  else await new Promise<void>(resolve => waiting.push(resolve));
  try {
    signal.throwIfAborted();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
    const repo = await resolveRepo(root, undefined, deadline);
    // Without its .git file a worktree can resolve to an enclosing repository.
    if (repo?.kind !== 'repo' || await realpath(repo.cwd) !== await realpath(root)) throw new Error(`${root} is not a checkout.`);
    const [status, current] = await Promise.all([
      run(repo.cwd, ['-c', 'diff.autoRefreshIndex=false', 'status', '--porcelain=v2', '--untracked-files=all', '-z'], [0], deadline),
      operation(repo.gitDir),
    ]);
    deadline.throwIfAborted();
    return tally(parseStatus(status.stdout).changes, current);
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}
