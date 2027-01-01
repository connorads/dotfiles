import type { Proc } from './parse.ts';
import { processOwners, type AppProcess, type ProviderTree } from './triage.ts';

export interface ProcessTime { started: string; ageSec: number | null }
export interface Service {
  rootPid: number; name: string; cwd: string | null; listeners: string[];
  ageSec: number | null; mb: number; evidence: string; processes: AppProcess[];
  threadId?: string; threadStatus: 'active' | 'archived' | null; threadTitle?: string | null;
}

interface ServiceThread { archivedAt: number | null; deletedAt: number | null; title: string | null; titleFallback?: string | null }

/** Each attributed thread is read once; failed lookups leave its state unknown. */
export async function enrichServiceThreads(services: Service[], get: (threadId: string) => Promise<ServiceThread>): Promise<Service[]> {
  const ids = [...new Set(services.flatMap(service => service.threadId ? [service.threadId] : []))];
  const threads = new Map(await Promise.all(ids.map(async id => {
    try { return [id, await get(id)] as const; }
    catch { return [id, null] as const; }
  })));
  return services.map((service): Service => {
    const thread = service.threadId ? threads.get(service.threadId) : null;
    return { ...service, threadStatus: thread ? thread.archivedAt !== null || thread.deletedAt !== null ? 'archived' : 'active' : null,
      threadTitle: thread?.title ?? thread?.titleFallback ?? null };
  }).sort((a, b) => Number(b.threadStatus === 'archived') - Number(a.threadStatus === 'archived') || b.mb - a.mb);
}

export function serviceThreadEvidence(service: Service): string | null {
  return service.threadStatus ? `From ${service.threadStatus} thread: ${service.threadTitle ?? service.threadId ?? 'Unknown title'}` : null;
}

export function parseProcessTimes(text: string): Map<number, ProcessTime> {
  const result = new Map<number, ProcessTime>();
  for (const line of text.split('\n')) {
    const match = line.match(/^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s*$/);
    if (!match) continue;
    result.set(Number(match[1]), { started: match[2]!.replace(/\s+/g, ' '),
      ageSec: Number(match[3] ?? 0) * 86400 + Number(match[4] ?? 0) * 3600 + Number(match[5]) * 60 + Number(match[6]) });
  }
  return result;
}

/** lsof -F pn: retain only the names under each process record. */
export function parseLsofFields(text: string): Map<number, string[]> {
  const result = new Map<number, string[]>();
  let pid: number | null = null;
  for (const line of text.split('\n')) {
    if (/^p\d+$/.test(line)) pid = Number(line.slice(1));
    else if (pid !== null && line.startsWith('n')) result.set(pid, [...new Set([...(result.get(pid) ?? []), line.slice(1)])]);
  }
  return result;
}

export function identityRefusal(expected: string | null, current: string | null): string | null {
  if (!expected || !current) return 'Cannot verify this process start time. Refresh and try again.';
  return expected === current ? null : 'The process start time changed. Refresh and try again.';
}

const nodePrefix = '(?:(?:\\S*\\/)?(?:node|bun)\\s+(?:--\\S+\\s+)*)?';
const astroCommand = new RegExp(`^${nodePrefix}(?:\\S*\\/)?astro(?:\\.m?js)?\\s+(?:dev|preview)(?:\\s|$)`);
const viteCommand = new RegExp(`^${nodePrefix}(?:\\S*\\/)?vite(?:\\.m?js)?(?:\\s|$)`);
const nextCommand = new RegExp(`^${nodePrefix}(?:\\S*\\/)?(?:next(?:\\.m?js)?\\s+(?:dev|start)|next-server)(?:\\s|$)`);
const pythonServerCommand = /^(?:\S*\/)?python(?:\d+(?:\.\d+)*)?(?:\s+-[A-Za-z]+)*\s+-m\s+http\.server(?:\s|$)/;
const workerCommand = new RegExp(`^${nodePrefix}(?:\\S*\\/)?(?:wrangler(?:\\.m?js)?|workerd)(?:\\s|$)`);

