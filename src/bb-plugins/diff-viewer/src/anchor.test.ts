import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findFile, locate, rowOf, certain } from './anchor.ts';
import { layoutRows, parseHunks } from './hunks.ts';

const hunks = parseHunks(`@@ -1,3 +1,4 @@
 const a = 1;
-  return total;
+  return total + tax;
+  // checked
 }
@@ -40,2 +41,4 @@
 const b = 2;
+	return total + tax;
+done();
 end
`);

test('exact text wins over trimmed text, even far from the line the link names', () => {
  assert.deepEqual(locate(hunks, { line: 42, text: '  return total + tax;' }), { side: 'new', line: 2, match: 'exact' });
  assert.deepEqual(locate(hunks, { line: 42, text: '\treturn total + tax;' }), { side: 'new', line: 42, match: 'exact' });
});

test('with no exact match, trimmed text picks the match nearest the line', () => {
  assert.deepEqual(locate(hunks, { line: 50, text: 'return total + tax;' }), { side: 'new', line: 42, match: 'trimmed' });
  assert.deepEqual(locate(hunks, { line: 1, text: 'return total + tax;  ' }), { side: 'new', line: 2, match: 'trimmed' });
  assert.deepEqual(locate(hunks, { line: null, text: 'return total + tax;' }), { side: 'new', line: 2, match: 'trimmed' });
});

test('text on a removed or unchanged line is found after added lines', () => {
  assert.deepEqual(locate(hunks, { line: null, text: 'return total;' }), { side: 'old', line: 2, match: 'trimmed' });
  assert.deepEqual(locate(hunks, { line: null, text: 'end' }), { side: 'new', line: 44, match: 'exact' });
});

test('a line number alone, or text that is gone, finds the line or the nearest one shown', () => {
  assert.deepEqual(locate(hunks, { line: 43, text: null }), { side: 'new', line: 43, match: 'line' });
  assert.deepEqual(locate(hunks, { line: 43, text: 'removed since' }), { side: 'new', line: 43, match: 'line' });
  assert.deepEqual(locate(hunks, { line: 30, text: '   ' }), { side: 'new', line: 41, match: 'near' });
  assert.equal(locate(hunks, { line: null, text: 'removed since' }), null);
  assert.equal(locate([], { line: 3, text: null }), null);
});

test('part of a patch settles a link only at its own line, by its exact text when it has one', () => {
  const cases: [Parameters<typeof certain>[1], boolean][] = [
    [{ line: 42, text: '\treturn total + tax;' }, true], [{ line: 43, text: null }, true],
    [{ line: 42, text: 'return total + tax;' }, false], [{ line: 43, text: 'moved further down' }, false],
    [{ line: 50, text: 'done();' }, false], [{ line: null, text: 'done();' }, false], [{ line: 30, text: null }, false],
  ];
  for (const [link, expected] of cases) assert.equal(certain(locate(hunks, link)!, link), expected, JSON.stringify(link));
});

test('a deleted file has only old lines to find', () => {
  const gone = parseHunks('@@ -1,2 +0,0 @@\n-a\n-b\n');
  assert.deepEqual(locate(gone, { line: 2, text: null }), { side: 'old', line: 2, match: 'line' });
});

test('a located line maps to its row in either view', () => {
  const at = locate(hunks, { line: 42, text: null })!;
  assert.equal(rowOf(layoutRows(hunks, 'unified'), at), 8);
  assert.equal(rowOf(layoutRows(hunks, 'split'), at), 7);
  assert.equal(rowOf(layoutRows(hunks, 'unified'), { side: 'new', line: 999, match: 'line' }), null);
});

test('files match by path, then by the path before a rename, then by a unique ending', () => {
  const files = [{ path: 'src/a.ts', oldPath: null }, { path: 'web/b.ts', oldPath: 'src/b.ts' }, { path: 'x/index.ts', oldPath: null }, { path: 'y/index.ts', oldPath: null }];
  assert.equal(findFile(files, 'src/a.ts'), files[0]);
  assert.equal(findFile(files, './src/a.ts'), files[0]);
  assert.equal(findFile(files, 'src/b.ts'), files[1]);
  assert.equal(findFile(files, 'a.ts'), files[0]);
  assert.equal(findFile(files, 'index.ts'), null, 'two files end this way');
  assert.equal(findFile(files, 'ts'), null, 'only whole path segments count');
});
