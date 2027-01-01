import assert from 'node:assert/strict';
import { test } from 'node:test';
import { layoutRows, parseHunks } from './hunks.ts';
import { bucketCount, dragScroll, lensAt, nextChange, pointAt, lineAtTop, projectOverview, rowScrollTop, scrollFor, scrollToLine, type FileBox } from './overview.ts';

const context = (count: number) => ' same\n'.repeat(count);
const layout = (body: string) => layoutRows(parseHunks(`@@ -1,1 +1,1 @@\n${body}`), 'unified');
/** A card with a 40px header and 10px rows. */
const box = (path: string, top: number, body: string): FileBox => {
  const rows = layout(body);
  return { path, top, bodyTop: top + 40, bodyHeight: rows.rows.length * 10, rows };
};
const collapsed = (path: string, top: number): FileBox => ({ path, top, bodyTop: top + 40, bodyHeight: 0, rows: { rows: [], runs: [] } });

test('each change run becomes a band at its share of the scroll, coloured by what it changed', () => {
  // 1280px of content, so one bucket covers 10px and one row.
  const file = box('src/a.ts', 0, `${context(5)}+one\n+two\n${context(10)}-gone\n${context(20)}-old\n+new\n${context(70)}`);
  const { bands } = projectOverview([file], 1280);
  assert.deepEqual(bands.map(band => [band.start, band.end, band.kind, band.additions, band.deletions, band.line]), [
    [10, 12, 'add', 2, 0, 6],
    [22, 23, 'del', 0, 1, 16],
    [43, 45, 'mixed', 1, 1, 38],
  ]);
});

test('a run over many buckets keeps its exact counts, and one inside a bucket still shows', () => {
  const long = projectOverview([box('new.ts', 0, '+x\n'.repeat(300))], 3050);
  assert.equal(long.bands.length, 1);
  assert.equal(long.bands[0]!.additions, 300);
  assert.equal(long.bands[0]!.end, bucketCount);
  const speck = projectOverview([box('a.ts', 0, `${context(500)}+x\n${context(4000)}`)], 100_000);
  assert.equal(speck.bands.length, 1);
  assert.equal(speck.bands[0]!.end - speck.bands[0]!.start, 1);
});

test('bands never join two files, and a bucket that holds several files counts them', () => {
  const next = projectOverview([box('a.ts', 0, '+x\n'.repeat(60)), box('b.ts', 650, '+x\n'.repeat(60))], 1300);
  assert.deepEqual(next.bands.map(band => [band.path, band.additions, band.files]), [['a.ts', 60, 1], ['b.ts', 60, 1]]);
  const crowd = projectOverview(Array.from({ length: 512 }, (_, i) => box(`f${i}.ts`, i * 60, '+x\n')), 512 * 60);
  assert.ok(crowd.bands.length <= bucketCount);
  assert.deepEqual([crowd.bands[0]!.path, crowd.bands[0]!.files, crowd.bands[0]!.additions], ['f0.ts', 4, 4]);
  assert.equal(crowd.bands.reduce((sum, band) => sum + band.additions, 0), 512);
});

test('collapsed files and empty content draw nothing', () => {
  assert.deepEqual(projectOverview([collapsed('a.ts', 0)], 100).bands, []);
  assert.deepEqual(projectOverview([], 0).bands, []);
  assert.equal(pointAt(projectOverview([], 0), .5), null);
});

const long = `${context(50)}+needle\n${context(200)}${'+x\n'.repeat(100)}${context(100)}`;

test('pointing at or beside a narrow band means its change; three rows of context stay above it', () => {
  const file = box('src/needle.ts', 100, long);
  const overview = projectOverview([file], 5000);
  const band = overview.bands[0]!;
  for (const bucket of [band.start - 1, band.start, band.end]) {
    const point = pointAt(overview, (bucket + .5) / bucketCount);
    assert.deepEqual(point && [point.path, point.line, point.additions, point.snapped], ['src/needle.ts', 51, 1, true], String(bucket - band.start));
  }
  const point = pointAt(overview, (band.start + .5) / bucketCount)!;
  // Row 51 is at 100 + 40 + 510; three rows above it sit just below the 40px sticky header.
  assert.equal(scrollFor(overview, point, 400), 650 - 30 - 40);
});

test('a wide band or a blank stretch follows the pointer and centres on it', () => {
  const overview = projectOverview([box('a.ts', 0, long)], 5000);
  const wide = overview.bands[1]!;
  assert.ok(wide.end - wide.start > 4);
  const inside = pointAt(overview, 3000 / 5000)!;
  assert.deepEqual([inside.snapped, inside.line, inside.additions], [false, 296, 100]);
  assert.equal(scrollFor(overview, inside, 400), 2800);
  const blank = pointAt(overview, 1500 / 5000)!;
  assert.deepEqual([blank.path, blank.line, blank.additions, blank.snapped], ['a.ts', 146, 0, false]);
  assert.equal(scrollFor(overview, pointAt(overview, 0)!, 400), 0, 'never above the top');
});

test('above the first file there is nothing to name; a collapsed file has a name and no line', () => {
  const overview = projectOverview([collapsed('a.ts', 300), box('b.ts', 400, '+x\n')], 1000);
  assert.equal(pointAt(overview, .1), null);
  const point = pointAt(overview, .32)!;
  assert.deepEqual([point.path, point.line], ['a.ts', null]);
});

