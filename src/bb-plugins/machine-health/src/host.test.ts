// Integration: the real host entry on this machine, through the SDK harness.
// Figures vary by machine; the contract does not. The CPU window logic is unit-tested in cpu.test.ts.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { experimental_createHostEntryHarness } from '@get-bb/plugin-sdk/testing/host';
import entry, { toolPath } from '../host.ts';
import { parseProcCmdline, parseProcStat, readLinuxStartTime } from './linux.ts';
import { parseProcessTimes } from './services.ts';
import { sampleSchema, triageSampleSchema } from '../contracts.ts';

test('the host entry returns contract-valid samples, with CPU on the second call', async () => {
  const harness = experimental_createHostEntryHarness(entry);
  try {
    const cold = await harness.experimental_call('sample', {});
    assert.equal(sampleSchema.safeParse(cold).success, true);
    assert.ok(cold.vitals.disk, 'statfs of $HOME should always read');
    await new Promise(resolve => setTimeout(resolve, 300));
    const warm = await harness.experimental_call('sample', {});
    assert.notEqual(warm.vitals.cpuPct, null);
    assert.ok(warm.vitals.sampledAt >= cold.vitals.sampledAt);
  } finally {
    await harness.experimental_dispose();
  }
});

/** macOS agent sandboxes refuse `ps` (spawn EPERM); Linux reads `/proc` directly. */
const supported = process.platform === 'darwin' || process.platform === 'linux';
const procsReadable = (() => {
  if (process.platform === 'linux') {
    try { return parseProcStat(readFileSync(`/proc/${process.pid}/stat`, 'utf8')) !== null; } catch { return false; }
  }
  if (process.platform === 'darwin') {
    try { return execFileSync('/bin/ps', ['-o', 'pid=', '-p', String(process.pid)], { encoding: 'utf8' }).trim() !== ''; } catch { return false; }
  }
  return false;
})();

test('on macOS and Linux, triage returns contract-valid footprints and process work stays read-only', {
  skip: !supported ? 'macOS and Linux only' : !procsReadable ? 'processes are not readable here (sandbox)' : false,
}, async () => {
  const harness = experimental_createHostEntryHarness(entry);
  try {
    const sample = await harness.experimental_call('triage', {});
    assert.equal(triageSampleSchema.safeParse(sample).success, true);
    assert.ok(sample.apps.length > 0, 'triage should report footprints');
    assert.equal(sample.raw !== null, process.platform === 'darwin');
    const known = await harness.experimental_call('processes', { threadIds: sample.threads.map(thread => thread.threadId) });
    assert.ok(known.threads.every(thread => sample.threads.some(row => row.threadId === thread.threadId)));
    const refused = await harness.experimental_call('terminate', { pid: 1, command: 'init', started: 'unknown' });
    assert.equal(refused.ok, false);
  } finally {
    await harness.experimental_dispose();
  }
});

test('tool PATH puts system dirs first and reaches NixOS tools', () => {
  const dirs = toolPath('/evil:/usr/bin:/home/c/.nix-profile/bin').split(':');
  assert.deepEqual(dirs.slice(0, 5), ['/usr/bin', '/bin', '/usr/sbin', '/sbin', '/run/current-system/sw/bin']);
  assert.deepEqual(dirs.slice(5), ['/evil', '/home/c/.nix-profile/bin']);
});


test('termination refuses a changed identity and confirms a disposable process exits', {
  skip: !supported || !procsReadable ? 'requires readable macOS or Linux processes' : false,
}, async () => {
  const harness = experimental_createHostEntryHarness(entry);
  // A direct child inherits BB's protected provider ancestry when tests run inside BB.
  const pid = Number(execFileSync('/bin/sh', [
    '-c', 'sleep 60 </dev/null >/dev/null 2>&1 & echo "$!"',
  ], { encoding: 'utf8' }).trim());
  try {
    assert.ok(Number.isInteger(pid) && pid > 1);
    let started: string;
    let command: string;
    if (process.platform === 'linux') {
      const stat = parseProcStat(readFileSync(`/proc/${pid}/stat`, 'utf8'))!;
      assert.equal(stat.ppid, 1);
      started = (await readLinuxStartTime(pid))!;
      command = parseProcCmdline(readFileSync(`/proc/${pid}/cmdline`, 'utf8'), stat.comm);
    } else {
      const parent = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'ppid='], { encoding: 'utf8' });
      assert.equal(Number(parent.trim()), 1);
      const table = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'pid=,lstart=,etime='], { encoding: 'utf8' });
      started = parseProcessTimes(table).get(pid)!.started;
      command = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).trim();
    }
    const refused = await harness.experimental_call('terminate', { pid, command, started: 'different' });
    assert.equal(refused.ok, false);
    assert.doesNotThrow(() => process.kill(pid, 0));
    const outcome = await harness.experimental_call('terminate', { pid, command, started });
    assert.deepEqual(outcome, { ok: true, outcome: 'exited' });
  } finally {
    try { process.kill(pid, 'SIGTERM'); } catch (error) {
      assert.ok(error instanceof Error && 'code' in error && error.code === 'ESRCH', String(error));
    }
    await harness.experimental_dispose();
  }
});
