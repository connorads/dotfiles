import { test } from 'node:test';
import assert from 'node:assert/strict';
import { actionText, gapPhrase, gaugeLabel, hibernateOffer, humanMb, rankThreads, safeTicks, type ThreadRow } from './format.ts';
import { readGauge } from './gauge.ts';

test('sizes read as whole MB below a gigabyte', () => {
  assert.equal(humanMb(512), '512M');
  assert.equal(humanMb(2662), '2.6G');
});

test('the chip label says the state, each fill and its distance to the next line', () => {
  const gauge = readGauge({ pressure: 2, pages: 620, pagesLimit: 1000, segments: 270, segmentsLimit: 1000,
    pageSize: 16384, segmentSize: 65536, swapUsedMb: 0, swapTotalMb: 0, wiredMb: 0 });
  assert.equal(gaugeLabel(gauge), 'Memory BUSY, pressure warn: slots 62% (18 to red), segments 27% (43 to amber)');
});

test('the distance to the next line reads as a phrase', () => {
  assert.equal(gapPhrase({ points: 8, to: 'to red' }), '8 points to red');
  assert.equal(gapPhrase({ points: 1, to: 'to amber' }), '1 point to amber');
  assert.equal(gapPhrase({ points: 3, to: 'over red' }), '3 points over red');
  assert.equal(gapPhrase({ points: 0, to: 'over red' }), 'at the red line');
});

const rows: ThreadRow[] = [
  { threadId: 'a', title: 'Busy one', mb: 3000, refusal: 'active' },
  { threadId: 'b', title: 'Small idle', mb: 200, refusal: null },
  { threadId: 'c', title: 'Big idle', mb: 1500, refusal: null },
];

test('safe threads rank first, heaviest first', () => {
  assert.deepEqual(rankThreads(rows).map(row => row.threadId), ['c', 'b', 'a']);
});

test('the action names the heaviest idle thread, else the app fallback', () => {
  assert.equal(actionText(rows), 'Hibernate “Big idle” (1.5G) to free its pages from both arms.');
  assert.equal(actionText(rows, false), 'Hibernate “Big idle” (1.5G) to free memory.');
  assert.match(actionText([rows[0]!]), /No idle agent runtime.*both arms/);
  assert.equal(actionText([rows[0]!], false), 'No idle agent runtime here. Ending an app frees memory.');
  assert.match(actionText([]), /No idle agent runtime/);
});

test('the one-click offer is the first thread that may stop, never a refused one', () => {
  const ranked = rankThreads(rows);
  assert.equal(hibernateOffer(ranked)?.threadId, 'c');
  assert.equal(hibernateOffer(rows)?.threadId, 'b');
  assert.equal(hibernateOffer([rows[0]!]), null);
  assert.equal(hibernateOffer([]), null);
});

test('a tick survives only while its thread stays safe to hibernate', () => {
  const row = (threadId: string, refusal: string | null = null): ThreadRow => ({ threadId, title: threadId, mb: 900, refusal });
  const ticked = new Set(['thr_tide', 'thr_reef', 'thr_gone']);
  assert.deepEqual([...safeTicks(ticked, [row('thr_tide'), row('thr_reef', 'running'), row('thr_kelp')])], ['thr_tide']);
});

test('ticks that all stay safe keep their identity, so a refresh renders nothing new', () => {
  const ticked = new Set(['thr_tide']);
  assert.equal(safeTicks(ticked, [{ threadId: 'thr_tide', title: 'Tide', mb: 900, refusal: null }]), ticked);
});
