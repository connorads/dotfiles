import { z } from 'zod';
import { diagnostic, state, type Activity } from './activity';

const timing = z.object({
  id: z.string(), status: state, startedAt: z.number().nullable(), finishedAt: z.number().nullable(),
  error: z.string().nullable().transform(value => value && diagnostic(value)),
});
const calls = z.array(timing.extend({ label: z.string(), childThreadId: z.string().nullable() }));
const run = timing.extend({
  name: z.string(), phases: z.array(z.object({ calls })), unphasedCalls: calls,
});
export const runsSchema = z.object({ runs: z.array(run) });
export const viewSchema = z.object({ run: run.nullable() });
export type Run = z.infer<typeof run>;

export function runRows(owner: string, value: Run): Activity[] {
  const base = { last: null, approvals: 0, questions: 0 };
  const root: Activity = {
    ...base, id: value.id, kind: 'workflow', parentId: null, threadId: owner, title: value.name,
    state: value.status, start: value.startedAt, end: value.finishedAt, error: value.error,
  };
  const workers = [...value.phases.flatMap(phase => phase.calls), ...value.unphasedCalls];
  return [root, ...workers.map((worker): Activity => ({
    ...base, id: value.id + '/' + worker.id, parentId: root.id, kind: 'worker',
    title: worker.label, state: worker.status, threadId: worker.childThreadId ?? owner,
    start: worker.startedAt, end: worker.finishedAt, error: worker.error,
  }))];
}

export const failureWindow = 60 * 60_000;

export const automationSchema = z.object({
  automations: z.array(z.object({
    automation: z.object({
      id: z.string(), projectId: z.string().optional(), enabled: z.boolean().optional(), name: z.string(), lastRunStatus: z.string().nullish(),
      lastRunThreadId: z.string().nullish(), lastRunAt: z.number().nullish(), lastError: z.string().nullish(),
    }),
  })),
});

export function automationFailures(result: z.infer<typeof automationSchema>): Activity[] {
  const cutoff = Date.now() - failureWindow;
  return result.automations.flatMap(({ automation: item }) => {
    if (item.lastRunStatus !== 'failed' || !item.enabled || item.lastRunAt == null || item.lastRunAt < cutoff) return [];
    return [{
      id: 'automation/' + item.id, parentId: null, threadId: item.lastRunThreadId ?? null,
      kind: 'automation', title: item.name, state: 'failed', start: item.lastRunAt, end: null, last: null,
      error: item.lastError ? diagnostic(item.lastError) : null, approvals: 0, questions: 0,
    }];
  });
}

export const automationRunsSchema = z.object({
  runs: z.array(z.object({
    status: z.string(), startedAt: z.number(), finishedAt: z.number().nullable(), output: z.string().nullable(),
  })),
});

export interface Thread {
  hasPendingInteraction: boolean;
  id: string;
  status: string;
  visibility: string;
  originPluginId: string | null;
  parentThreadId: string | null;
  lifecycleOwnerThreadId: string | null;
  title: string | null;
  titleFallback: string | null;
  createdAt: number;
}

// A call without a child links to its origin for navigation only.
export function threadTargets(items: readonly Activity[]) {
  const origins = new Map(items.filter(row => row.kind === 'workflow').map(row => [row.id, row.threadId]));
  const targets = new Map<string, Activity>();
  for (const row of items) {
    if (!row.threadId || row.kind === 'workflow' || targets.has(row.threadId)) continue;
    if (row.parentId && origins.get(row.parentId) === row.threadId) continue;
    targets.set(row.threadId, row);
  }
  return targets;
}

export function mergeThreads(workflows: Activity[], threads: readonly Thread[]) {
  const anchors = threadTargets(workflows);
  const children: Activity[] = [];
  function include(thread: Thread, parent: string | null, kind: Activity['kind']) {
    const id = 'thread/' + thread.id;
    const row: Activity = {
      id, parentId: parent, threadId: thread.id, kind,
      title: thread.title ?? thread.titleFallback ?? thread.id,
      state: thread.status === 'idle' ? 'idle' : thread.status === 'error' ? 'failed' :
        thread.status === 'pending' ? 'queued' : 'running',
      start: thread.status === 'pending' ? null : thread.createdAt,
      end: null, last: null, error: null, approvals: 0, questions: 0,
    };
    anchors.set(thread.id, row);
    children.push(row);
  }
  for (const thread of threads) {
    const parent = thread.parentThreadId ?? thread.lifecycleOwnerThreadId;
    if (anchors.has(thread.id)) continue;
    if (thread.visibility === 'hidden' && thread.originPluginId !== 'bb-codemode' && thread.originPluginId !== 'workflows') continue;
    if (!thread.hasPendingInteraction && !(parent && ['active', 'starting', 'stopping'].includes(thread.status))) continue;
    include(thread, parent, parent ? 'worker' : 'thread');
  }
  const parents = new Set(children.map(row => row.parentId));
  for (const thread of threads) {
    if (thread.visibility === 'visible' && parents.has(thread.id) && !anchors.has(thread.id)) {
      include(thread, thread.parentThreadId, 'thread');
    }
  }
  for (const row of children) row.parentId = row.parentId && (anchors.get(row.parentId)?.id ?? null);
  return [...workflows, ...children];
}
