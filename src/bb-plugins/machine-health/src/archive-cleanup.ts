import type { Proc } from './parse.ts';
import { identityRefusal, isPlaywrightBrowser, serviceName, type ProcessTime } from './services.ts';
import { processOwners, terminateRefusal, type Owner, type ProviderTree } from './triage.ts';

export interface CleanupSnapshot {
  procs: Proc[]; trees: ProviderTree[]; threadIds: Map<number, string>; times: Map<number, ProcessTime>;
}
interface CleanupTarget extends Proc { started: string }
export interface CleanupProcess { pid: number; command: string }
export interface CleanupSkip { pid: number; command: string; reason: string }
export interface CleanupResult {
  stopped: CleanupProcess[]; stillRunning: CleanupProcess[]; skipped: CleanupSkip[]; error: string | null;
}

const commandCap = 240;
const logCommandCap = 80;
const logEntryCap = 10;

const hostDaemon = /(?:^|\/)host-daemon\/dist\/daemon-bundle\.mjs(?:\s|$)/;
const shellName = '(?:zsh|bash|sh|dash|ash|mksh|ksh|tcsh|csh|fish|nu|elvish|pwsh)';
const shellCommand = new RegExp(`^(?:(?:\\S*\\/)?env\\s+)?-?(?:\\S*\\/)?${shellName}(?:\\s|$)`);
const shellEval = new RegExp(`^(?:(?:\\S*\\/)?env\\s+)?-?(?:\\S*\\/)?${shellName}\\s+-c(?:\\s|$)`);
const externalTerminal = /^(?:\S*\/)?(?:login|kitty|kitten|alacritty|wezterm-gui|ghostty|iTerm2|Terminal|gnome-terminal(?:-server)?|konsole|foot|tmux:?|screen|zellij)(?:\s|$)/i;
const serviceWrapper = /^(?:(?:\S*\/)?(?:env|node|bun)\s+(?:--\S+\s+)*)?(?:\S*\/)?(?:pnpm|npm|yarn|bun|npx|mise|turbo|concurrently|nodemon|watchexec|tsx)(?:\s|$)/;

const isInteractiveShell = (command: string) => shellCommand.test(command) && !shellEval.test(command);
const isServiceWrapper = (command: string) => shellEval.test(command) || serviceWrapper.test(command);
const trimCommand = (command: string) => command.slice(0, commandCap);

function isDesktopOrTerminalBarrier(command: string): boolean {
  if (command.includes('.app/Contents/') && !isPlaywrightBrowser(command)) return true;
  return externalTerminal.test(command) || isInteractiveShell(command);
}

function referencesThreadStorage(command: string, threadId: string): boolean {
  const marker = `/.bb/thread-storage/${threadId}`;
  let at = command.indexOf(marker);
  while (at !== -1) {
    const next = command[at + marker.length];
    if (next === undefined || next === '/' || /\s/.test(next)) return true;
    at = command.indexOf(marker, at + 1);
  }
  return false;
}

function ancestry(proc: Proc, byPid: Map<number, Proc>): Proc[] {
  const chain: Proc[] = [];
  const seen = new Set<number>();
  let current: Proc | undefined = proc;
  while (current && !seen.has(current.pid)) {
    seen.add(current.pid);
    chain.push(current);
    current = byPid.get(current.ppid);
  }
  return chain;
}

/**
 * Walk upward from an attributed process to BB's host daemon without requiring
 * intermediate shells (like macOS SIP-protected `/bin/zsh`) to expose BB_THREAD_ID.
 */
function isUnderHostDaemonTerminal(chain: Proc[], owners: Map<number, Owner>): boolean {
  for (let i = 0; i < chain.length; i++) {
    const node = chain[i]!;
    if (hostDaemon.test(node.command)) return i > 0 && isInteractiveShell(chain[i - 1]!.command);
    if (owners.get(node.pid)) return false;
  }
  return false;
}

function hitsDetachedBarrier(chain: Proc[], owners: Map<number, Owner>): boolean {
  return chain.some(node => owners.get(node.pid) !== null && owners.get(node.pid) !== undefined || isDesktopOrTerminalBarrier(node.command));
}

function isAllowlistedDetached(chain: Proc[], threadId: string, threadIds: Map<number, string>): boolean {
  return chain.some(node =>
    threadIds.get(node.pid) === threadId && (serviceName(node.command) !== null || referencesThreadStorage(node.command, threadId)),
  );
}

/**
 * Fail-closed target selection: only BB thread-terminal subtrees and detached
 * recognised dev services or thread-storage scripts outside desktop/terminal
 * ancestry may receive SIGTERM.
 */
