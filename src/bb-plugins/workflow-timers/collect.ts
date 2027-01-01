import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { Activity } from './activity';
import {
  automationFailures, automationRunsSchema, automationSchema, failureWindow, isRecent, mergeThreads,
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
  run.id, run.status, ...[...run.phases.flatMap(phase => phase.calls), ...run.unphasedCalls].map(call => call.id + call.status),
].join()).join('|');

type Requests = Pick<Activity, 'approvals' | 'questions' | 'requests'>;
const counter = { approval: 'approvals', question: 'questions', request: 'requests' } as const;

/** `onChange` runs when a check finds that a run moved on, or that its runs became unreadable or readable again. */
export function activitySource(sdk: BbPluginApi['sdk'], onChange: () => void = () => {}) {
  const active = new Map<string, Run[]>();
  /** Origins whose last check failed, so their entry in `active` may be old or missing. */
  const unread = new Set<string>();
  const ending = new Map<string, string>();
  const failed = new Map<string, { owner: string; run: Run }>();
  const pending = new Map<string, Requests>();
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

  async function terminal(threadId: string, runId: string | null, signal: AbortSignal) {
    const { run } = await sdk.plugins.callRpc({
      pluginId: 'workflows', method: 'workflowRunView', input: { threadId, runId }, outputSchema: viewSchema, signal,
    });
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
    const placed = items.map(row => {
      const parent = row.parentId ? byId.get(row.parentId) : undefined;
      const thread = [row.threadId, parent?.threadId].find(id => id && projectOf.has(id));
      return { ...row, projectId: row.projectId ?? (thread ? projectOf.get(thread) ?? null : null) };
    });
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
    for (const [id, row] of threadTargets(items)) {
      if (row.kind === 'worker' && row.state === 'running') jobs.push(async () => {
        const [latest] = await sdk.threads.events.list({ threadId: id, order: 'desc', limit: '1', signal });
        row.last = latest?.createdAt ?? null;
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

  /** `force` skips the shared cache, for a change the plugin events do not report. */
  async function read(threadId: string | null, { force = false } = {}): Promise<Snapshot> {
    if (force) invalidate();
    const result = await shared();
    if (!threadId || active.has(threadId)) return result;
    try {
      const latest = await terminal(threadId, null, AbortSignal.timeout(12000));
      if (!latest || result.items.some(item => item.id === latest.id)) return result;
      return { ...result, items: [...result.items, ...await withProjects(runRows(threadId, latest), AbortSignal.timeout(12000))] };
    } catch {
      return { ...result, partial: true };
    }
  }
  return { check, read, invalidate };
}
