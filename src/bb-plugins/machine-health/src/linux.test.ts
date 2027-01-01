import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cleanupArchivedThread } from './archive-cleanup.ts';
import {
  linuxProcessTime, parseProcCmdline, parseProcEnvironThreadId, parseProcStat, parseProcStatusMemMb,
  parseProcUptime, parseSsListeners, readLinuxCwds, readLinuxStartTime, readLinuxTable,
} from './linux.ts';
import { developmentServices } from './services.ts';
import { triage } from './triage.ts';

function statLine(row: { pid: number; comm: string; state?: string; ppid: number; starttime: number }) {
  // Fields 3..22: state, ppid, then 17 numeric fields, then starttime, plus trailing fields.
  const mid = Array.from({ length: 17 }, () => '0').join(' ');
  return `${row.pid} (${row.comm}) ${row.state ?? 'S'} ${row.ppid} ${mid} ${row.starttime} 100000 500\n`;
}

test('parseProcStat handles spaces and nested parentheses inside comm', () => {
  const parsed = parseProcStat(statLine({ pid: 4210, comm: 'Web Content (2)', state: 'S', ppid: 1200, starttime: 987654 }));
  assert.deepEqual(parsed, { pid: 4210, comm: 'Web Content (2)', state: 'S', ppid: 1200, starttime: 987654 });
  assert.equal(parseProcStat('malformed'), null);
  assert.equal(parseProcStat('10 (short) S 1 0 0'), null);
});

test('parseProcCmdline joins NUL-delimited argv and falls back to bracketed comm', () => {
  assert.equal(parseProcCmdline('/nix/store/node/bin/node\x00vite\x00--host\x00127.0.0.1\x00', 'node'), '/nix/store/node/bin/node vite --host 127.0.0.1');
  assert.equal(parseProcCmdline('', 'kworker/0:1'), '[kworker/0:1]');
});

test('parseProcEnvironThreadId extracts only BB_THREAD_ID and drops secrets', () => {
  const raw = 'HOME=/home/c\0EXAMPLE_SECRET=synthetic-token-value\0BB_THREAD_ID=thr_demo1\0PATH=/bin\0';
  assert.equal(parseProcEnvironThreadId(raw), 'thr_demo1');
  assert.equal(parseProcEnvironThreadId('BB_THREAD_ID=not_a_thread\0HOME=/home/c\0'), null);
  assert.equal(parseProcEnvironThreadId(''), null);
});

test('parseProcStatusMemMb sums VmRSS and VmSwap into whole MB', () => {
  const status = 'Name:\tnode\nVmSize:\t4000000 kB\nVmRSS:\t  512000 kB\nRssAnon:\t  400000 kB\nVmSwap:\t  262144 kB\n';
  assert.equal(parseProcStatusMemMb(status), 756);
  assert.equal(parseProcStatusMemMb('Name:\tkthreadd\nState:\tS (sleeping)\n'), 0);
});

test('parseProcUptime and linuxProcessTime compute monotonic age and identity', () => {
  assert.equal(parseProcUptime('432100.45 3120000.12\n'), 432100.45);
  assert.equal(parseProcUptime('bad'), null);
  assert.deepEqual(linuxProcessTime(40000000, 432100.45, 100), { started: '40000000', ageSec: 32100 });
  assert.deepEqual(linuxProcessTime(40000000, null, 100), { started: '40000000', ageSec: null });
});

test('parseSsListeners handles IPv4, IPv6, wildcards, spaces in names and shared sockets', () => {
  const ss = [
    'LISTEN 0 511 127.0.0.1:5173 0.0.0.0:* users:(("node",pid=100,fd=21))',
    'LISTEN 0 511 [::1]:3000 [::]:* users:(("next server",pid=200,fd=19),("next server",pid=201,fd=19))',
    'LISTEN 0 4096 *:8080 *:* users:(("python3",pid=100,fd=3))',
    '0 511 127.0.0.1:4321 0.0.0.0:* users:(("astro",pid=300,fd=9))',
    'LISTEN 0 128 0.0.0.0:22 0.0.0.0:*',
  ].join('\n');
  assert.deepEqual([...parseSsListeners(ss)], [
    [100, ['127.0.0.1:5173', '*:8080']],
    [200, ['[::1]:3000']],
    [201, ['[::1]:3000']],
    [300, ['127.0.0.1:4321']],
  ]);
});

