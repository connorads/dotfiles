// Host-side: find the checkout's repository and run git in it.
import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { gitEnv } from './git-env.ts';
import { globalFlags } from './scope.ts';

export interface Repo {
  kind: 'repo' | 'dotfiles';
  name: string;
  /** Directory git runs in: the work tree's top level. */
  cwd: string;
  /** Options that select the repository, before the subcommand. */
  select: string[];
  /** Repository variables for every command, such as a turn record's object folders. */
  env?: Record<string, string>;
}

function run(cwd: string, args: string[], okCodes: readonly number[] = [0], { env = {}, input }: { env?: Record<string, string>; input?: string } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    // GIT_OPTIONAL_LOCKS=0 skips optional index writes; `git diff` ignores it, hence diff.autoRefreshIndex=false in globalFlags.
    const child = execFile('git', args, {
      cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 20_000,
      env: gitEnv({ GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', ...env }),
    }, (error, stdout, stderr) => {
      const code = error ? typeof error.code === 'number' ? error.code : -1 : 0;
      if (okCodes.includes(code)) resolve(stdout);
      else reject(new Error(stderr.trim() || error?.message || `git ${args[0]} failed`));
    });
    // Git may exit before it has read everything; its exit code says why.
    child.stdin?.on('error', () => {});
    if (input !== undefined) child.stdin?.end(input);
  });
}
export const git = (repo: Repo, args: string[], okCodes?: readonly number[], input?: string) =>
  run(repo.cwd, [...repo.select, ...globalFlags, ...args], okCodes, { env: repo.env, input });

const trimSlash = (path: string) => path.length > 1 ? path.replace(/\/+$/, '') : path;

/**
 * The checkout's repository, or the bare dotfiles repository when the checkout
 * is the home directory and no repository encloses it (the `lgdf` fallback).
 */
export async function resolveRepo(root: string, home: string): Promise<Repo | null> {
  const top = await run(root, ['rev-parse', '--show-toplevel']).then(out => out.trim(), () => null);
  if (top) return { kind: 'repo', name: basename(top), cwd: top, select: [] };
  const dotfiles = join(home, 'git', 'dotfiles');
  if (trimSlash(root) !== trimSlash(home) || !await access(join(dotfiles, 'HEAD')).then(() => true, () => false)) return null;
  return { kind: 'dotfiles', name: 'dotfiles', cwd: home, select: [`--git-dir=${dotfiles}`, `--work-tree=${home}`] };
}

/** Run `task` over `items` with at most `limit` in flight, keeping order. */
export async function mapLimited<T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length });
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const index = next++; results[index] = await task(items[index]!); }
  }));
  return results;
}
