import { z } from 'zod';
import { diagnostic, state, type Activity } from './activity';

const timing = z.object({
  id: z.string(), status: state, startedAt: z.number().nullable(), finishedAt: z.number().nullable(),
  error: z.string().nullable().transform(value => value && diagnostic(value)),
});
const calls = z.array(timing.extend({ label: z.string(), childThreadId: z.string().nullable() }));
const run = timing.extend({
  name: z.string(), unphasedCalls: calls,
  phases: z.array(z.object({ title: z.string(), detail: z.string().nullish(), calls })), currentPhase: z.string().nullish(),
});
export const runsSchema = z.object({ runs: z.array(run) });
export const viewSchema = z.object({ run: run.nullable() });
export type Run = z.infer<typeof run>;

/** Projects are filled in once the threads are known. */
const blank = { last: null, approvals: 0, questions: 0, requests: 0, runId: null, projectId: null, projectName: null };

type Call = z.infer<typeof calls>[number];

export const isSettled = ({ status }: Pick<Run, 'status'>) => status !== 'queued' && status !== 'running';
export const callsOf = (value: Run) => [...value.phases.flatMap(phase => phase.calls), ...value.unphasedCalls];

/** A phase has no status of its own in BB. It reads as idle once it ends with any call that did not succeed, which the call itself reports. */
function phaseSpan(value: Run, calls: Call[], current: boolean): Pick<Activity, 'state' | 'start' | 'end'> {
  const starts = calls.flatMap(call => call.startedAt ?? []);
  const start = starts.length ? Math.min(...starts) : null;
  if (!isSettled(value) && (current || calls.some(call => call.status === 'running'))) return { state: 'running', start, end: null };
  if (!isSettled(value) && !calls.every(isSettled)) return { state: 'queued', start, end: null };
  const ends = calls.flatMap(call => call.finishedAt ?? []);
  return {
    state: calls.every(call => call.status === 'succeeded') ? 'succeeded' : 'idle', start,
    end: ends.length ? Math.max(...ends) : null,
  };
}

export function runRows(owner: string, value: Run): Activity[] {
  const base = { ...blank, runId: value.id };
  const root: Activity = {
    ...base, id: value.id, kind: 'workflow', parentId: null, threadId: owner, title: value.name,
    state: value.status, start: value.startedAt, end: value.finishedAt, error: value.error,
  };
  const workers = (calls: Call[], parentId: string) => calls.map((worker): Activity => ({
    ...base, id: value.id + '/' + worker.id, parentId, kind: 'worker',
    title: worker.label, state: worker.status, threadId: worker.childThreadId ?? owner,
    start: worker.startedAt, end: worker.finishedAt, error: worker.error,
  }));
  const phases = value.phases.flatMap(({ title, detail, calls }, index) => {
    const current = !isSettled(value) && value.currentPhase === title;
    // A phase without calls has not started, unless the run is in it.
    if (!calls.length && !current) return [];
    const row: Activity = {
      ...base, id: value.id + '/phase/' + title, parentId: root.id, threadId: null, kind: 'phase', title, error: null,
      phase: { number: index + 1, detail: detail ?? null }, ...phaseSpan(value, calls, current),
    };
    return [row, ...workers(calls, row.id)];
  });
  return [root, ...phases, ...workers(value.unphasedCalls, root.id)];
}

export const failureWindow = 60 * 60_000;

export const isRecent = (row: Pick<Activity, 'start' | 'end'>) => (row.end ?? row.start ?? 0) >= Date.now() - failureWindow;

const automation = z.object({
  id: z.string(), projectId: z.string().optional(), enabled: z.boolean().optional(), name: z.string(), lastRunStatus: z.string().nullish(),
  lastRunAt: z.number().nullish(), lastError: z.string().nullish(), updatedAt: z.number().nullish(),
  trigger: z.object({ triggerType: z.string() }).nullish(),
});
export const automationSchema = z.object({
  automations: z.array(z.object({ automation, project: z.object({ id: z.string(), name: z.string() }).nullish() })),
});
type Automation = z.infer<typeof automation>;

export const automationRunsSchema = z.object({
  runs: z.array(z.object({
    id: z.string(), threadId: z.string().nullable(), status: z.string(), startedAt: z.number(), finishedAt: z.number().nullable(),
    error: z.string().nullable(), output: z.string().nullable(),
  })),
});
type AutomationRun = z.infer<typeof automationRunsSchema>['runs'][number];

/** A failed automation before its run has been read. `version` changes with every run and edit. */
export interface AutomationFailure { source: Automation; version: string; row: Activity }

/**
 * Automations whose latest run failed and may still be recent. BB disables a one-off when it claims the run, so those count while disabled.
 * A manual run changes `updatedAt` but can leave `lastRunAt` and `lastRunThreadId` describing an earlier run.
 * The summary therefore gives no start, run or thread, and its ID never matches the row of a known run.
 */