test('readLinuxTable reads a real /proc-shaped directory tree end to end', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mh-proc-'));
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'mh-cwd-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  });

  await writeFile(path.join(root, 'uptime'), '1000.00 4000.00\n');
  await writeFile(path.join(root, 'cpuinfo'), 'not a pid\n');

  const writeProc = async (pid: number, opts: {
    comm: string; state?: string; ppid: number; starttime: number; cmdline?: string; environ?: string; status?: string; cwd?: string;
  }) => {
    const dir = path.join(root, String(pid));
    await mkdir(dir);
    await writeFile(path.join(dir, 'stat'), statLine({ pid, comm: opts.comm, state: opts.state, ppid: opts.ppid, starttime: opts.starttime }));
    if (opts.cmdline !== undefined) await writeFile(path.join(dir, 'cmdline'), opts.cmdline);
    if (opts.environ !== undefined) await writeFile(path.join(dir, 'environ'), opts.environ);
    if (opts.status !== undefined) await writeFile(path.join(dir, 'status'), opts.status);
    if (opts.cwd) await symlink(opts.cwd, path.join(dir, 'cwd'));
  };

  await writeProc(10, {
    comm: 'node', ppid: 1, starttime: 1000,
    cmdline: '/nix/store/node/bin/node\0/home/c/.local/share/mise/installs/npm-bb-app/0.51.0/node_modules/bb-app/host-daemon/dist/bb-provider-bridge-worker.mjs\0',
    status: 'VmRSS:\t 102400 kB\nVmSwap:\t 0 kB\n',
  });
  await writeProc(21, {
    comm: 'claude', ppid: 10, starttime: 2000,
    cmdline: '/home/c/.local/share/mise/installs/claude/claude\0--output-format\0stream-json\0',
    environ: 'SECRET=drop-me\0BB_THREAD_ID=thr_linux1\0',
    status: 'VmRSS:\t 614400 kB\nVmSwap:\t 102400 kB\n',
  });
  await writeProc(30, {
    comm: 'node', ppid: 1, starttime: 5000,
    cmdline: 'node\x00/work/demo/node_modules/.bin/vite\x00--host\x00127.0.0.1\x00',
    environ: 'BB_THREAD_ID=thr_old\0',
    status: 'VmRSS:\t 204800 kB\nVmSwap:\t 51200 kB\n',
    cwd: workDir,
  });
  // Zombie process must be ignored as already exited.
  await writeProc(40, { comm: 'defunct', state: 'Z', ppid: 21, starttime: 6000, cmdline: '' });
  // Unreadable environ (simulating another user's process) must still appear in Apps without failing.
  await writeProc(50, {
    comm: 'postgres', ppid: 1, starttime: 1500,
    cmdline: '/nix/store/pg/bin/postgres\0-D\0/var/lib/pg\0',
    environ: 'ROOT_SECRET=nope\0',
    status: 'VmRSS:\t 307200 kB\n',
  });
  await chmod(path.join(root, '50', 'environ'), 0o000);
  t.after(async () => { await chmod(path.join(root, '50', 'environ'), 0o600).catch(() => {}); });

  const table = await readLinuxTable({ procRoot: root, clkTck: 100, includeFootprints: true });
  assert.equal(table.uptimeReadable, true);
  assert.deepEqual(table.procs.map(p => p.pid).sort((a, b) => a - b), [10, 21, 30, 50]);
  assert.equal(table.threadIds.get(21), 'thr_linux1');
  assert.equal(table.threadIds.get(30), 'thr_old');
  assert.equal(table.threadIds.has(50), false);
  assert.deepEqual(table.trees, [{ threadId: 'thr_linux1', rootPid: 21, pids: [21] }]);
  assert.equal(table.footprints.get(21), 700);
  assert.equal(table.footprints.get(30), 250);
  assert.deepEqual(table.times.get(30), { started: '5000', ageSec: 950 });

  const cwds = await readLinuxCwds([30, 9999], root);
  assert.deepEqual([...cwds], [[30, [workDir]]]);

  const triaged = triage(table.procs, table.trees, table.footprints);
  assert.deepEqual(triaged.threads, [{ threadId: 'thr_linux1', rootPid: 21, processes: 1, mb: 700, work: null }]);
  assert.deepEqual(triaged.apps.map(a => [a.app, a.mb]), [['claude', 700], ['node', 350], ['postgres', 300]]);

  const services = developmentServices(table.procs, table.trees, {
    footprints: table.footprints, times: table.times, directories: cwds,
    listeners: parseSsListeners('LISTEN 0 511 127.0.0.1:5173 0.0.0.0:* users:(("node",pid=30,fd=21))'),
    threadIds: table.threadIds,
  });
  assert.equal(services.length, 1);
  assert.equal(services[0]!.name, 'Vite');
  assert.equal(services[0]!.cwd, workDir);
  assert.deepEqual(services[0]!.listeners, ['127.0.0.1:5173']);
  assert.equal(services[0]!.threadId, 'thr_old');
  assert.equal(services[0]!.mb, 250);

  assert.equal(await readLinuxStartTime(30, root), '5000');
  assert.equal(await readLinuxStartTime(40, root), null);
  assert.equal(await readLinuxStartTime(9999, root), null);
});

test('archive cleanup stops attributed Linux processes and respects PID reuse via /proc starttime', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mh-proc-clean-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  await writeFile(path.join(root, 'uptime'), '500.00 1000.00\n');
  const writeProc = async (p: { pid: number; ppid: number; starttime: number; cmdline: string; environ: string }) => {
    const dir = path.join(root, String(p.pid));
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'stat'), statLine({ pid: p.pid, comm: 'node', ppid: p.ppid, starttime: p.starttime }));
    await writeFile(path.join(dir, 'cmdline'), p.cmdline);
    await writeFile(path.join(dir, 'environ'), p.environ);
  };
  await writeProc({ pid: 300, ppid: 1, starttime: 1200, cmdline: 'node\x00vite\x00', environ: 'BB_THREAD_ID=thr_arch\x00' });
  await writeProc({ pid: 301, ppid: 300, starttime: 1205, cmdline: 'node\x00worker.js\x00', environ: 'BB_THREAD_ID=thr_arch\x00' });
  const signalled: number[] = [];
  const result = await cleanupArchivedThread('thr_arch', {
    ownPids: [9999],
    read: () => readLinuxTable({ procRoot: root, clkTck: 100 }),
    signalTerm: pid => {
      signalled.push(pid);
      // Simulate parent exiting on SIGTERM and child PID being reused with a new starttime.
      if (pid === 300) rmSync(path.join(root, '300'), { recursive: true, force: true });
      if (pid === 301) writeFileSync(path.join(root, '301', 'stat'), statLine({ pid: 301, comm: 'node', ppid: 1, starttime: 9999 }));
    },
    sleep: async () => {},
  });
  assert.deepEqual(signalled, [300, 301]);
  assert.deepEqual(result.stopped, [{ pid: 300, command: 'node vite' }, { pid: 301, command: 'node worker.js' }]);
  assert.deepEqual(result.stillRunning, []);
  assert.equal(result.error, null);
});
