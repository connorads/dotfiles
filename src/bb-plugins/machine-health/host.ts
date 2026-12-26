import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, readdir, realpath, statfs } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { experimental_defineHostEntry } from '@get-bb/plugin-sdk';
import { hostContract } from './contracts.ts';
import { cleanupArchivedThread } from './src/archive-cleanup.ts';
import { createCpuSampler, snapshot } from './src/cpu.ts';
import { parseSsListeners, readLinuxCwds, readLinuxStartTime, readLinuxTable } from './src/linux.ts';
import type { Sample } from './src/machine.ts';
import { parsePs, parseThreadIds, parseTopMem, rawGauge, sysctlKeys } from './src/parse.ts';
import { developmentServices, identityRefusal, parseLsofFields, parseProcessTimes } from './src/services.ts';
import type { Platform } from './src/present.ts';
import { providerTrees, terminateRefusal, threadWork, triage } from './src/triage.ts';
import {
  agentFromExit, batteryFromSysfs, diskFromStatfs, nixosBootParts, parseLsofSsh, parseMeminfo, parseMeminfoSwap,
  parsePmset, parseSsSsh, parseVmStat, rebootFrom, type Battery, type Ssh,
} from './src/vitals-parse.ts';

/**
 * System dirs first so a user PATH cannot shadow lsof or vm_stat. NixOS keeps
 * `ss` and `ssh-add` in /run/current-system/sw/bin, not /usr/bin (the rpi5);
 * the inherited PATH covers other layouts.
 */
export const toolPath = (inherited = process.env.PATH ?? '') =>
  ['/usr/bin', '/bin', '/usr/sbin', '/sbin', '/run/current-system/sw/bin', ...inherited.split(':')]
    .filter((dir, i, all) => dir && all.indexOf(dir) === i).join(':');
const platform: Platform = process.platform === 'darwin' ? 'darwin' : process.platform === 'linux' ? 'linux' : 'other';

/**
 * Output and exit code. Tools get only LC_ALL and PATH (plus `env`), never the
 * worker's own environment. Stdout survives a non-zero exit: sysctl exits 1 on
 * one unknown key but prints the rest. A missing tool, or a spawn refused
 * synchronously (EPERM under a sandbox), reads as empty output and a null code.
 */
function run(file: string, args: string[], signal: AbortSignal, options: { timeoutMs?: number; env?: Record<string, string> } = {}) {
  return new Promise<{ stdout: string; code: number | null }>(resolve => {
    try {
      execFile(file, args, { signal, timeout: options.timeoutMs ?? 15_000, maxBuffer: 64 * 1024 * 1024,
        env: { LC_ALL: 'C', PATH: toolPath(), ...options.env } },
      (error, stdout) => {
        const code = error ? (typeof error.code === 'number' ? error.code : null) : 0;
        resolve({ stdout: typeof stdout === 'string' ? stdout : '', code });
      });
    } catch {
      resolve({ stdout: '', code: null });
    }
  });
}
const capture = async (file: string, args: string[], signal: AbortSignal) => (await run(file, args, signal)).stdout;
const text = (file: string) => readFile(file, 'utf8').catch(() => null);
/** One failing probe must not cost the whole reading: it reads as null. */
const soft = <T,>(read: () => T): T | null => { try { return read(); } catch { return null; } };
const softly = <T,>(read: Promise<T | null>) => read.catch(() => null);

// Module state lives as long as the worker: a warm worker diffs against its last call.
const cpu = createCpuSampler({
  read: () => snapshot(os.cpus()),
  now: Date.now,
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  windowMs: 250,
  maxAgeMs: 60_000,
});

/** sysctl and vm_stat once each: vm_stat feeds both the gauge's wired figure and RAM%. */
async function darwinMemory(signal: AbortSignal) {
  const [sysctl, vmStat] = await Promise.all([
    capture('/usr/sbin/sysctl', [...sysctlKeys], signal),
    capture('/usr/bin/vm_stat', [], signal),
  ]);
  return { raw: rawGauge(sysctl, vmStat), ram: parseVmStat(vmStat), swap: null };
}

