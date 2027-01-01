import { test } from 'node:test';
import assert from 'node:assert/strict';
import { trimContext } from './trim-context.ts';

const file = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n';
const same = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => ` line ${from + i}\n`).join('');

test('a preview opens three lines above the first change, and distant changes become separate hunks', () => {
  const patch = `${file}@@ -40,30 +40,31 @@ function list()\n${same(40, 61)}-old\n+new\n+more\n${same(63, 69)}`;
  assert.equal(trimContext(patch), `${file}@@ -59,7 +59,8 @@ function list()\n${same(59, 61)}-old\n+new\n+more\n${same(63, 65)}`);
  const two = `${file}@@ -1,20 +1,21 @@\n${same(1, 5)}+a\n${same(6, 15)}-b\n+c\n${same(17, 20)}`;
  assert.equal(trimContext(two), `${file}@@ -3,6 +3,7 @@\n${same(3, 5)}+a\n${same(6, 8)}@@ -13,7 +14,7 @@\n${same(13, 15)}-b\n+c\n${same(17, 19)}`);
});

test('patches with nothing to cut stay as they are', () => {
  const added = `${file}@@ -0,0 +1,2 @@\n+one\n+two\n\\ No newline at end of file\n`;
  const single = `${file}@@ -4 +4 @@ x\n-a\n\\ No newline at end of file\n+b\n\\ No newline at end of file\n`;
  const conflict = `${file}@@@ -1,2 -1,2 +1,6 @@@\n++<<<<<<< HEAD\n${same(1, 9)}`;
  for (const patch of [added, single, conflict, '']) assert.equal(trimContext(patch), patch);
});

test('a removed line that looks like a file header is still a change', () => {
  const patch = `${file}@@ -1,3 +1,2 @@\n same\n--- a/x\n same\n`;
  assert.equal(trimContext(patch), patch);
});

test('a patch cut short gets the counts of the lines it still has', () => {
  assert.equal(trimContext(`${file}@@ -1,50 +1,51 @@\n${same(1, 6)}+a\n${same(7, 8)}`), `${file}@@ -4,5 +4,6 @@\n${same(4, 6)}+a\n${same(7, 8)}`);
});
