import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { Change, Dirt, WorkingFile, WorkingState } from '../contracts.ts';
import { parseNumstat, parseStatus } from './porcelain.ts';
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

// Share four slots across sidebar and archive probes on this host. Start the deadline on admission.
const waiting: (() => void)[] = [];
let active = 0;
async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (active < 4) active++;
  else await new Promise<void>(resolve => waiting.push(resolve));
  try {
    return await fn();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}

export async function probeDirt(root: string, signal: AbortSignal): Promise<Dirt> {
  return withSlot(async () => {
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
  });
}

const workingFileCap = 500;

export async function probeWorkingState(root: string, signal: AbortSignal, home?: string): Promise<WorkingState | null> {
  return withSlot(async () => {
    signal.throwIfAborted();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
    const repo = await resolveRepo(root, home, deadline);
    if (!repo) return null;
    const baseArgs = [...repo.select, '-c', 'diff.autoRefreshIndex=false'];
    const [status, unstaged] = await Promise.all([
      run(repo.cwd, [...baseArgs, 'status', '--porcelain=v2', '--untracked-files=all', '-z'], [0], deadline),
      repo.kind === 'dotfiles'
        ? run(repo.cwd, [...baseArgs, 'diff', '--numstat', '-z'], [0], deadline)
        : Promise.resolve(null),
    ]);
    deadline.throwIfAborted();
    const unstagedStats = unstaged ? parseNumstat(unstaged.stdout) : null;
    const byPath = new Map<string, string[]>();
    for (const change of parseStatus(status.stdout).changes) {
      if (repo.kind === 'dotfiles' && change.area === 'unstaged' && !unstagedStats?.has(change.path)) continue;
      const list = byPath.get(change.path) ?? [];
      list.push(`${change.area}:${change.code}`);
      byPath.set(change.path, list);
    }
    const paths = [...byPath.keys()].sort((a, b) => a.localeCompare(b)).slice(0, workingFileCap);
    const files: WorkingFile[] = await Promise.all(paths.map(async path => {
      const codes = (byPath.get(path) ?? []).sort().join(',');
      const stat = await lstat(join(repo.cwd, path)).catch(() => null);
      const stamp = stat ? `${Math.trunc(stat.mtimeMs)}:${stat.size}` : 'missing';
      return { path, signature: `${codes}|${stamp}` };
    }));
    return { kind: repo.kind, name: repo.name, root: repo.cwd, files };
  });
}