test('the context above a row stops at its hunk', () => {
  const rows = layoutRows(parseHunks(`@@ -1,2 +1,2 @@\n${context(2)}@@ -50 +50,2 @@\n one\n+two\n`), 'unified');
  const file: FileBox = { path: 'a.ts', top: 0, bodyTop: 40, bodyHeight: rows.rows.length * 10, rows };
  assert.equal(rowScrollTop(file, 5), 30, 'the second hunk starts at its separator, row 3');
  assert.equal(rowScrollTop(collapsed('b.ts', 70), 0), 70);
});

test('the lens covers what shows, keeps a grabbable size and stays inside the rail', () => {
  assert.deepEqual(lensAt({ scrollTop: 500, viewHeight: 400, contentHeight: 2000, railHeight: 400 }), { top: 100, height: 80 });
  assert.deepEqual(lensAt({ scrollTop: 0, viewHeight: 400, contentHeight: 400_000, railHeight: 400 }), { top: 0, height: 16 });
  assert.deepEqual(lensAt({ scrollTop: 2000, viewHeight: 400, contentHeight: 2000, railHeight: 400 }), { top: 320, height: 80 }, 'past the last file');
  assert.equal(lensAt({ scrollTop: 0, viewHeight: 400, contentHeight: 300, railHeight: 400 }), null, 'everything shows');
  assert.equal(lensAt({ scrollTop: 0, viewHeight: 0, contentHeight: 300, railHeight: 0 }), null);
});

test('dragging the lens scrolls in proportion, over exactly the range the scroll has', () => {
  const view = { viewHeight: 400, contentHeight: 2000, railHeight: 400 };
  assert.equal(dragScroll(100, view), 500);
  assert.equal(dragScroll(-20, view), 0);
  assert.equal(dragScroll(999, view), 1600);
  assert.equal(dragScroll(10, { ...view, contentHeight: 300 }), 0, 'nothing to scroll');
});

test('lens and drag are inverses at both ends, also when the lens has its smallest height', () => {
  for (const contentHeight of [2000, 400_000]) {
    const view = { viewHeight: 400, contentHeight, railHeight: 400 };
    const range = contentHeight - 400;
    for (const scrollTop of [0, 3, range / 2, range - 3, range]) {
      assert.ok(Math.abs(dragScroll(lensAt({ ...view, scrollTop })!.top, view) - scrollTop) < .01, `${contentHeight} ${scrollTop}`);
    }
    const bottom = lensAt({ ...view, scrollTop: range })!;
    assert.equal(bottom.top + bottom.height, 400);
    // Each pixel of a drag moves the same share of the range.
    assert.ok(Math.abs(range - dragScroll(bottom.top - 3, view) - 3 / (400 - bottom.height) * range) < .01);
  }
});

test('next and previous change step through every run across files, and say what they are', () => {
  const overview = projectOverview([box('a.ts', 0, `${context(20)}+x\n`), box('b.ts', 300, `${context(20)}-y\n-z\n`)], 600);
  const first = nextChange(overview, 0, 1)!;
  const second = nextChange(overview, first.top, 1)!;
  assert.ok(second.top > 300 && first.top < 300);
  assert.deepEqual([first, second].map(({ path, line, additions, deletions }) => [path, line, additions, deletions]), [['a.ts', 21, 1, 0], ['b.ts', 21, 0, 2]]);
  assert.equal(nextChange(overview, second.top, 1), null);
  assert.deepEqual(nextChange(overview, second.top, -1), first);
  assert.equal(nextChange(overview, first.top, -1), null);
});

test('the row under the header survives a switch of view, as a line and not as a position', () => {
  const body = `${context(5)}-a\n-b\n-c\n+d\n+e\n+f\n${context(30)}`;
  const unified = projectOverview([box('a.ts', 100, body)], 1000);
  // Unified: separator, 5 context, 3 removed, 3 added, then line 9 at row 12.
  const top = lineAtTop(unified, 100 + 120);
  assert.deepEqual(top, { path: 'a.ts', side: 'new', line: 9 });
  const rows = layoutRows(parseHunks(`@@ -1,1 +1,1 @@\n${body}`), 'split');
  const split = projectOverview([{ path: 'a.ts', top: 100, bodyTop: 140, bodyHeight: rows.rows.length * 10, rows }], 1000);
  assert.equal(scrollToLine(split, top!), 100 + 90);
  assert.equal(lineAtTop(unified, 20), null, 'above the first diff');
  assert.equal(scrollToLine(split, { path: 'gone.ts', side: 'new', line: 1 }), null);
});

test('wrapped lines of different heights keep marks, jumps and the line being read on their rows', () => {
  const rows = layout(' one\n two, wrapped over three rows\n+three\n four\n');
  // Separator 10, one 10, two 30, three 10, four 10.
  const file: FileBox = { path: 'a.md', top: 100, bodyTop: 140, bodyHeight: 70, rows, tops: [0, 10, 20, 50, 60] };
  const overview = projectOverview([file], 1280);
  assert.deepEqual(overview.bands.map(band => [band.start, band.end, band.line]), [[19, 20, 3]]);
  assert.equal(rowScrollTop(file, 3), 100, 'three rows above are the whole hunk');
  assert.equal(pointAt(overview, 165 / 1280)!.line, 2);
  assert.equal(lineAtTop(overview, 100 + 34)!.line, 2, 'less than half of the wrapped line is hidden');
  assert.equal(lineAtTop(overview, 100 + 36)!.line, 3);
  assert.equal(scrollToLine(overview, { path: 'a.md', side: 'new', line: 4 }), 160);
});