/** Match only Playwright or headless browser executables, never arguments mentioning ms-playwright. */
export function isPlaywrightBrowser(command: string): boolean {
  const appIndex = command.indexOf('.app/Contents/');
  if (appIndex !== -1) {
    const prefix = command.slice(0, appIndex + '.app/Contents/'.length);
    return /(?:^|\/)ms-playwright\//.test(prefix)
      || (/\/playwright(?:\/|-)/.test(prefix) && /(?:Chromium|Google Chrome for Testing|Playwright|Nightly|WebKit)\.app\/Contents\/$/.test(prefix));
  }
  const executable = command.trimStart().split(/\s+/, 1)[0] ?? '';
  return /(?:^|\/)ms-playwright\//.test(executable)
    || /(?:^|\/)(?:chrome-)?headless_shell$/.test(executable)
    || (/(?:^|\/)playwright(?:\/|-)/.test(executable) && /(?:webkit|chromium|chrome|firefox)/i.test(executable));
}

export function serviceName(command: string): string | null {
  if (/^(?:\S*\/)?(?:zsh|bash|sh|dash|fish)\s+-c\s/.test(command)) return null;
  if (isPlaywrightBrowser(command)) return 'Browser automation';
  if (astroCommand.test(command)) return 'Astro';
  if (viteCommand.test(command)) return 'Vite';
  if (nextCommand.test(command)) return 'Next.js';
  if (pythonServerCommand.test(command)) return 'Python server';
  if (workerCommand.test(command)) return 'Worker';
  return null;
}

/** Independent roots stay separate even when their working directories match. */
export function developmentServices(procs: Proc[], trees: ProviderTree[], { footprints, times, directories, listeners, threadIds = new Map() }: {
    footprints: Map<number, number>; times: Map<number, ProcessTime>;
    directories: Map<number, string[]>; listeners: Map<number, string[]>;
    threadIds?: Map<number, string>;
  }): Service[] {
  const byPid = new Map(procs.map(p => [p.pid, p]));
  const names = new Map(procs.flatMap(p => { const name = serviceName(p.command); return name ? [[p.pid, name] as const] : []; }));
  const owners = processOwners(procs, trees);
  const groups = new Map<number, Proc[]>();
  for (const proc of procs) {
    let current: Proc | undefined = proc;
    let root: number | null = null;
    const seen = new Set<number>();
    while (current && !seen.has(current.pid)) {
      seen.add(current.pid);
      if (names.has(current.pid)) root = current.pid;
      current = byPid.get(current.ppid);
    }
    if (root !== null) groups.set(root, [...(groups.get(root) ?? []), proc]);
  }
  return [...groups].map(([rootPid, members]): Service => {
    const root = byPid.get(rootPid)!;
    const processes = members.map((p): AppProcess => ({ pid: p.pid, command: p.command.slice(0, 240),
      started: times.get(p.pid)?.started ?? null, mb: footprints.get(p.pid) ?? 0, owner: owners.get(p.pid) ?? null }));
    const protectedWork = processes.some(p => p.owner !== null);
    const memberIds = [...new Set(members.flatMap(p => threadIds.get(p.pid) ?? []))];
    const threadId = threadIds.get(rootPid) ?? (memberIds.length === 1 ? memberIds[0] : undefined);
    return { rootPid, name: names.get(rootPid)!, cwd: directories.get(rootPid)?.[0] ?? null,
      listeners: [...new Set(members.flatMap(p => listeners.get(p.pid) ?? []))],
      ageSec: times.get(rootPid)?.ageSec ?? null, mb: processes.reduce((sum, p) => sum + p.mb, 0),
      evidence: protectedWork ? 'Owned by a BB provider' : threadId ? 'Thread identified by BB_THREAD_ID'
        : root.ppid === 1 ? 'Parent exited; owner unknown' : 'Owner unknown; check running work',
      processes, threadId, threadStatus: null };
  }).sort((a, b) => b.mb - a.mb || (b.ageSec ?? 0) - (a.ageSec ?? 0));
}
