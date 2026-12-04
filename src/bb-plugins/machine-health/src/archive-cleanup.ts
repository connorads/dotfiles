import type { Proc } from './parse.ts';
import { identityRefusal, type ProcessTime } from './services.ts';
import { processOwners, terminateRefusal, type ProviderTree } from './triage.ts';

export interface CleanupSnapshot {
  procs: Proc[]; trees: ProviderTree[]; threadIds: Map<number, string>; times: Map<number, ProcessTime>;
}
interface CleanupTarget extends Proc { started: string }
interface CleanupSkip { pid: number; reason: string }
export interface CleanupResult { stopped: number[]; stillRunning: number[]; skipped: CleanupSkip[]; error: string | null }

/** Only attributed processes outside provider trees and infrastructure may receive SIGTERM. */
export function archivedThreadTargets(threadId: string, { procs, trees, threadIds, times, ownPids }: CleanupSnapshot & { ownPids: number[] }) {
  const owners = processOwners(procs, trees);
  const targets: CleanupTarget[] = [];
  const skipped: CleanupSkip[] = [];
  for (const proc of procs) {
    if (threadIds.get(proc.pid) !== threadId) continue;
    const started = times.get(proc.pid)?.started;
    const reason = proc.pid <= 1 || ownPids.includes(proc.pid) ? 'That process cannot be ended from here.'
      : owners.get(proc.pid) ? 'This process belongs to BB or its provider infrastructure.'
      : !started?.trim() ? 'Cannot verify this process start time.' : null;
    if (reason || !started) skipped.push({ pid: proc.pid, reason: reason ?? 'Cannot verify this process start time.' });
    else targets.push({ ...proc, command: proc.command.slice(0, 240), started });
  }
  const pids = new Set(targets.map(p => p.pid));
  const roots = targets.filter(p => !pids.has(p.ppid));
  const ordered = [...roots];
  const seen = new Set(roots.map(p => p.pid));
  for (const parent of ordered) for (const child of targets) {
    if (child.ppid === parent.pid && !seen.has(child.pid)) { seen.add(child.pid); ordered.push(child); }
  }
  for (const target of targets) if (!seen.has(target.pid)) skipped.push({ pid: target.pid, reason: 'Cannot verify process ancestry.' });
  return { roots, children: ordered.slice(roots.length), skipped };
}

interface CleanupPorts {
  ownPids: number[];
  read(): Promise<CleanupSnapshot>;
  signalTerm(pid: number): void;
  sleep(ms: number): Promise<void>;
}
const message = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

/** Parents get time to stop their workers before surviving children receive their own SIGTERM. */
export async function cleanupArchivedThread(threadId: string, ports: CleanupPorts): Promise<CleanupResult> {
  const result: CleanupResult = { stopped: [], stillRunning: [], skipped: [], error: null };
  try {
    const targets = archivedThreadTargets(threadId, { ...await ports.read(), ownPids: ports.ownPids });
    result.skipped = targets.skipped;
    for (const target of [...targets.roots, ...targets.children]) {
      const current = await ports.read();
      if (!current.procs.some(p => p.pid === target.pid)) { result.stopped.push(target.pid); continue; }
      const reason = identityRefusal(target.started, current.times.get(target.pid)?.started ?? null)
        ?? terminateRefusal(target, current, ports.ownPids)
        ?? (current.threadIds.get(target.pid) !== threadId ? 'Thread attribution changed.' : null);
      if (reason) { result.skipped.push({ pid: target.pid, reason }); continue; }
      try { ports.signalTerm(target.pid); }
      catch (cause) { result.skipped.push({ pid: target.pid, reason: message(cause) }); continue; }
      // Until exit is confirmed, a failed read must leave the process reported as running.
      result.stillRunning.push(target.pid);
      for (let attempt = 0; attempt < 6; attempt++) {
        await ports.sleep(500);
        const after = await ports.read();
        const started = after.times.get(target.pid)?.started;
        if (!after.procs.some(p => p.pid === target.pid) || (started && started !== target.started)) {
          result.stillRunning.pop();
          result.stopped.push(target.pid);
          break;
        }
      }
    }
  } catch (cause) { result.error = message(cause); }
  return result;
}

interface ArchiveCleanupOptions {
  delayMs?: number;
  isStillArchived: (threadId: string) => Promise<boolean>;
  cleanupHost: (hostId: string, threadId: string) => Promise<CleanupResult>;
  onLog: (line: string) => void;
  setTimer?: (run: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

/** A state lookup must succeed before cleanup; cancellation also invalidates an in-flight lookup. */
export function createArchiveCleanupScheduler({ delayMs = 60_000, isStillArchived, cleanupHost, onLog,
  setTimer = setTimeout, clearTimer = clearTimeout }: ArchiveCleanupOptions) {
  const pending = new Map<string, { timer?: ReturnType<typeof setTimeout> }>();
  let disposed = false;
  const log = (line: string) => { try { onLog(line); } catch { /* Logging cannot reject a timer callback. */ } };
  function cancel(threadId: string) {
    const entry = pending.get(threadId);
    if (entry?.timer !== undefined) clearTimer(entry.timer);
    pending.delete(threadId);
  }
  return {
    schedule(threadId: string, hostId: string) {
      cancel(threadId);
      if (disposed) return;
      const entry: { timer?: ReturnType<typeof setTimeout> } = {};
      pending.set(threadId, entry);
      entry.timer = setTimer(() => {
        void (async () => {
          try {
            const archived = await isStillArchived(threadId);
            if (pending.get(threadId) !== entry) return;
            pending.delete(threadId);
            if (!archived) { log(`archive cleanup ${threadId}: cancelled by current thread state`); return; }
            const result = await cleanupHost(hostId, threadId);
            log(`archive cleanup ${threadId} on ${hostId}: ${result.stopped.length} stopped, ${result.stillRunning.length} still running, ${result.skipped.length} skipped${result.error ? `; ${result.error}` : ''}`);
          } catch (cause) {
            if (pending.get(threadId) === entry) pending.delete(threadId);
            log(`archive cleanup ${threadId} on ${hostId}: ${message(cause)}`);
          }
        })();
      }, delayMs);
    },
    cancel,
    dispose() { disposed = true; for (const threadId of pending.keys()) cancel(threadId); },
  };
}