let cachedClkTck: number | null = null;
async function linuxClkTck(signal: AbortSignal): Promise<number> {
  if (cachedClkTck !== null) return cachedClkTck;
  const result = await run('getconf', ['CLK_TCK'], signal, { timeoutMs: 2_000 });
  const parsed = Number(result.stdout.trim());
  cachedClkTck = Number.isInteger(parsed) && parsed > 0 ? parsed : 100;
  return cachedClkTck;
}

async function linuxBattery(): Promise<Battery | null> {
  const root = '/sys/class/power_supply';
  const supplies = await readdir(root).catch(() => [] as string[]);
  const bat = supplies.find(name => name.startsWith('BAT'));
  if (!bat) return null;
  const mains = await Promise.all(supplies.map(async name =>
    (await text(path.join(root, name, 'type')))?.trim() === 'Mains' && (await text(path.join(root, name, 'online')))?.trim() === '1'));
  return batteryFromSysfs({
    capacity: await text(path.join(root, bat, 'capacity')),
    status: await text(path.join(root, bat, 'status')),
    mainsOnline: mains.some(Boolean),
  });
}

async function battery(signal: AbortSignal): Promise<Battery | null> {
  if (platform === 'darwin') return parsePmset(await capture('/usr/bin/pmset', ['-g', 'batt'], signal));
  if (platform === 'linux') return linuxBattery();
  return null;
}

/**
 * Agent liveness only matters once SSH is in use. The
 * stable `~/.ssh/agent.sock` symlink wins over the worker's inherited socket.
 * `ssh-add -l` lists key fingerprints on stdout; only the exit code is kept.
 */
async function ssh(signal: AbortSignal): Promise<Ssh | null> {
  let counts: Omit<Ssh, 'agent'>;
  if (platform === 'darwin') {
    const lsof = await run('/usr/sbin/lsof', ['-iTCP:22', '-sTCP:ESTABLISHED', '-n', '-P'], signal);
    // lsof exits 1 when nothing matches; null means the tool is missing.
    if (lsof.code === null) return null;
    counts = parseLsofSsh(lsof.stdout);
  } else if (platform === 'linux') {
    const ss = await run('ss', ['-tnH', 'state', 'established'], signal);
    if (ss.code !== 0) return null;
    counts = parseSsSsh(ss.stdout);
  } else return null;
  if (counts.inbound === 0 && counts.outbound === 0) return { ...counts, agent: 'unchecked' };
  const stable = path.join(os.homedir(), '.ssh', 'agent.sock');
  const socket = existsSync(stable) ? stable : process.env.SSH_AUTH_SOCK;
  if (!socket) return { ...counts, agent: 'down' };
  const probe = await run('ssh-add', ['-l'], signal, { timeoutMs: 1_000, env: { SSH_AUTH_SOCK: socket } });
  return { ...counts, agent: agentFromExit(probe.code) };
}

async function disk() {
  try { return diskFromStatfs(await statfs(os.homedir())); } catch { return null; }
}

async function reboot() {
  const parts = (system: string) => Promise.all(nixosBootParts.map(part => realpath(`/run/${system}/${part}`).catch(() => null)));
  const [booted, current] = await Promise.all([parts('booted-system'), parts('current-system')]);
  return rebootFrom({ debianFlag: existsSync('/var/run/reboot-required'), booted, current });
}

/**
 * The process table and each provider tree. On macOS `ps -E` appends every
 * process's environment; on Linux `/proc/<pid>/environ` is read directly.
 * Both parsers keep only BB_THREAD_ID and drop the rest, secrets included.
 */
