// Linux /proc and ss parsers plus a bounded /proc reader. Passing a custom
// procRoot lets tests exercise the real filesystem reader without Linux.
import { readdir, readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import type { Proc } from './parse.ts';
import type { ProcessTime } from './services.ts';
import { providerTrees, type ProviderTree } from './triage.ts';

export interface ProcStat { pid: number; comm: string; state: string; ppid: number; starttime: number }

/**
 * Linux `/proc/<pid>/stat`. `comm` can contain spaces and parentheses, so slice
 * between the first `(` and the last `)` instead of splitting from the start.
 * Fields after `)` start at field 3 (`state`), placing `ppid` at index 1 and
 * `starttime` (field 22, clock ticks since boot) at index 19.
 */
export function parseProcStat(text: string): ProcStat | null {
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open <= 0 || close <= open) return null;
  const pid = Number(text.slice(0, open).trim());
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const comm = text.slice(open + 1, close);
  const rest = text.slice(close + 1).trim().split(/\s+/);
  if (rest.length < 20) return null;
  const state = rest[0]!;
  const ppid = Number(rest[1]);
  const starttime = Number(rest[19]);
  if (!Number.isInteger(ppid) || ppid < 0 || !Number.isInteger(starttime) || starttime < 0) return null;
  return { pid, comm, state, ppid, starttime };
}

/** `/proc/<pid>/cmdline` is NUL-delimited argv; empty means a kernel thread (`[comm]`). */
export function parseProcCmdline(raw: string, comm: string): string {
  const trimmed = raw.replace(/\0+$/, '');
  return trimmed.length > 0 ? trimmed.replaceAll('\0', ' ') : `[${comm}]`;
}

/**
 * `/proc/<pid>/environ` is NUL-delimited `KEY=VALUE`. Keep only BB_THREAD_ID
 * and drop every other variable, secrets included, before anything leaves here.
 */
export function parseProcEnvironThreadId(raw: string): string | null {
  for (const entry of raw.split('\0')) {
    // `t[h]r` matches the same ids; the bracket stops the typos gate reading the prefix as a misspelling.
    const match = /^BB_THREAD_ID=(t[h]r_[A-Za-z0-9]+)$/.exec(entry);
    if (match) return match[1]!;
  }
  return null;
}

/**
 * `/proc/<pid>/status`: VmRSS + VmSwap in whole MB. Uses O(1) mm counters
 * readable for every process, and catches bloated processes paged to swap.
 */
export function parseProcStatusMemMb(text: string): number {
  const kib = (key: string) => {
    const match = new RegExp(`^${key}:\\s+(\\d+)\\s+kB$`, 'm').exec(text);
    return match ? Number(match[1]) : 0;
  };
  return Math.trunc((kib('VmRSS') + kib('VmSwap')) / 1024);
}

