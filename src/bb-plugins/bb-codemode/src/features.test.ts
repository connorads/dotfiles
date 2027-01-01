import { RunExtras } from './extras.ts';
import { patches } from './patches.ts';
import { it, expect } from 'vitest';
import { compileStructuredSchema } from './schema.ts';
import { makeResultRegistry, formatResultReply } from './adapters.ts';

it('coaches accepted repairs and still rejects out-of-range values', () => {
  const registry = makeResultRegistry();
  registry.register(
    'sample',
    compileStructuredSchema({
      type: 'object',
      properties: { count: { type: 'integer', maximum: 5 } },
      required: ['count'],
    }),
  );
  const submit = (count: string) => registry.submit({ callId: 'sample' }, { value: { count } });
  expect(submit('8').kind).toBe('rejected');
  const fixed = submit('4');
  expect(fixed).toMatchObject({
    kind: 'accepted',
    value: { count: 4 },
    repair: { before: { count: '4' }, after: { count: 4 } },
  });
  expect(formatResultReply(fixed).text).toMatch(/^<tool-repair>/);
});

it('keeps bounded whole UTF-8 characters and counts hunk lines, excluding headers', () => {
  const patch =
    'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+y\ndiff --git a/b b/b\n@@ -0 +1 @@\n+' + '🌲'.repeat(100);
  const files = patches('demo', patch, 100);
  expect(files.map((f) => [f.path, f.added, f.removed])).toEqual([
    ['a', 1, 1],
    ['b', 1, 0],
  ]);
  expect(files[1]?.partial).toBe(true);
  expect(files[1]?.patch).not.toContain('�');
  expect(Buffer.byteLength(files.map((f) => f.patch).join(''))).toBeLessThanOrEqual(100);
});

it('isolates scratch, expires it, and prevents stale saves after clearing', () => {
  let now = 0;
  const extras = new RunExtras(() => now);
  extras.open('r', 'a', 'warm').save({ x: [1] });
  expect(extras.open('other', 'b', 'warm').values).toEqual({});
  const active = extras.open('r2', 'a', 'warm');
  expect(active.values).toEqual({ x: [1] });
  extras.clear('a');
  expect(() => active.save({ x: 2 })).toThrow();
  expect(extras.open('r3', 'a', 'warm').notice).toContain('cleared');
  extras.open('r4', 'a', 'warm').save({ x: 3 });
  now = 1_800_001;
  expect(extras.open('r5', 'a', 'warm').notice).toContain('expired');
  expect(extras.view('r4')?.scratch?.state).toBe('expired');
});

it('reports namespace deltas without counts when unpinned tools change', () => {
  const extras = new RunExtras();
  extras.catalogue('a', 'thread', { namespaces: [{ path: 'tools.tasks', count: 3 }] });
  extras.catalogue('b', 'thread', { namespaces: [{ path: 'tools.tasks', count: 4 }] });
  expect(extras.view('a')?.delta ?? []).toEqual([]);
  expect(extras.view('b')?.delta ?? []).toEqual([]);
  extras.catalogue('c', 'thread', { namespaces: [] });
  expect(extras.view('c')?.delta).toEqual(['- tasks']);
});

it('lets only the current run clear retained scratch and invalidates the displayed snapshot', () => {
  const extra = new RunExtras();
  extra.open('one', 'demo', 'warm').save({ x: 1 });
  extra.open('two', 'demo', 'warm').save({ x: 2 });
  expect(extra.evict('one', 'demo')).toBe(false);
  expect(extra.evict('two', 'other')).toBe(false);
  expect(extra.evict('two', 'demo')).toBe(true);
  expect(extra.view('two')?.scratch?.state).toBe('cleared');
  expect(extra.open('three', 'demo', 'warm').values).toEqual({});
});

it('recognises quoted Executor namespaces and ignores account metadata', () => {
  const extras = new RunExtras();
  extras.catalogue('initial', 'thread', { namespaces: [] });
  extras.catalogue('a', 'thread', { namespaces: [{ path: 'tools["task-board"]', accounts: 'example' }] });
  expect(extras.view('a')?.delta).toEqual(['+ task-board (more: search)']);
});

it('matches a Git patch header with the tab separator after a path containing spaces', () => {
  const patch = 'diff --git a/a b b/a b\n--- a/a b\t\n+++ b/a b\t\n@@ -1 +1 @@\n-x\n+y\n';
  expect(patches('example', patch)[0]?.path).toBe('a b');
});

it('accepts valid structured values without applying tool aliases', () => {
  const schema = compileStructuredSchema({ type: 'object', properties: { workdir: { type: 'string' } } });
  expect(schema.validate({ cwd: 'src' })).toEqual({ ok: true, value: { cwd: 'src' } });
});

it('keeps active evidence across 64 newer runs and sends only metadata on refresh', () => {
  const extras = new RunExtras();
  extras.start('live');
  const patch = 'diff --git a/a b/a\n@@ -1 +1 @@\n-x\n+y\n';
  extras.diff('live', 'demo', patch);
  for (let i = 0; i < 70; i++) extras.capture(String(i), { apps: [] });
  const file = extras.view('live')?.files[0];
  expect(file).toMatchObject({ path: 'a', added: 1, removed: 1 });
  expect(file).not.toHaveProperty('patch');
  expect(extras.patch('live', 'demo', 'a')).toBe(patch);
  expect(extras.patch('live', 'other', 'a')).toBeNull();
  expect(extras.diff('live', 'demo', patch)).toBe(false);
  extras.diff('live', 'demo', patch + '+z\n');
  expect(extras.view('live')?.files[0]?.revision).not.toBe(file?.revision);
  extras.finish('live');
});

it('combines staged and unstaged hunks from an unborn branch under one file', () => {
  const part = 'diff --git a/a b/a\n@@ -1 +1 @@\n-x\n+y\n';
  expect(patches('demo', part + part)).toMatchObject([{ path: 'a', patch: part + part, added: 2, removed: 2 }]);
});

it('releases leases on cancellation and keeps active snapshots out of capacity eviction', () => {
  let now = 0;
  const extras = new RunExtras(() => now);
  extras.open('seed', 'thread', 'warm').save({ saved: true });
  extras.open('cancelled', 'thread', 'warm');
  for (let i = 0; i < 32; i++) extras.open('run' + i, 'other' + i, 'warm').save({});
  now = 1_800_001;
  expect(extras.view('seed')?.scratch?.state).toBe('warm');
  extras.finish('cancelled');
  expect(extras.view('seed')?.scratch?.state).toBe('expired');
});
