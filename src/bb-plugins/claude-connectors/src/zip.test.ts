import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildTestZip } from './test-zip.ts';
import { parseZip, ZipFormatError } from './zip.ts';

test('parseZip extracts both stored and deflated entries and skips directory markers', () => {
  const archive = buildTestZip([
    { name: 'skills/', data: '', method: 0 },
    { name: 'skills/review/SKILL.md', data: '# Review\nCheck types.', method: 8 },
    { name: 'skills/review/references/rules.md', data: 'Rule 1', method: 0 },
  ]);
  const files = parseZip(archive);
  assert.deepEqual([...files.keys()], ['skills/review/SKILL.md', 'skills/review/references/rules.md']);
  assert.equal(Buffer.from(files.get('skills/review/SKILL.md')!).toString('utf8'), '# Review\nCheck types.');
  assert.equal(Buffer.from(files.get('skills/review/references/rules.md')!).toString('utf8'), 'Rule 1');
});

test('parseZip rejects path traversal, absolute paths, and duplicate entries', () => {
  const traversal = buildTestZip([{ name: '../escape.txt', data: 'nope' }]);
  assert.throws(() => parseZip(traversal), ZipFormatError);

  const nestedTraversal = buildTestZip([{ name: 'skills/../../escape.txt', data: 'nope' }]);
  assert.throws(() => parseZip(nestedTraversal), ZipFormatError);

  const absolute = buildTestZip([{ name: '/etc/passwd', data: 'nope' }]);
  assert.throws(() => parseZip(absolute), ZipFormatError);

  const duplicate = buildTestZip([
    { name: 'a.txt', data: 'one' },
    { name: './a.txt', data: 'two' },
  ]);
  assert.throws(() => parseZip(duplicate), ZipFormatError);
});

test('parseZip enforces entry count, per-entry byte limit, and total byte limit', () => {
  const many = buildTestZip([
    { name: 'a.txt', data: '1' },
    { name: 'b.txt', data: '2' },
    { name: 'c.txt', data: '3' },
  ]);
  assert.throws(() => parseZip(many, { maxEntries: 2 }), ZipFormatError);

  const big = buildTestZip([
    { name: 'small.md', data: '# OK', method: 8 },
    { name: 'big.bin', data: 'x'.repeat(200), method: 8 },
  ]);
  assert.throws(() => parseZip(big, { maxEntryBytes: 100 }), ZipFormatError);
  const skipped = parseZip(big, { maxEntryBytes: 100, skipOversizeEntries: true });
  assert.deepEqual([...skipped.keys()], ['small.md']);

  const combined = buildTestZip([
    { name: 'one.txt', data: 'a'.repeat(60) },
    { name: 'two.txt', data: 'b'.repeat(60) },
  ]);
  assert.throws(() => parseZip(combined, { maxTotalBytes: 100 }), ZipFormatError);
});

test('parseZip rejects non-ZIP buffers cleanly', () => {
  assert.throws(() => parseZip(Buffer.from('not a zip file')), ZipFormatError);
});
