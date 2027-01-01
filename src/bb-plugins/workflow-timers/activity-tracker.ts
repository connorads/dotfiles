export interface ActivityEventThread {
  readonly id: string;
  readonly visibility: string;
  readonly originPluginId: string | null;
  readonly lifecycleOwnerThreadId: string | null;
}

export interface Discovery {
  readonly threadIds: readonly string[];
  /** False when any of the lists could not be read. */
  readonly complete: boolean;
}

export interface WorkflowActivityPort {
  hasActiveRuns(threadId: string): Promise<boolean>;
  listInitialCandidateThreadIds(): Promise<Discovery>;
  /** Called after each attempt. Runs may be missing until one is complete. */
  reportDiscovery(complete: boolean): void;
  publishActiveThreads(threadIds: readonly string[]): void;
}

export interface WorkflowActivityTracker {
  checkThread(threadId: string): Promise<void>;
  seed(): Promise<void>;
  listActiveThreadIds(): string[];
  dispose(): void;
}

export interface TrackerOptions {
  readonly pollIntervalMs?: number;
  readonly seedConcurrency?: number;
}

const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_SEED_CONCURRENCY = 8;

/**
 * Hidden workflow workers point back to their origin thread via `lifecycleOwnerThreadId`.
 * Visible threads map to themselves so runs are detected before their first worker spawns
 * and cleared when completion notifications arrive on the origin thread.
 */
export function originThreadIdFromEvent(thread: ActivityEventThread): string | null {
  if (thread.originPluginId === 'workflows') {
    return thread.lifecycleOwnerThreadId || null;
  }
  if (thread.visibility !== 'hidden') {
    return thread.id || null;
  }
  return null;
}

export function createWorkflowActivityTracker(
  port: WorkflowActivityPort,
  options: TrackerOptions = {},
): WorkflowActivityTracker {
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const seedConcurrency = Math.max(1, options.seedConcurrency ?? DEFAULT_SEED_CONCURRENCY);

  const active = new Set<string>();
  /** Origins whose last check failed. Polling retries them even with no known active run. */
  const unresolved = new Set<string>();
  const inFlight = new Map<string, Promise<void>>();
  /** The one check that follows the one in flight, shared by everyone who asked meanwhile. */
  const queued = new Map<string, Promise<void>>();
  /** Candidates from earlier attempts, which a retry need not check again. */
  const discovered = new Set<string>();
  let discovery: 'idle' | 'reading' | 'incomplete' = 'idle';
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;
  let lastPublishedKey = '';

  function sortedActive(): string[] {
    return Array.from(active).sort();
  }

  function syncPollTimer() {
    if (disposed || (active.size + unresolved.size === 0 && discovery === 'idle')) {
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      return;
    }
    if (pollTimer === null) {
      pollTimer = setInterval(() => {
        for (const threadId of new Set([...active, ...unresolved])) {
          void checkThread(threadId);
        }
        if (discovery === 'incomplete') void seed();
      }, pollIntervalMs);
    }
  }

  function publishIfChanged() {
    if (disposed) return;
    const ids = sortedActive();
    const key = ids.join('\0');
    if (key === lastPublishedKey) return;
    lastPublishedKey = key;
    port.publishActiveThreads(ids);
  }

  async function runSingleCheck(threadId: string, suppressPublish: boolean): Promise<void> {
    try {
      const isActive = await port.hasActiveRuns(threadId);
      if (disposed) return;
      unresolved.delete(threadId);
      if (isActive) active.add(threadId);
      else active.delete(threadId);
    } catch {
      // Keep last known state across transient RPC failures; the next event or poll retries.
      unresolved.add(threadId);
    }
    syncPollTimer();
    if (!suppressPublish) publishIfChanged();
  }

  function checkThread(threadId: string, suppressPublish = false): Promise<void> {
    if (disposed || !threadId) return Promise.resolve();
    const existing = inFlight.get(threadId);
    if (existing) {
      // The check in flight may already hold an older answer, so this caller waits for the next one.
      const next = queued.get(threadId) ?? existing.then(() => {
        queued.delete(threadId);
        return checkThread(threadId);
      });
      queued.set(threadId, next);
      return next;
    }
    const task = runSingleCheck(threadId, suppressPublish).finally(() => { inFlight.delete(threadId); });
    inFlight.set(threadId, task);
    return task;
  }

  async function seed(): Promise<void> {
    if (disposed || discovery === 'reading') return;
    discovery = 'reading';
    const { threadIds, complete } = await port.listInitialCandidateThreadIds().catch((): Discovery => ({ threadIds: [], complete: false }));
    if (disposed) return;
    const uniqueIds = Array.from(new Set(threadIds)).filter(id => id && !discovered.has(id));
    for (const id of uniqueIds) discovered.add(id);
    await checkAll(uniqueIds);
    if (disposed) return;
    discovery = complete ? 'idle' : 'incomplete';
    syncPollTimer();
    publishIfChanged();
    port.reportDiscovery(complete);
  }

  async function checkAll(uniqueIds: readonly string[]) {
    let cursor = 0;
    const workerCount = Math.min(seedConcurrency, uniqueIds.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (!disposed) {
          const index = cursor;
          cursor += 1;
          if (index >= uniqueIds.length) return;
          await checkThread(uniqueIds[index]!, true);
        }
      }),
    );
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    syncPollTimer();
  }

  return {
    checkThread: threadId => checkThread(threadId, false),
    seed,
    listActiveThreadIds: sortedActive,
    dispose,
  };
}
