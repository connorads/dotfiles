import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { diagnostic, type Activity } from './activity';
import {
  automationFailures, automationRunsSchema, automationSchema, failureWindow, mergeThreads,
  runRows, runsSchema, threadTargets, viewSchema, type Run, type Thread,
} from './snapshot';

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

export function activitySource(sdk: BbPluginApi['sdk']) {
  const active = new Map<string, Run[]>();
  const ending = new Map<string, string>();
  const failed = new Map<string, { owner: string; run: Run }>();
  const pending = new Map<string, Pick<Activity, 'approvals' | 'questions'>>();
  let automations = new Map<string, Activity>();
  let cached: { read: Promise<Snapshot>; expires: number } | undefined;

  function invalidate() {
    if (cached) cached.expires = 0;
  }

  async function check(threadId: string) {
    const { runs } = await sdk.plugins.callRpc({
      pluginId: 'workflows', method: 'workflowActiveRuns', input: { threadId },
      outputSchema: runsSchema, signal: AbortSignal.timeout(15000),
    });
    const previous = active.get(threadId) ?? [];
    const retired = previous.filter(prior => !runs.some(run => run.id === prior.id));
    for (const run of retired) ending.set(run.id, threadId);
    if (retired.length || previous.length !== runs.length) invalidate();
    if (runs.length) active.set(threadId, runs);
    else active.delete(threadId);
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
    const completed = new Map<string, Activity>();
    const sources = new Map(overview.automations.map(({ automation }) => ['automation/' + automation.id, automation]));
    const items = automationFailures(overview);
    const partial = await batch(items, async row => {
      const last = automations.get(row.id);
      const source = sources.get(row.id);
      if (last && last.start === row.start) {
        row.error = last.error;
        row.end = last.end;
      } else if (source?.projectId) {
        const { runs: [latest] } = await sdk.plugins.callRpc({
          pluginId: 'automations', method: 'automations_runs', signal, outputSchema: automationRunsSchema,
          input: { projectId: source.projectId, automationId: source.id, limit: 1 },
        });
        if (latest?.status === 'failed' && latest.startedAt === row.start) {
          row.end = latest.finishedAt;
          if (latest.output) row.error = diagnostic([row.error, latest.output].filter(Boolean).join('\n'));
        }
      }
      // A completed lookup includes a miss. Only transport failures need retrying.
      completed.set(row.id, row);
    }, signal);
    automations = completed;
    return { items, partial };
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
        row.approvals = requests.filter(entry => entry.payload.kind === 'approval').length;
        row.questions = requests.length - row.approvals;
        pending.set(id, { approvals: row.approvals, questions: row.questions });
      });
    }
    const partial = await batch(jobs, job => job(), signal);
    return { items, partial };
  }

  async function snapshot(): Promise<Snapshot> {
    const signal = AbortSignal.timeout(12000);
    const threads = await listThreads(signal);
    const [workflows, scripts] = await Promise.all([
      workflowRows(signal),
      automationRows(signal).catch(() => ({
        items: [...automations.values()].filter(row => (row.start ?? 0) >= Date.now() - failureWindow),
        partial: true,
      })),
    ]);
    const result = await withSignals(mergeThreads(workflows.items, threads), threads, signal);
    return {
      items: [...result.items, ...scripts.items],
      partial: workflows.partial || scripts.partial || result.partial,
    };
  }

  function shared() {
    if (cached && Date.now() < cached.expires) return cached.read;
    // An event can invalidate a read mid-flight. Serialise its replacement.
    const read = cached ? cached.read.then(snapshot, snapshot) : snapshot();
    const entry = { read, expires: Infinity };
    cached = entry;
    read.then(
      () => { if (entry.expires) entry.expires = Date.now() + 4000; },
      () => { entry.expires = 0; },
    );
    return read;
  }

  async function read(threadId: string | null): Promise<Snapshot> {
    const result = await shared();
    if (!threadId || active.has(threadId)) return result;
    try {
      const latest = await terminal(threadId, null, AbortSignal.timeout(12000));
      if (!latest || result.items.some(item => item.id === latest.id)) return result;
      return { ...result, items: [...result.items, ...runRows(threadId, latest)] };
    } catch {
      return { ...result, partial: true };
    }
  }
  return { check, read, invalidate };
}