export function automationFailures(result: z.infer<typeof automationSchema>): AutomationFailure[] {
  const cutoff = Date.now() - failureWindow;
  return result.automations.flatMap(({ automation: source, project }) => {
    if (source.lastRunStatus !== 'failed' || !(source.enabled || source.trigger?.triggerType === 'once')) return [];
    const latest = Math.max(source.lastRunAt ?? 0, source.updatedAt ?? 0);
    if (latest < cutoff) return [];
    const version = [source.lastRunAt, source.updatedAt].join();
    return [{ source, version, row: {
      ...blank, id: 'automation/' + source.id + '/unverified/' + version, parentId: null, threadId: null,
      kind: 'automation', title: source.name, state: 'failed', start: null, end: latest,
      error: source.lastError ? diagnostic(source.lastError) : null,
      projectId: source.projectId ?? project?.id ?? null, projectName: project?.name ?? null,
    } }];
  });
}

/** The failed run behind a summary. Each run has its own row, so a later failure never takes over a selected one. It keeps the ID of its summary, which may have been dismissed. */
export function withRun({ source, row }: AutomationFailure, run: AutomationRun): Activity {
  return {
    ...row, id: 'automation/' + source.id + '/' + run.startedAt, summaryId: row.id, runId: run.id, threadId: run.threadId,
    start: run.startedAt, end: run.finishedAt, error: diagnostic([run.error, run.output].filter(Boolean).join('\n')) || null,
  };
}

export interface Thread {
  hasPendingInteraction: boolean;
  id: string;
  projectId?: string;
  status: string;
  visibility: string;
  originPluginId: string | null;
  parentThreadId: string | null;
  lifecycleOwnerThreadId: string | null;
  title: string | null;
  titleFallback: string | null;
  createdAt: number;
}

// A call without a child links to its origin for navigation only. A Code Mode group borrows the thread of its origin in the same way.
export function threadTargets(items: readonly Activity[]) {
  const origins = new Map<string, string | null>();
  for (const row of items) {
    if (row.kind === 'workflow') origins.set(row.id, row.threadId);
    // Each phase follows its run in the list.
    if (row.kind === 'phase' && row.parentId) origins.set(row.id, origins.get(row.parentId) ?? null);
  }
  const targets = new Map<string, Activity>();
  for (const row of items) {
    if (!row.threadId || row.kind === 'workflow' || row.kind === 'codemode' || targets.has(row.threadId)) continue;
    if (row.parentId && origins.get(row.parentId) === row.threadId) continue;
    targets.set(row.threadId, row);
  }
  return targets;
}

const codeModePlugin = 'bb-codemode';

/** Stands for the Code Mode work one thread started. Finished workers leave, so nothing here tells when that work began. */
function codeModeGroup(origin: string, row: Activity | undefined, threads: readonly Thread[]): Activity {
  const thread = row ? undefined : threads.find(({ id }) => id === origin);
  const title = thread?.title ?? thread?.titleFallback;
  return {
    ...blank, id: 'codemode/' + origin, parentId: row?.id ?? null, threadId: origin, kind: 'codemode',
    title: title ? 'Code Mode: ' + title : 'Code Mode', state: 'idle', start: null, end: null, error: null,
  };
}

export function mergeThreads(workflows: Activity[], threads: readonly Thread[]) {
  const anchors = threadTargets(workflows);
  const children: Activity[] = [];
  /** Code Mode workers, with the thread that started them. */
  const spawned = new Map<Activity, string>();
  function include(thread: Thread, parent: string | null, kind: Activity['kind']) {
    const id = 'thread/' + thread.id;
    const row: Activity = {
      ...blank, id, parentId: parent, threadId: thread.id, kind,
      title: thread.title ?? thread.titleFallback ?? thread.id,
      state: thread.status === 'idle' ? 'idle' : thread.status === 'error' ? 'failed' :
        thread.status === 'pending' ? 'queued' : 'running',
      start: thread.status === 'pending' ? null : thread.createdAt,
      end: null, error: null,
    };
    if (parent && thread.originPluginId === codeModePlugin) {
      row.title = row.title.replace(/^Code Mode: /, '');
      row.parentId = null;
      spawned.set(row, parent);
    }
    anchors.set(thread.id, row);
    children.push(row);
  }
  for (const thread of threads) {
    const parent = thread.parentThreadId ?? thread.lifecycleOwnerThreadId;
    if (anchors.has(thread.id)) continue;
    if (thread.visibility === 'hidden' && thread.originPluginId !== codeModePlugin && thread.originPluginId !== 'workflows') continue;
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
  const groups = new Map<string, Activity>();
  for (const [row, origin] of spawned) {
    const group = groups.get(origin) ?? codeModeGroup(origin, anchors.get(origin), threads);
    groups.set(origin, group);
    row.parentId = group.id;
    if (row.state === 'running') group.state = 'running';
  }
  return [...workflows, ...groups.values(), ...children];
}
