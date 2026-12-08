export interface ActivityEventThread {
  readonly id: string;
  readonly visibility: string;
  readonly originPluginId: string | null;
  readonly lifecycleOwnerThreadId: string | null;
}

export interface WorkflowActivityPort {
  hasActiveRuns(threadId: string): Promise<boolean>;
  listInitialCandidateThreadIds(): Promise<readonly string[]>;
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
  const inFlight = new Map<string, Promise<void>>();
  const queued = new Set<string>();
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;
  let lastPublishedKey = '';

  function sortedActive(): string[] {
    return Array.from(active).sort();
  }

  function syncPollTimer() {
    if (disposed || active.size === 0) {
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      return;
    }
    if (pollTimer === null) {
      pollTimer = setInterval(() => {
        if (disposed) return;
        for (const threadId of active) {
          void checkThread(threadId);
        }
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

  function applyResult(threadId: string, isActive: boolean, suppressPublish: boolean) {
    if (disposed) return;
    if (isActive) {
      active.add(threadId);
    } else {
      active.delete(threadId);
    }
    syncPollTimer();
    if (!suppressPublish) publishIfChanged();
  }

  async function runSingleCheck(threadId: string, suppressPublish: boolean): Promise<void> {
    try {
      const isActive = await port.hasActiveRuns(threadId);
      applyResult(threadId, isActive, suppressPublish);
    } catch {
      // Keep last known state across transient RPC failures; the next event or poll retries.
    }
  }

  function checkThread(threadId: string, suppressPublish = false): Promise<void> {
    if (disposed || !threadId) return Promise.resolve();
    const existing = inFlight.get(threadId);
    if (existing) {
      queued.add(threadId);
      return existing.then(() => {
        if (disposed || !queued.has(threadId)) return;
        queued.delete(threadId);
        return checkThread(threadId, suppressPublish);
      });
    }
    const task = runSingleCheck(threadId, suppressPublish).finally(() => {
      if (inFlight.get(threadId) === task) inFlight.delete(threadId);
    });
    inFlight.set(threadId, task);
    return task;
  }

  async function seed(): Promise<void> {
    if (disposed) return;
    let rawIds: readonly string[];
    try {
      rawIds = await port.listInitialCandidateThreadIds();
    } catch {
      return;
    }
    const uniqueIds = Array.from(new Set(rawIds.filter(Boolean)));
    if (uniqueIds.length === 0 || disposed) return;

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
    publishIfChanged();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    queued.clear();
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  return {
    checkThread: threadId => checkThread(threadId, false),
    seed,
    listActiveThreadIds: sortedActive,
    dispose,
  };
}
