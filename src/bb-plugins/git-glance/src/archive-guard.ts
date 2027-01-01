import type { WorkingFile, WorkingState } from '../contracts.ts';

export interface ArchiveThread {
  readonly id: string;
  readonly title?: string | null;
  readonly titleFallback?: string | null;
  readonly environmentId?: string | null;
  readonly parentThreadId?: string | null;
  readonly visibility?: string | null;
}

export interface ArchiveEnvironment {
  readonly hostId: string;
  readonly path: string;
  readonly exclusiveWorktree: boolean;
}

export interface ArchiveAlert {
  readonly threadId: string;
  readonly title: string;
  readonly body: string;
  readonly repoName: string;
  readonly paths: readonly string[];
}

export interface ArchiveGuardDeps {
  readonly enabled: () => Promise<boolean>;
  readonly resolveEnvironment: (environmentId: string) => Promise<ArchiveEnvironment | null>;
  readonly probe: (env: ArchiveEnvironment) => Promise<WorkingState | null>;
  readonly notify: (alert: ArchiveAlert) => Promise<void>;
  readonly warn: (message: string, cause?: unknown) => void;
}

interface TrackedThread {
  checkoutKey: string;
  repoName: string;
  turnBefore: Map<string, string> | null;
  touched: Set<string>;
}

const maxTrackedThreads = 512;

export function toSignatureMap(files: readonly WorkingFile[]): Map<string, string> {
  return new Map(files.map(file => [file.path, file.signature]));
}

/** Paths that appeared or changed signature between two snapshots. */
export function diffWorkingFiles(before: ReadonlyMap<string, string>, after: readonly WorkingFile[]): string[] {
  const changed: string[] = [];
  for (const file of after) {
    if (before.get(file.path) !== file.signature) changed.push(file.path);
  }
  return changed;
}

export function formatArchiveAlert(thread: ArchiveThread, repoName: string, paths: readonly string[]): ArchiveAlert {
  const rawTitle = (thread.title ?? thread.titleFallback ?? thread.id).trim();
  const threadTitle = rawTitle.length > 60 ? `${rawTitle.slice(0, 57)}...` : rawTitle;
  const shown = paths.slice(0, 3).join(', ');
  const overflow = paths.length > 3 ? `, +${paths.length - 3} more` : '';
  const noun = paths.length === 1 ? 'uncommitted file' : 'uncommitted files';
  return {
    threadId: thread.id,
    title: `Uncommitted edits in ${repoName}`,
    body: `Archived "${threadTitle}" with ${paths.length} ${noun}: ${shown}${overflow}.`,
    repoName,
    paths,
  };
}

function isTrackable(thread: ArchiveThread): boolean {
  if (!thread.environmentId) return false;
  if (thread.parentThreadId) return false;
  if (thread.visibility === 'hidden') return false;
  return true;
}

export function createArchiveGuard(deps: ArchiveGuardDeps) {
  const tracked = new Map<string, TrackedThread>();
  const chains = new Map<string, Promise<void>>();

  function remember(threadId: string, entry: TrackedThread): void {
    tracked.delete(threadId);
    tracked.set(threadId, entry);
    if (tracked.size > maxTrackedThreads) {
      const oldest = tracked.keys().next().value;
      if (oldest !== undefined) tracked.delete(oldest);
    }
  }

  function enqueue(threadId: string, task: () => Promise<void>): Promise<void> {
    const prev = chains.get(threadId) ?? Promise.resolve();
    const next = prev.then(task, task).catch(cause => {
      deps.warn(`Archive dirty check failed for ${threadId}`, cause);
    });
    const settled = next.finally(() => {
      if (chains.get(threadId) === settled) chains.delete(threadId);
    });
    chains.set(threadId, settled);
    return settled;
  }

  async function probeThread(thread: ArchiveThread): Promise<{ env: ArchiveEnvironment; key: string; state: WorkingState } | null> {
    if (!thread.environmentId) return null;
    const env = await deps.resolveEnvironment(thread.environmentId);
    if (!env) return null;
    const state = await deps.probe(env);
    if (!state) return null;
    return { env, key: `${env.hostId}:${state.root}`, state };
  }

  return {
    onActive(thread: ArchiveThread): Promise<void> {
      if (!isTrackable(thread)) return Promise.resolve();
      return enqueue(thread.id, async () => {
        const result = await probeThread(thread);
        if (!result) return;
        const existing = tracked.get(thread.id);
        const touched = existing && existing.checkoutKey === result.key ? existing.touched : new Set<string>();
        remember(thread.id, {
          checkoutKey: result.key,
          repoName: result.state.name,
          turnBefore: toSignatureMap(result.state.files),
          touched,
        });
      });
    },

    onTurnEnd(thread: ArchiveThread): Promise<void> {
      if (!isTrackable(thread)) return Promise.resolve();
      return enqueue(thread.id, async () => {
        const entry = tracked.get(thread.id);
        if (!entry?.turnBefore) return;
        const result = await probeThread(thread);
        if (!result || result.key !== entry.checkoutKey) {
          entry.turnBefore = null;
          return;
        }
        for (const path of diffWorkingFiles(entry.turnBefore, result.state.files)) {
          entry.touched.add(path);
        }
        entry.repoName = result.state.name;
        entry.turnBefore = null;
      });
    },

    onArchived(thread: ArchiveThread): Promise<void> {
      if (!isTrackable(thread)) {
        tracked.delete(thread.id);
        return Promise.resolve();
      }
      return enqueue(thread.id, async () => {
        const entry = tracked.get(thread.id);
        tracked.delete(thread.id);
        if (!await deps.enabled()) return;
        const result = await probeThread(thread);
        if (!result) return;

        const currentPaths = new Set(result.state.files.map(file => file.path));
        if (currentPaths.size === 0) return;

        let stranded: string[];
        if (entry && entry.checkoutKey === result.key) {
          if (entry.turnBefore) {
            for (const path of diffWorkingFiles(entry.turnBefore, result.state.files)) {
              entry.touched.add(path);
            }
          }
          stranded = [...entry.touched].filter(path => currentPaths.has(path)).sort((a, b) => a.localeCompare(b));
        } else if (result.env.exclusiveWorktree) {
          // Plugin reloaded mid-session: an exclusive managed worktree still owns all its dirty files.
          stranded = [...currentPaths].sort((a, b) => a.localeCompare(b));
        } else {
          // Shared checkout without per-thread history: never blame sibling dirt.
          return;
        }

        if (stranded.length === 0) return;
        await deps.notify(formatArchiveAlert(thread, result.state.name, stranded));
      });
    },

    onDeleted(thread: ArchiveThread): void {
      tracked.delete(thread.id);
    },
  };
}
