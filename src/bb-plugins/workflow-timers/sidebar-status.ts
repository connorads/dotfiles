export interface ThreadRowStatus {
  readonly icon: string;
  readonly label: string;
  readonly tone?: 'default' | 'error' | 'running' | 'success';
}

export type SetThreadRowStatus = (threadId: string, status: ThreadRowStatus | null) => void;

export const WORKFLOW_RUNNING_STATUS: ThreadRowStatus = {
  icon: 'Workflow',
  label: 'Workflow running',
  tone: 'running',
};

let activeThreadIds = new Set<string>();
const listeners = new Set<() => void>();

export function setActiveWorkflowThreads(threadIds: readonly string[]) {
  activeThreadIds = new Set(threadIds.filter(Boolean));
  for (const listener of listeners) listener();
}

export function getSetThreadRowStatus(ctx: unknown): SetThreadRowStatus | undefined {
  if (typeof ctx !== 'object' || ctx === null || !('experimental_setThreadRowStatus' in ctx)) {
    return undefined;
  }
  const candidate = ctx.experimental_setThreadRowStatus;
  if (typeof candidate !== 'function') return undefined;
  return candidate as SetThreadRowStatus;
}

export function mountWorkflowRowStatus(setRowStatus: SetThreadRowStatus | undefined): () => void {
  if (!setRowStatus) return () => {};
  const applied = new Set<string>();

  const sync = () => {
    for (const threadId of activeThreadIds) {
      if (!applied.has(threadId)) {
        setRowStatus(threadId, WORKFLOW_RUNNING_STATUS);
        applied.add(threadId);
      }
    }
    for (const threadId of applied) {
      if (!activeThreadIds.has(threadId)) {
        setRowStatus(threadId, null);
        applied.delete(threadId);
      }
    }
  };

  listeners.add(sync);
  sync();

  return () => {
    listeners.delete(sync);
    for (const threadId of applied) {
      setRowStatus(threadId, null);
    }
    applied.clear();
  };
}
