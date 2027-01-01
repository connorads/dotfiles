// Made-up changes for the preview. Every name, path and commit here is synthetic.
import type { Commit, FileDiff, LoadResult, ScopeKind } from '../contracts.ts';
import { parsePatch } from './patch.ts';

const sha = (digit: string) => digit.repeat(40);

/** A hunk from its body lines; the header's counts come from them. */
function hunk(oldStart: number, newStart: number, section: string, body: readonly string[]): string {
  const count = (sides: string) => body.filter(line => sides.includes(line[0] ?? ' ')).length;
  return [`@@ -${oldStart},${count(' -')} +${newStart},${count(' +')} @@ ${section}`, ...body].join('\n');
}
function patch(path: string, hunks: readonly string[], change: 'modified' | 'added' | 'deleted' = 'modified'): string {
  const mode = change === 'added' ? 'new file mode 100644\n' : change === 'deleted' ? 'deleted file mode 100644\n' : '';
  return `diff --git a/${path} b/${path}\n${mode}--- ${change === 'added' ? '/dev/null' : `a/${path}`}\n+++ ${change === 'deleted' ? '/dev/null' : `b/${path}`}\n${hunks.join('\n')}\n`;
}
/** Unchanged lines that read like code. */
const steps = ['open', 'read', 'check', 'merge', 'write', 'close'];
const context = (from: number, count: number) => Array.from({ length: count }, (_, i) =>
  (from + i) % 5 === 4 ? ' ' : ` ${'  '.repeat((from + i) % 3)}const step${from + i} = ${steps[(from + i) % steps.length]}(entry, ${from + i});`);

const cache = patch('src/session/cache.ts', [
  hunk(1, 1, '', [
    " import { readFile } from 'node:fs/promises';", "-import { parse } from './parse';", "+import { parse, type Entry } from './parse';",
    "+import { withRetry } from './retry';", ' ', ' const limit = 200;',
  ]),
  hunk(18, 19, 'export async function load(path: string)', [
    ...context(18, 8), '-  const text = await readFile(path);', '-  return parse(text);', "+  const text = await withRetry(() => readFile(path, 'utf8'));",
    '+  const entries: Entry[] = parse(text);', '+  return entries.slice(-limit);', ' }', ...context(28, 34),
  ]),
  hunk(96, 98, 'export function evict(entries: Map<string, Entry>)', [
    ...context(96, 12), '-  for (const key of entries.keys()) entries.delete(key);', ...context(109, 26), '+  metrics.count(\'cache.evicted\', removed);', ...context(135, 18),
  ]),
]);
const retry = patch('src/session/retry.ts', [hunk(0, 1, '', [
  '+/** Runs a task again after a short wait, up to a limit. */', '+export async function withRetry<T>(task: () => Promise<T>, attempts = 3): Promise<T> {',
  ...Array.from({ length: 46 }, (_, i) => i % 6 === 5 ? '+' : `+  ${'  '.repeat(i % 3)}const wait${i} = backoff(${i}, attempts);`), '+}',
])], 'added');
const panel = patch('src/ui/session-panel.tsx', [
  hunk(40, 40, 'export function SessionPanel({ entries }: Props)', [
    ...context(40, 22), '-  return <ul>{entries.map(entry => <li>{entry.title}</li>)}</ul>;', '+  if (entries.length === 0) return <EmptyState title="No sessions yet" />;',
    '+  return <ul>{entries.map(entry => <SessionRow key={entry.id} entry={entry} />)}</ul>;', ...context(63, 40),
  ]),
  hunk(150, 151, 'function SessionRow({ entry }: { entry: Entry })', [
    ...context(150, 16), ...Array.from({ length: 14 }, (_, i) => `-    <span className="legacy-${i}">{entry.field${i}}</span>`),
    ...Array.from({ length: 9 }, (_, i) => `+    <Cell name="field${i}" value={entry.field${i}} />`), ...context(180, 30),
  ]),
]);
const legacy = patch('src/ui/legacy-list.tsx', [hunk(1, 0, '', Array.from({ length: 38 }, (_, i) => `-  legacyRow(${i});`))], 'deleted');
const tests = patch('test/cache.test.ts', [hunk(30, 30, "describe('cache')", [
  ...context(30, 30), "+  it('keeps the newest entries', async () => {", '+    const entries = await load(fixture);', '+    expect(entries).toHaveLength(200);', '+  });', ...context(60, 46),
])]);
const guide = patch('docs/sessions.md', [hunk(8, 8, '## Limits', [
  ' The cache keeps recent sessions.', '-It has no limit.', '+It keeps the newest 200 and drops the rest.', ' ', ...Array.from({ length: 20 }, (_, i) => ` - Step ${i + 1} of the example.`),
])]);

function files(patches: readonly string[]): FileDiff[] {
  return patches.flatMap(parsePatch).map((file): FileDiff => {
    const lines = file.additions + file.deletions;
    return { path: file.path, oldPath: file.oldPath, status: file.status, additions: file.additions, deletions: file.deletions, untracked: false, lockfile: false,
      modeChange: null, body: { kind: 'patch', patch: file.patch, shownLines: lines, totalLines: lines } };
  });
}
const lockfile: FileDiff = { path: 'pnpm-lock.yaml', oldPath: null, status: 'modified', additions: 12, deletions: 4, untracked: false, lockfile: true, modeChange: null,
  body: { kind: 'deferred', reason: 'lockfile' } };
const commits: Commit[] = [
  { sha: sha('b'), shortSha: 'bbbbbbb', subject: 'Retry session reads', time: 1_800_000_000 },
  { sha: sha('a'), shortSha: 'aaaaaaa', subject: 'Limit the session cache', time: 1_799_990_000 },
];
const everything = [...files([guide, cache, retry, legacy, panel, tests]), lockfile];

const shown: Record<ScopeKind, { label: string; files: FileDiff[]; commits: Commit[] | null }> = {
  uncommitted: { label: 'HEAD', files: everything, commits: null },
  unpushed: { label: 'origin/main..HEAD', files: files([cache, retry, tests]), commits },
  branch: { label: 'origin/main...HEAD + uncommitted', files: everything, commits: null },
  turn: { label: 'start of the last turn', files: files([retry, panel]), commits: null },
};

export function previewLoad(kind: ScopeKind): LoadResult {
  const { label, files, commits } = shown[kind];
  return { kind: 'repo', name: 'example-app', branch: 'session-cache',
    view: { ok: true, spec: { from: sha('0'), to: null, untracked: true }, label, commits, note: null, files, hidden: 0 } };
}
