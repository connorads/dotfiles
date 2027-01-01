import { expect, test } from 'vitest';
import { countKinds, filterTurns } from './media-filter.ts';
import type { MediaTurn } from './media-index.ts';

const turn = (number: number, ...names: string[]): MediaTurn => ({
  key: `t${number}`, number, startedAt: 0, messageSeq: number, replyId: null,
  items: names.map((name, i) => {
    const base = { id: `${number}-${i}`, rowId: 'r', name, origin: 'viewed' } as const;
    if (name.endsWith('.mp4')) return { ...base, kind: 'video', src: `/${name}` };
    if (name.endsWith('.mmd')) return { ...base, kind: 'diagram', source: name, ordinal: 0, total: 1 };
    return { ...base, kind: 'image', src: `/${name}` };
  }),
});
const turns = [turn(1, 'dark.png', 'dark.png', 'light.png'), turn(2, 'walk.mp4', 'flow.mmd'), turn(12, 'late.png')];

test('counts each asset of a turn once', () => {
  expect(countKinds(turns)).toEqual({ all: 5, image: 3, video: 1, diagram: 1, html: 0 });
});
test('filters by kind and drops turns left empty', () => {
  expect(filterTurns(turns, 'video', '').map(({ turn: { number }, items }) => [number, items.length])).toEqual([[2, 1]]);
});
test('finds by file name or by turn', () => {
  expect(filterTurns(turns, 'all', ' LIGHT ')[0]?.items.map(i => i.name)).toEqual(['light.png']);
  expect(filterTurns(turns, 'all', 'turn 2').map(t => t.turn.number)).toEqual([2]);
  expect(filterTurns(turns, 'all', 'turn 1').map(t => t.turn.number)).toEqual([1]);
  expect(filterTurns(turns, 'all', 'nothing')).toEqual([]);
});