async function readProcesses(signal: AbortSignal) {
  if (platform === 'linux') {
    const { procs, threadIds, trees } = await readLinuxTable({ clkTck: await linuxClkTck(signal), signal });
    return { procs, threadIds, trees };
  }
  if (platform !== 'darwin') throw new Error('Process inspection requires macOS or Linux.');
  const [ps, env] = await Promise.all([
    capture('/bin/ps', ['-axo', 'pid=,ppid=,command='], signal),
    capture('/bin/ps', ['-E', '-axo', 'pid=,command='], signal),
  ]);
  const procs = parsePs(ps);
  // An empty table means ps failed, not that nothing runs: the hibernate gate must not read it as idle.
  if (procs.length === 0) throw new Error('ps returned no processes');
  const threadIds = parseThreadIds(env);
  return { procs, threadIds, trees: providerTrees(procs, threadIds) };
}

async function readStartTime(pid: number, signal: AbortSignal): Promise<string | null> {
  if (platform === 'linux') return readLinuxStartTime(pid);
  if (platform !== 'darwin') return null;
  return parseProcessTimes(await capture('/bin/ps', ['-p', String(pid), '-o', 'pid=,lstart=,etime='], signal)).get(pid)?.started ?? null;
}

async function hasProcessExited(pid: number, started: string, signal: AbortSignal): Promise<boolean> {
  if (platform === 'linux') {
    const current = await readLinuxStartTime(pid);
    return current === null || current !== started;
  }
  const probe = await run('/bin/ps', ['-p', String(pid), '-o', 'pid=,lstart=,etime='], signal);
  const current = parseProcessTimes(probe.stdout).get(pid);
  return probe.code === 1 || (probe.code === 0 && Boolean(current && current.started !== started));
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    sample: async (_input, { signal }): Promise<Sample> => {
      const [cpuPct, memory, dsk, bat, sh, rb] = await Promise.all([
        softly(cpu()),
        platform === 'darwin' ? softly(darwinMemory(signal))
          : platform === 'linux' ? softly(text('/proc/meminfo').then(info => ({
            raw: null, ram: parseMeminfo(info ?? ''), swap: parseMeminfoSwap(info ?? ''),
          })))
          : null,
        disk(), softly(battery(signal)), softly(ssh(signal)), softly(reboot()),
      ]);
      const uptime = soft(os.uptime);
      return {
        vitals: {
          hostname: os.hostname(), platform, arch: os.arch(), uptimeSec: uptime === null ? null : Math.round(uptime),
          cores: soft(() => os.cpus().length) ?? 0, load1: soft(() => os.loadavg()[0]) ?? 0,
          cpuPct, memory: memory?.ram ?? null, swap: memory?.swap ?? null, disk: dsk, battery: bat, ssh: sh, reboot: rb,
          sampledAt: Date.now(),
        },
        memory: memory?.raw ?? null,
      };
    },
    triage: async (_input, { signal }) => {
      if (platform === 'linux') {
        const clkTck = await linuxClkTck(signal);
        const [table, ports] = await Promise.all([
          readLinuxTable({ clkTck, includeFootprints: true, signal }),
          run('ss', ['-tnlpH'], signal),
        ]);
        const result = triage(table.procs, table.trees, table.footprints);
        for (const app of result.apps) for (const proc of app.processes) proc.started = table.times.get(proc.pid)?.started ?? null;
        const listeners = parseSsListeners(ports.stdout);
        const preliminary = developmentServices(table.procs, table.trees, {
          footprints: table.footprints, times: table.times, directories: new Map(), listeners, threadIds: table.threadIds,
        }).slice(0, 50);
        const directories = preliminary.length
          ? await readLinuxCwds(preliminary.map(s => s.rootPid), '/proc', signal) : new Map<number, string[]>();
        const services = developmentServices(table.procs, table.trees, {
          footprints: table.footprints, times: table.times, directories, listeners, threadIds: table.threadIds,
        }).slice(0, 50);
        const serviceError = !table.uptimeReadable || ports.code !== 0
          ? 'Some process ages, directories or listeners could not be read. Missing values are unknown.' : null;
        return { raw: null, ...result, services, serviceError };
      }
      if (platform !== 'darwin') throw new Error('Process triage requires macOS or Linux.');
      // top reads phys_footprint for every process in one call (about 0.8 s), so RSS never picks the sample.
      const [{ raw }, { procs, trees, threadIds }, top] = await Promise.all([
        darwinMemory(signal), readProcesses(signal), capture('/usr/bin/top', ['-l', '1', '-stats', 'pid,mem'], signal),
      ]);
      const footprints = parseTopMem(top);
      const result = triage(procs, trees, footprints);
      const [timing, ports] = await Promise.all([
        run('/bin/ps', ['-axo', 'pid=,lstart=,etime='], signal),
        run('/usr/sbin/lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn'], signal),
      ]);
      const times = parseProcessTimes(timing.stdout);
      const listeners = parseLsofFields(ports.stdout);
      const preliminary = developmentServices(procs, trees, { footprints, times, directories: new Map(), listeners, threadIds }).slice(0, 50);
      const cwd = preliminary.length ? await run('/usr/sbin/lsof',
        ['-a', '-p', preliminary.map(s => s.rootPid).join(','), '-d', 'cwd', '-Fn'], signal) : null;
      for (const app of result.apps) for (const proc of app.processes) proc.started = times.get(proc.pid)?.started ?? null;
      const services = developmentServices(procs, trees, { footprints, times, directories: parseLsofFields(cwd?.stdout ?? ''), listeners, threadIds }).slice(0, 50);
      const serviceError = timing.code !== 0 || times.size === 0 || ports.code === null || (ports.code !== 0 && ports.code !== 1) || (cwd && cwd.code !== 0)
        ? 'Some process ages, directories or listeners could not be read. Missing values are unknown.' : null;
      return { raw, ...result, services, serviceError };
    },
    processes: async ({ threadIds }, { signal }) => {
      const { procs, trees } = await readProcesses(signal);
      return { threads: threadWork(trees, procs, threadIds) };
    },
    cleanupThread: async ({ threadId }, { signal }) => {
      if (platform !== 'darwin' && platform !== 'linux') {
        return { stopped: [], stillRunning: [], skipped: [], error: 'Archive cleanup requires macOS or Linux.' };
      }
      return cleanupArchivedThread(threadId, {
        ownPids: [process.pid, process.ppid],
        read: async () => {
          signal.throwIfAborted();
          if (platform === 'linux') {
            const table = await readLinuxTable({ clkTck: await linuxClkTck(signal), signal });
            signal.throwIfAborted();
            return { procs: table.procs, trees: table.trees, threadIds: table.threadIds, times: table.times };
          }
          const [table, timing] = await Promise.all([
            readProcesses(signal), run('/bin/ps', ['-axo', 'pid=,lstart=,etime='], signal),
          ]);
          signal.throwIfAborted();
          if (timing.code !== 0) throw new Error('Cannot read process start times.');
          return { ...table, times: parseProcessTimes(timing.stdout) };
        },
        signalTerm: pid => { signal.throwIfAborted(); process.kill(pid, 'SIGTERM'); },
        sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
      });
    },
    terminate: async ({ pid, command, started }, { signal }) => {
      const identity = identityRefusal(started, await readStartTime(pid, signal));
      if (identity) return { ok: false as const, reason: identity };
      const reason = terminateRefusal({ pid, command }, await readProcesses(signal), [process.pid, process.ppid]);
      if (reason) return { ok: false as const, reason };
      try {
        process.kill(pid, 'SIGTERM');
        for (let attempt = 0; attempt < 6; attempt++) {
          await new Promise(resolve => setTimeout(resolve, 500));
          if (await hasProcessExited(pid, started, signal)) {
            return { ok: true as const, outcome: 'exited' as const };
          }
        }
        return { ok: true as const, outcome: 'still-running' as const };
      } catch (cause) {
        return { ok: false as const, reason: cause instanceof Error ? cause.message : String(cause) };
      }
    },
  },
});
