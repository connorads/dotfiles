import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import type { Activity } from './activity';
import {
  automationFailures, automationRunsSchema, automationSchema, callsOf, failureWindow, isRecent, isSettled, mergeThreads,
  runRows, runsSchema, threadTargets, viewSchema, withRun, type Run, type Thread,
} from './snapshot';
import { classifyInteraction } from './request-kind';

interface Snapshot {
  items: Activity[];
  partial: boolean;
}

// Bound independent SDK calls. Keep successful results when a sibling fails.
async function batch<T>(items: T[], read: (item: T) => Promise<void>, signal: AbortSignal) {
  let partial = false;
  for (let i = 0; i < items.length; i += 6) {
    signal.throwIfAborted();
    const results = await Promise.allSettled(items.slice(i, i + 6).map(read));
    if (results.some(result => result.status === 'rejected')) partial = true;
  }
  signal.throwIfAborted();
  return partial;
}

/** Changes when a run or one of its calls moves on. */
const progress = (runs: readonly Run[]) => runs.map(run => [
  run.id, run.status, run.currentPhase, ...callsOf(run).map(call => call.id + call.status),
].join()).join('|');

type Requests = Pick<Activity, 'approvals' | 'questions' | 'requests'>;
const counter = { approval: 'approvals', question: 'questions', request: 'requests' } as const;

/** What the Workflows plugin stores on each worker it spawns. */
const workerSchema = z.object({ runId: z.string(), originThreadId: z.string() });
type WorkerOrigin = z.infer<typeof workerSchema>;

/** Keeps the newest entries, because a server can outlive thousands of runs. */
function remember<V>(map: Map<string, V>, key: string, value: V) {
  map.delete(key);
  map.set(key, value);
  const [oldest] = map.keys();
  if (map.size > 200) map.delete(oldest);
}

