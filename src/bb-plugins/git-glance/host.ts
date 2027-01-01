import { experimental_defineHostEntry } from '@get-bb/plugin-sdk';
import { hostContract, hostSignals, type OpRequest } from './contracts.ts';
import { browseFolders, findRepositories, resolveCheckout, selectFolder } from './src/folders.ts';
import { createMonitor, type Monitor } from './src/monitor.ts';
import { commitDetail, diff, resolveRepo, type Repo } from './src/repo.ts';
import { listBranches, switchBranch } from './src/branches.ts';
import { probeDirt, probeWorkingState, tally } from './src/dirt.ts';
import { discard } from './src/discard.ts';
import { review, editIndex, createCommit } from './src/index-edit.ts';
import { generateMessage } from './src/message-draft.ts';
import { realpath } from 'node:fs/promises';
import { stashAction } from './src/stashes.ts';
import type { OpOptions, OpResult } from './src/spawn.ts';
import { sync } from './src/sync.ts';
import { findCommit } from './src/find-commit.ts';

interface CheckoutMonitor extends Monitor { cwd: string }
const monitors = new Map<string, Promise<CheckoutMonitor | null>>();
const syncing = new Set<string>();
async function required(root: string): Promise<Repo> {
  const repo = await resolveRepo(root);
  if (!repo) throw new Error(`${root} is not a git repository.`);
  return repo;
}
const remoteTimeoutMs = 3 * 60_000;
const localTimeoutMs = 60_000;
const progressEveryMs = 150;

function perform(repo: Repo, request: OpRequest, options: OpOptions): Promise<OpResult> {
  switch (request.kind) {
    case 'stage': case 'unstage': return editIndex(repo, request, options);
    case 'create-commit': return createCommit(repo, request, options);
    case 'fetch': case 'pull': case 'push': return sync(repo, request.kind, options);
    case 'switch': return switchBranch(repo, request.branch, request.track, options);
    case 'stash-apply': return stashAction(repo, 'apply', request.sha, options);
    case 'stash-pop': return stashAction(repo, 'pop', request.sha, options);
    case 'stash-drop': return stashAction(repo, 'drop', request.sha, options);
    case 'discard': return discard(repo, request.path, request.area, options);
  }
}

export default experimental_defineHostEntry({
  contract: hostContract,
  experimental_signals: hostSignals,
  handlers: {
    checkout: async ({ root }) => ({ root: await resolveCheckout(root) }),
    generateMessage: async ({ root, head, index, draftKey, model, executable }, context) => {
      const repo = await required(root);
      if (await realpath(repo.gitDir) !== draftKey) throw new Error('Repository changed. Review the index again.');
      return generateMessage(repo, { head, index }, { model, executable,
        signal: AbortSignal.any([context.signal, context.lifecycle.signal]) });
    },
    folders: ({ root, path }) => browseFolders(root, path),
    repositories: ({ root, path }) => findRepositories(root, path),
    select: async ({ root, path, worktree }) => ({ root: await selectFolder(root, path, worktree) }),
    watch: async ({ root }, context) => {
      let monitor = monitors.get(root);
      if (!monitor) {
        monitor = resolveRepo(root).then(async repo => {
          if (!repo) return null;
          const live = await createMonitor(repo, {
            // Watch callbacks outlive this call. Signals still reach the server.
            watch: (options, listener) => context.experimental_watch(options, listener),
            publish: next => { void context.experimental_emitSignal('snapshot', { root, snapshot: next }); },
            log: message => console.warn(`[git-glance] ${message}`),
          });
          return { ...live, cwd: repo.cwd };
        });
        monitors.set(root, monitor);
        monitor.catch(() => monitors.delete(root));
      }
      const ready = await monitor;
      return ready ? ready.current() : { kind: 'none' as const };
    },
    dirt: async ({ root }, context) => {
      // Give a resolved monitor one turn, without waiting for a watch that is still starting.
      const monitor = monitors.get(root);
      if (monitor) {
        const ready = await Promise.race([monitor.catch(() => null), new Promise<null>(resolve => setImmediate(resolve, null))]);
        const live = ready?.cwd === root ? ready.current() : null;
        if (live?.kind === 'repo' && live.hidden === 0) return tally(live.changes, live.operation);
      }
      return probeDirt(root, AbortSignal.any([context.signal, context.lifecycle.signal]));
    },
    workingState: ({ root }, context) =>
      probeWorkingState(root, AbortSignal.any([context.signal, context.lifecycle.signal])),
    unwatch: async ({ root }) => {
      const monitor = monitors.get(root);
      monitors.delete(root);
      await (await monitor?.catch(() => null))?.dispose();
      return {};
    },
    diff: async ({ root, ...input }) => diff(await required(root), input),
    commit: async ({ root, sha }) => commitDetail(await required(root), sha),
    findCommit: ({ roots, sha }, context) => findCommit(roots, sha, AbortSignal.any([context.signal, context.lifecycle.signal])),
    review: async ({ root }) => review(await required(root)),
    branches: async ({ root }) => listBranches(await required(root)),
    run: async ({ root, request, opId }, context) => {
      const repo = await resolveRepo(root);
      if (!repo) return { ok: false as const, failure: { reason: 'unknown' as const, message: `${root} is not a git repository.` } };
      const lock = await realpath(repo.gitDir);
      if (syncing.has(lock)) return { ok: false as const, failure: { reason: 'locked' as const, message: 'Another operation is running here.' } };
      syncing.add(lock);
      // Hold watcher refreshes: a pull or switch rewrites many files; one refresh at the end is enough.
      const monitor = await monitors.get(root)?.catch(() => null);
      monitor?.hold();
      let sent = 0;
      try {
        const remote = request.kind === 'fetch' || request.kind === 'pull' || request.kind === 'push';
        return await perform(repo, request, { signal: context.signal, timeoutMs: request.kind === 'create-commit' ? 10 * 60_000 : remote ? remoteTimeoutMs : localTimeoutMs, onProgress: progress => {
          if (Date.now() - sent < progressEveryMs && progress.percent !== 100) return;
          sent = Date.now();
          void context.experimental_emitSignal('progress', { root, opId, progress });
        } });
      } finally {
        syncing.delete(lock);
        monitor?.release();
      }
    },
  },
  dispose: async () => {
    await Promise.all([...monitors.values()].map(async monitor => (await monitor.catch(() => null))?.dispose()));
    monitors.clear();
  },
});