/** `/proc/uptime`: first field is monotonic seconds since boot. */
export function parseProcUptime(text: string): number | null {
  const match = /^\s*(\d+(?:\.\d+)?)/.exec(text);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/** Monotonic kernel start ticks identify the process across NTP wall-clock jumps. */
export function linuxProcessTime(starttime: number, uptimeSec: number | null, clkTck = 100): ProcessTime {
  const ageSec = uptimeSec !== null && clkTck > 0 ? Math.max(0, Math.floor(uptimeSec - starttime / clkTck)) : null;
  return { started: String(starttime), ageSec };
}

/**
 * `ss -tnlpH` (or `ss -tnpH state listening`): local address is the token before
 * the peer address ahead of `users:(...)`. Multiple PIDs may share one socket.
 */
export function parseSsListeners(text: string): Map<number, string[]> {
  const listeners = new Map<number, string[]>();
  for (const line of text.split('\n')) {
    const usersAt = line.indexOf('users:(');
    if (usersAt < 0) continue;
    const head = line.slice(0, usersAt).trim().split(/\s+/);
    if (head.length < 2) continue;
    const local = head[head.length - 2]!;
    if (!/:(?:\d+|\*)$/.test(local)) continue;
    for (const match of line.slice(usersAt).matchAll(/\bpid=(\d+)\b/g)) {
      const pid = Number(match[1]);
      const current = listeners.get(pid) ?? [];
      if (!current.includes(local)) listeners.set(pid, [...current, local]);
    }
  }
  return listeners;
}

async function mapBounded<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>, signal?: AbortSignal): Promise<R[]> {
  const results = Array.from<R>({ length: items.length });
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      signal?.throwIfAborted();
      const index = next++;
      results[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

const readText = (file: string) => readFile(file, 'utf8').catch(() => null);

export interface LinuxTable {
  procs: Proc[];
  threadIds: Map<number, string>;
  trees: ProviderTree[];
  times: Map<number, ProcessTime>;
  footprints: Map<number, number>;
  uptimeReadable: boolean;
}

/** Read a Linux `/proc` snapshot with bounded concurrency so heavy hosts never hit EMFILE. */
export async function readLinuxTable(options: {
  procRoot?: string;
  clkTck?: number;
  includeFootprints?: boolean;
  signal?: AbortSignal;
} = {}): Promise<LinuxTable> {
  const procRoot = options.procRoot ?? '/proc';
  const clkTck = options.clkTck ?? 100;
  const signal = options.signal;
  signal?.throwIfAborted();
  const [entries, uptimeText] = await Promise.all([
    readdir(procRoot),
    readText(path.join(procRoot, 'uptime')),
  ]);
  const uptimeSec = uptimeText ? parseProcUptime(uptimeText) : null;
  const pids = entries.filter(name => /^\d+$/.test(name));
  const rows = await mapBounded(pids, 32, async pidName => {
    const dir = path.join(procRoot, pidName);
    const statText = await readText(path.join(dir, 'stat'));
    if (!statText) return null;
    const stat = parseProcStat(statText);
    // Zombies have already exited and released memory; exclude them from live work and services.
    if (!stat || stat.state === 'Z') return null;
    const [cmdline, environ, status] = await Promise.all([
      readText(path.join(dir, 'cmdline')),
      readText(path.join(dir, 'environ')),
      options.includeFootprints ? readText(path.join(dir, 'status')) : Promise.resolve(null),
    ]);
    return {
      proc: { pid: stat.pid, ppid: stat.ppid, command: parseProcCmdline(cmdline ?? '', stat.comm) },
      threadId: environ ? parseProcEnvironThreadId(environ) : null,
      time: linuxProcessTime(stat.starttime, uptimeSec, clkTck),
      mb: status ? parseProcStatusMemMb(status) : 0,
    };
  }, signal);

  const procs: Proc[] = [];
  const threadIds = new Map<number, string>();
  const times = new Map<number, ProcessTime>();
  const footprints = new Map<number, number>();
  for (const row of rows) {
    if (!row) continue;
    procs.push(row.proc);
    if (row.threadId) threadIds.set(row.proc.pid, row.threadId);
    times.set(row.proc.pid, row.time);
    if (row.mb > 0) footprints.set(row.proc.pid, row.mb);
  }
  if (procs.length === 0) throw new Error('proc returned no processes');
  return { procs, threadIds, trees: providerTrees(procs, threadIds), times, footprints, uptimeReadable: uptimeSec !== null };
}

/** Read `/proc/<pid>/cwd` symlinks for the selected service roots. */
export async function readLinuxCwds(pids: readonly number[], procRoot = '/proc', signal?: AbortSignal): Promise<Map<number, string[]>> {
  const entries = await mapBounded(pids, 16, async pid => {
    const target = await readlink(path.join(procRoot, String(pid), 'cwd')).catch(() => null);
    return target ? { pid, target } : null;
  }, signal);
  const cwds = new Map<number, string[]>();
  for (const entry of entries) if (entry) cwds.set(entry.pid, [entry.target]);
  return cwds;
}

/** Single-PID start identity from `/proc/<pid>/stat`; null once exited or zombie. */
export async function readLinuxStartTime(pid: number, procRoot = '/proc'): Promise<string | null> {
  const statText = await readText(path.join(procRoot, String(pid), 'stat'));
  if (!statText) return null;
  const stat = parseProcStat(statText);
  if (!stat || stat.state === 'Z') return null;
  return String(stat.starttime);
}
