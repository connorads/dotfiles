import assert from 'node:assert/strict';
import { test } from 'node:test';
import { layoutRows, parseHunks } from './hunks.ts';

const patch = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,4 +1,5 @@
 keep
-old one
-old two
+new one
+new two
+new three
 tail
@@ -20 +21,2 @@ function later() {
 context
+++ content that looks like a header
\\ No newline at end of file
`;

test('hunk lines carry their kind, text and number on each side', () => {
  const hunks = parseHunks(patch);
  assert.equal(hunks.length, 2);
  assert.deepEqual(hunks[0]!.map(line => [line.kind, line.oldLine, line.newLine, line.text]), [
    ['context', 1, 1, 'keep'], ['del', 2, null, 'old one'], ['del', 3, null, 'old two'],
    ['add', null, 2, 'new one'], ['add', null, 3, 'new two'], ['add', null, 4, 'new three'], ['context', 4, 5, 'tail'],
  ]);
  assert.deepEqual(hunks[1]!.map(line => [line.kind, line.oldLine, line.newLine, line.text]), [
    ['context', 20, 21, 'context'], ['add', null, 22, '++ content that looks like a header'],
  ]);
});

test('unified rows: one per line, plus one for each hunk separator', () => {
  const { rows, runs } = layoutRows(parseHunks(patch), 'unified');
  assert.equal(rows.length, 11);
  assert.deepEqual(rows[0], { hunk: 0, oldLine: null, newLine: null });
  assert.deepEqual(rows[4], { hunk: 0, oldLine: null, newLine: 2 });
  assert.deepEqual(runs, [
    { first: 2, last: 6, additions: 3, deletions: 2, line: 2 },
    { first: 10, last: 10, additions: 1, deletions: 0, line: 22 },
  ]);
});

test('split rows: a removal sits beside its addition, so a run is as tall as its longer side', () => {
  const { rows, runs } = layoutRows(parseHunks(patch), 'split');
  assert.equal(rows.length, 9);
  assert.deepEqual(rows[2], { hunk: 0, oldLine: 2, newLine: 2 });
  assert.deepEqual(rows[4], { hunk: 0, oldLine: null, newLine: 4 });
  assert.deepEqual(runs.map(run => [run.first, run.last]), [[2, 4], [8, 8]]);
});

test('a run of removals names the old line, and a patch with no hunks has no rows', () => {
  const gone = parseHunks('--- a/x\n+++ /dev/null\n@@ -7,2 +6,0 @@\n-a\n-b\n');
  assert.deepEqual(layoutRows(gone, 'unified').runs, [{ first: 1, last: 2, additions: 0, deletions: 2, line: 7 }]);
  assert.deepEqual(layoutRows(parseHunks('similarity index 100%\n'), 'split'), { rows: [], runs: [] });
});