/** `onChange` runs when a check finds that a run moved on, or that its runs became unreadable or readable again. */
export function activitySource(sdk: BbPluginApi['sdk'], onChange: () => void = () => {}) {
  const active = new Map<string, Run[]>();
  /** Origins whose last check failed, so their entry in `active` may be old or missing. */
  const unread = new Set<string>();
  const ending = new Map<string, string>();
  const failed = new Map<string, { owner: string; run: Run }>();
  const pending = new Map<string, Requests>();
  /** The latest event read from each running worker. */
  const events = new Map<string, number>();
  const origins = new Map<string, WorkerOrigin | null>();
  /** Finished runs whose workers have been on screen. */
  const finished = new Map<string, Run>();
  const projectOf = new Map<string, string>();
  let projectNames = new Map<string, string>();
  /** The latest failure of each automation, and the reading it came from. */
  let automations = new Map<string, { version: string; row: Activity }>();
  let cached: { read: Promise<Snapshot>; expires: number; started: boolean } | undefined;

  function invalidate() {
    // A scan that has not started will see the change anyway.
    if (cached?.started) cached.expires = 0;
  }

  function changed() {
    invalidate();
    onChange();
  }

  async function activeRuns(threadId: string) {
    try {
      const { runs } = await sdk.plugins.callRpc({
        pluginId: 'workflows', method: 'workflowActiveRuns', input: { threadId },
        outputSchema: runsSchema, signal: AbortSignal.timeout(15000),
      });
      return runs;
    } catch (error) {
      if (!unread.has(threadId)) {
        unread.add(threadId);
        changed();
      }
      throw error;
    }
  }

  async function check(threadId: string) {
    const runs = await activeRuns(threadId);
    const recovered = unread.delete(threadId);
    const previous = active.get(threadId) ?? [];
    const retired = previous.filter(prior => !runs.some(run => run.id === prior.id));
    for (const run of retired) ending.set(run.id, threadId);
    if (runs.length) active.set(threadId, runs);
    else active.delete(threadId);
    if (recovered || progress(previous) !== progress(runs)) changed();
    return runs.length > 0;
  }

  async function listThreads(signal: AbortSignal) {
    const threads: Thread[] = [];
    const limit = 100;
    while (true) {
      signal.throwIfAborted();
      const page = await sdk.threads.list({ archived: false, includeHidden: true, limit, offset: threads.length, signal });
      threads.push(...page);
      if (page.length < limit) return threads;
    }
  }

  /** One run by ID, or the latest run of a thread. */
  async function runView(threadId: string, runId: string | null, signal: AbortSignal) {
    const { run } = await sdk.plugins.callRpc({
      pluginId: 'workflows', method: 'workflowRunView', input: { threadId, runId }, outputSchema: viewSchema, signal,
    });
    return run;
  }

  async function terminal(threadId: string, runId: string | null, signal: AbortSignal) {
    const run = await runView(threadId, runId, signal);
    if (runId) ending.delete(runId);
    if (run?.status !== 'failed' || (run.finishedAt ?? run.startedAt ?? 0) < Date.now() - failureWindow) return;
    failed.set(run.id, { owner: threadId, run });
    return run;
  }

  async function workflowRows(signal: AbortSignal): Promise<Snapshot> {
    // Read each retired run by ID, even when two runs ended on the same origin.
    const partial = await batch([...ending], async ([id, owner]) => { await terminal(owner, id, signal); }, signal);
    const items = Array.from(active, ([owner, runs]) => runs.flatMap(run => runRows(owner, run))).flat();
    const cutoff = Date.now() - failureWindow;
    for (const [id, { owner, run }] of failed) {
      if ((run.finishedAt ?? run.startedAt ?? 0) < cutoff) failed.delete(id);
      else if (!items.some(row => row.id === id)) items.push(...runRows(owner, run));
    }
    return { items, partial };
  }

  async function automationRows(signal: AbortSignal): Promise<Snapshot> {
    const overview = await sdk.plugins.callRpc({
      pluginId: 'automations', method: 'automations_overview', input: null, outputSchema: automationSchema, signal,
    });
    const completed: typeof automations = new Map();
    const partial = await batch(automationFailures(overview), async failure => {
      const { source, version, row } = failure;
      const last = automations.get(source.id);
      if (last?.version === version) {
        completed.set(source.id, last);
        return;
      }
      // Show the summary if the lookup fails. Without a version, the next scan retries it.
      completed.set(source.id, { version: '', row });
      let latest: Activity | undefined;
      if (source.projectId) {
        // A later run may still be in progress, so look past it.
        const { runs } = await sdk.plugins.callRpc({
          pluginId: 'automations', method: 'automations_runs', signal, outputSchema: automationRunsSchema,
          input: { projectId: source.projectId, automationId: source.id, limit: 5 },
        });
        const run = runs.find(({ status, startedAt }) => status === 'failed' && startedAt >= (source.lastRunAt ?? 0));
        latest = run && withRun(failure, run);
      }
      // A completed lookup includes a miss. Only transport failures need retrying.
      completed.set(source.id, { version, row: latest ?? row });
    }, signal);
    automations = completed;
    return { items: recentAutomations(), partial };
  }

  const recentAutomations = () => [...automations.values()].map(({ row }) => row).filter(isRecent);

  /** Names are decoration. A failed lookup leaves the ID and is retried by the next scan. */
  async function withProjects(items: Activity[], signal: AbortSignal) {
    const byId = new Map(items.map(row => [row.id, row]));
    function projectFor(row: Activity) {
      for (let at: Activity | undefined = row; at; at = at.parentId ? byId.get(at.parentId) : undefined) {
        const project = at.projectId ?? (at.threadId && projectOf.get(at.threadId));
        if (project) return project;
      }
      return null;
    }
    const placed = items.map(row => ({ ...row, projectId: projectFor(row) }));
    if (placed.some(row => row.projectId && !row.projectName && !projectNames.has(row.projectId))) {
      try {
        const projects = await sdk.projects.list({ includePersonal: true, signal });
        projectNames = new Map(projects.map(project => [project.id, project.name]));
      } catch { /* The ID still identifies the project. */ }
    }
    return placed.map(row => ({ ...row, projectName: row.projectName ?? (row.projectId && projectNames.get(row.projectId)) ?? null }));
  }

  async function withSignals(items: Activity[], threads: Thread[], signal: AbortSignal): Promise<Snapshot> {
    const waiting = new Set(threads.filter(thread => thread.hasPendingInteraction).map(thread => thread.id));
    for (const id of pending.keys()) if (!waiting.has(id)) pending.delete(id);
    const jobs: (() => Promise<void>)[] = [];
    const targets = threadTargets(items);
    for (const id of events.keys()) if (!targets.has(id)) events.delete(id);
    for (const [id, row] of targets) {
      if (row.kind === 'worker' && row.state === 'running') jobs.push(async () => {
        row.eventUnreadable = true;
        row.last = events.get(id) ?? null;
        const [latest] = await sdk.threads.events.list({ threadId: id, order: 'desc', limit: '1', signal });
        delete row.eventUnreadable;
        row.last = latest?.createdAt ?? null;
        if (latest) events.set(id, latest.createdAt);
      });
      if (!waiting.has(id)) continue;
      Object.assign(row, pending.get(id));
      jobs.push(async () => {
        const interactions = await sdk.threads.interactions.list({ threadId: id, signal });
        const requests = interactions.filter(entry => entry.status === 'pending');
        const counts: Requests = { approvals: 0, questions: 0, requests: 0 };
        for (const entry of requests) counts[counter[classifyInteraction(entry).category]]++;
        Object.assign(row, counts);
        pending.set(id, counts);
      });
    }
    const partial = await batch(jobs, job => job(), signal);
    return { items, partial };
  }

  async function snapshot(): Promise<Snapshot> {
    const signal = AbortSignal.timeout(12000);
    const threads = await listThreads(signal);
    projectOf.clear();
    for (const { id, projectId } of threads) if (projectId) projectOf.set(id, projectId);
    const [workflows, scripts] = await Promise.all([
      workflowRows(signal),
      automationRows(signal).catch(() => ({ items: recentAutomations(), partial: true })),
    ]);
    const result = await withSignals(mergeThreads(workflows.items, threads), threads, signal);
    return {
      items: await withProjects([...result.items, ...scripts.items], signal),
      partial: unread.size > 0 || workflows.partial || scripts.partial || result.partial,
    };
  }

  function shared() {
    if (cached && Date.now() < cached.expires) return cached.read;
    const life = { expires: Infinity, started: false };
    const scan = () => {
      life.started = true;
      return snapshot();
    };
    // An event can invalidate a read mid-flight. Serialise its replacement.
    const read = cached ? cached.read.then(scan, scan) : scan();
    const entry = Object.assign(life, { read });
    cached = entry;
    read.then(
      () => { if (entry.expires) entry.expires = Date.now() + 4000; },
      () => { entry.expires = 0; },
    );
    return read;
  }

  async function originOf(threadId: string, signal: AbortSignal) {
    const known = origins.get(threadId);
    if (known !== undefined) return known;
    const parsed = workerSchema.safeParse(await sdk.threads.getPluginMetadata({ threadId, pluginId: 'workflows', signal }));
    const origin = parsed.success ? parsed.data : null;
    remember(origins, threadId, origin);
    return origin;
  }

  /** The run a worker belongs to, for its breadcrumb. Null when it could not be read. */
  async function lineage(threadId: string): Promise<Activity[] | null> {
    const signal = AbortSignal.timeout(12000);
    try {
      const origin = await originOf(threadId, signal);
      if (!origin) return [];
      const { runId, originThreadId } = origin;
      const run = finished.get(runId) ?? await runView(originThreadId, runId, signal);
      if (!run) return [];
      if (isSettled(run)) remember(finished, runId, run);
      return runRows(originThreadId, run);
    } catch {
      return null;
    }
  }

  /** `force` skips the shared cache, for a change the plugin events do not report. */
  async function read(threadId: string | null, { force = false } = {}): Promise<Snapshot> {
    if (force) invalidate();
    const result = await shared();
    return threadId ? withLatestRun(threadId, result) : result;
  }

  async function withLatestRun(threadId: string, result: Snapshot): Promise<Snapshot> {
    if (active.has(threadId)) return result;
    try {
      const latest = await terminal(threadId, null, AbortSignal.timeout(12000));
      if (!latest || result.items.some(item => item.id === latest.id)) return result;
      return { ...result, items: [...result.items, ...await withProjects(runRows(threadId, latest), AbortSignal.timeout(12000))] };
    } catch {
      return { ...result, partial: true };
    }
  }
  return { check, read, lineage, invalidate };
}