export function archivedThreadTargets(threadId: string, { procs, trees, threadIds, times, ownPids }: CleanupSnapshot & { ownPids: number[] }) {
  const byPid = new Map(procs.map(p => [p.pid, p]));
  const owners = processOwners(procs, trees);
  const eligible = new Set<number>();
  const detachedRoots: Proc[] = [];
  const refused = new Map<number, string>();

  for (const proc of procs) {
    if (threadIds.get(proc.pid) !== threadId) continue;
    const started = times.get(proc.pid)?.started;
    const hardRefusal = proc.pid <= 1 || ownPids.includes(proc.pid) ? 'That process cannot be ended from here.'
      : owners.get(proc.pid) ? 'This process belongs to BB or its provider infrastructure.'
      : !started?.trim() ? 'Cannot verify this process start time.' : null;
    if (hardRefusal) { refused.set(proc.pid, hardRefusal); continue; }

    const chain = ancestry(proc, byPid);
    if (isUnderHostDaemonTerminal(chain, owners)) {
      eligible.add(proc.pid);
      continue;
    }
    if (hitsDetachedBarrier(chain, owners)) {
      refused.set(proc.pid, 'This process belongs to a desktop app or external terminal.');
      continue;
    }
    if (isAllowlistedDetached(chain, threadId, threadIds)) {
      eligible.add(proc.pid);
      detachedRoots.push(proc);
      continue;
    }
    refused.set(proc.pid, 'Process is not a recognised development service or BB thread terminal.');
  }

  // Climb narrow wrapper parents (`pnpm dev`, `nodemon`, `sh -c`) above allowlisted services.
  for (const seed of detachedRoots) {
    let parent = byPid.get(seed.ppid);
    const seen = new Set([seed.pid]);
    while (parent && !seen.has(parent.pid)) {
      seen.add(parent.pid);
      if (parent.pid <= 1 || ownPids.includes(parent.pid) || threadIds.get(parent.pid) !== threadId) break;
      if (owners.get(parent.pid) || !times.get(parent.pid)?.started?.trim()) break;
      if (!isServiceWrapper(parent.command) || hitsDetachedBarrier(ancestry(parent, byPid), owners)) break;
      eligible.add(parent.pid);
      refused.delete(parent.pid);
      parent = byPid.get(parent.ppid);
    }
  }

  const targets: CleanupTarget[] = [];
  const skipped: CleanupSkip[] = [];
  for (const proc of procs) {
    if (threadIds.get(proc.pid) !== threadId) continue;
    const command = trimCommand(proc.command);
    if (eligible.has(proc.pid)) {
      targets.push({ ...proc, command, started: times.get(proc.pid)!.started });
    } else {
      skipped.push({ pid: proc.pid, command, reason: refused.get(proc.pid) ?? 'Process is not eligible for archive cleanup.' });
    }
  }

  const pids = new Set(targets.map(p => p.pid));
  const roots = targets.filter(p => !pids.has(p.ppid));
  const ordered = [...roots];
  const seen = new Set(roots.map(p => p.pid));
  for (const parent of ordered) for (const child of targets) {
    if (child.ppid === parent.pid && !seen.has(child.pid)) { seen.add(child.pid); ordered.push(child); }
  }
  for (const target of targets) if (!seen.has(target.pid)) skipped.push({ pid: target.pid, command: target.command, reason: 'Cannot verify process ancestry.' });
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
      const entry: CleanupProcess = { pid: target.pid, command: target.command };
      const current = await ports.read();
      if (!current.procs.some(p => p.pid === target.pid)) { result.stopped.push(entry); continue; }
      const reason = identityRefusal(target.started, current.times.get(target.pid)?.started ?? null)
        ?? terminateRefusal(target, current, ports.ownPids)
        ?? (current.threadIds.get(target.pid) !== threadId ? 'Thread attribution changed.' : null);
      if (reason) { result.skipped.push({ ...entry, reason }); continue; }
      try { ports.signalTerm(target.pid); }
      catch (cause) { result.skipped.push({ ...entry, reason: message(cause) }); continue; }
      // Until exit is confirmed, a failed read must leave the process reported as running.
      result.stillRunning.push(entry);
      for (let attempt = 0; attempt < 6; attempt++) {
        await ports.sleep(500);
        const after = await ports.read();
        const started = after.times.get(target.pid)?.started;
        if (!after.procs.some(p => p.pid === target.pid) || (started && started !== target.started)) {
          result.stillRunning.pop();
          result.stopped.push(entry);
          break;
        }
      }
    }
  } catch (cause) { result.error = message(cause); }
  return result;
}

function formatProcessList(entries: CleanupProcess[]): string {
  if (entries.length === 0) return '';
  const shown = entries.slice(0, logEntryCap).map(({ pid, command }) => {
    const compact = command.replace(/\s+/g, ' ').trim();
    const label = compact.length > logCommandCap ? `${compact.slice(0, logCommandCap - 1)}…` : compact;
    return `${pid} (${label})`;
  });
  if (entries.length > logEntryCap) shown.push(`+${entries.length - logEntryCap} more`);
  return ` [${shown.join(', ')}]`;
}

export function formatCleanupSummary(threadId: string, hostId: string, result: CleanupResult): string {
  const stopped = `${result.stopped.length} stopped${formatProcessList(result.stopped)}`;
  const running = `${result.stillRunning.length} still running${formatProcessList(result.stillRunning)}`;
  return `archive cleanup ${threadId} on ${hostId}: ${stopped}, ${running}, ${result.skipped.length} skipped${result.error ? `; ${result.error}` : ''}`;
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
            log(formatCleanupSummary(threadId, hostId, result));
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
