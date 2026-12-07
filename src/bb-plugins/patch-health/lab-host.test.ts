import { access, chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { createLabHost } from './lab-host';

async function freshDir(prefix = 'patch-health-lab-host-') {
  return mkdtemp(join(tmpdir(), prefix));
}

async function exists(path: string) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

test('labStatus returns none when no pointer file exists', async () => {
  const stateDir = await freshDir();
  let calls = 0;
  const host = createLabHost({
    directory: stateDir,
    execute: async () => { calls++; return '{}'; },
  });
  expect(await host.labStatus()).toEqual({ kind: 'none' });
  expect(calls).toBe(0);
});

test('labStatus unlinks a stale pointer and returns none when the temp directory is gone', async () => {
  const stateDir = await freshDir();
  const pointer = join(stateDir, 'current.json');
  const vanishedRoot = join(stateDir, 'bb-patch-lab-vanished');
  await writeFile(pointer, JSON.stringify({ root: vanishedRoot }));
  let calls = 0;
  const host = createLabHost({
    directory: stateDir,
    execute: async () => { calls++; return '{}'; },
  });
  expect(await host.labStatus()).toEqual({ kind: 'none' });
  expect(calls).toBe(0);
  expect(await exists(pointer)).toBe(false);
});

test('labStatus unlinks a stale pointer when a temp lab directory has lost lab.json', async () => {
  const stateDir = await freshDir();
  const pointer = join(stateDir, 'current.json');
  const emptyLabRoot = join(stateDir, 'bb-patch-lab-cleaned');
  await mkdir(emptyLabRoot, { mode: 0o700 });
  await writeFile(pointer, JSON.stringify({ root: emptyLabRoot }));
  let calls = 0;
  const host = createLabHost({
    directory: stateDir,
    execute: async () => { calls++; return '{}'; },
  });
  expect(await host.labStatus()).toEqual({ kind: 'none' });
  expect(calls).toBe(0);
  expect(await exists(pointer)).toBe(false);
});

test('labStatus keeps corrupt pointer errors unavailable without deleting the pointer', async () => {
  const stateDir = await freshDir();
  const pointer = join(stateDir, 'current.json');
  await writeFile(pointer, '{not-json');
  const host = createLabHost({
    directory: stateDir,
    execute: async () => { throw new Error('Should not run'); },
  });
  const result = await host.labStatus();
  expect(result.kind).toBe('unavailable');
  expect(await exists(pointer)).toBe(true);
});

test('labStatus keeps permission errors unavailable without deleting the pointer', async () => {
  const stateDir = await freshDir();
  const pointer = join(stateDir, 'current.json');
  const lockedRoot = join(stateDir, 'bb-patch-lab-locked');
  await mkdir(lockedRoot, { mode: 0o700 });
  await writeFile(join(lockedRoot, 'lab.json'), '{}');
  await writeFile(pointer, JSON.stringify({ root: lockedRoot }));
  await chmod(lockedRoot, 0o000);
  try {
    const host = createLabHost({
      directory: stateDir,
      execute: async () => { throw new Error('Should not run'); },
    });
    const result = await host.labStatus();
    expect(result.kind).toBe('unavailable');
    if (result.kind === 'unavailable') expect(result.reason).toMatch(/EACCES|permission denied/i);
    expect(await exists(pointer)).toBe(true);
  } finally {
    await chmod(lockedRoot, 0o700);
  }
});

test('labStatus keeps non-ENOENT script failures unavailable without deleting the pointer', async () => {
  const stateDir = await freshDir();
  const pointer = join(stateDir, 'current.json');
  const labRoot = join(stateDir, 'bb-patch-lab-broken');
  await mkdir(labRoot, { mode: 0o700 });
  await writeFile(join(labRoot, 'lab.json'), '{}');
  await writeFile(pointer, JSON.stringify({ root: labRoot }));
  const host = createLabHost({
    directory: stateDir,
    execute: async () => { throw new Error(JSON.stringify({ error: 'Invalid rehearsal identity' })); },
  });
  expect(await host.labStatus()).toEqual({ kind: 'unavailable', reason: 'Invalid rehearsal identity' });
  expect(await exists(pointer)).toBe(true);
});

test('labStatus returns available when the lab exists and status succeeds', async () => {
  const stateDir = await freshDir();
  const pointer = join(stateDir, 'current.json');
  const labRoot = join(stateDir, 'bb-patch-lab-ok');
  await mkdir(labRoot, { mode: 0o700 });
  await writeFile(join(labRoot, 'lab.json'), '{}');
  await writeFile(pointer, JSON.stringify({ root: labRoot }));
  const lab = {
    id: 'bb-patch-lab-ok',
    phase: 'ready' as const,
    revision: 2,
    events: ['Prepared'],
    checks: { offline: 'passed' as const },
    liveActivation: false as const,
    root: labRoot,
  };
  let seenArgs: string[] = [];
  const host = createLabHost({
    directory: stateDir,
    execute: async (_executable, args) => {
      seenArgs = args;
      return JSON.stringify(lab);
    },
  });
  expect(await host.labStatus()).toEqual({ kind: 'available', lab });
  expect(seenArgs.slice(-2)).toEqual(['status', labRoot]);
});
