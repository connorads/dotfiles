import { describe, expect, it } from 'vitest';
import type { RawIndexPart } from '../native-contract';
import { createLru, railRows, sectionTabs, tapeLimit, tapeSegments, visibleRows } from './raw-layout';

const part = (index: number, slot: RawIndexPart['slot'], tokens: number | null, offset = 0): RawIndexPart => ({ index, slot, path: `p${index}`, bucket: 'chat', title: `Part ${index}`, excerpt: null, tokens, offset, chars: 0, side: null, failed: false });

describe('railRows', () => {
  const parts = [part(0, 'system', 10), part(1, 'tools', 5), part(2, 'tools', null), part(3, 'messages', 1)];
  it('heads each slot with its count and tokens and stacks rows without gaps', () => {
    const { rows, height } = railRows(parts, 'all');
    expect(rows.map(row => row.kind === 'header' ? `${row.slot} ${row.count} ${row.tokens}` : row.part.index)).toEqual(['system 1 10', 0, 'tools 2 5', 1, 2, 'messages 1 1', 3]);
    for (const [index, row] of rows.entries()) expect(row.top + row.height).toBe(rows[index + 1]?.top ?? height);
  });
  it('gives touch rows a finger-sized height without gaps', () => {
    const { rows, height } = railRows(parts, 'all', true);
    expect(rows.filter(row => row.kind === 'part').every(row => row.height === 44)).toBe(true);
    for (const [index, row] of rows.entries()) expect(row.top + row.height).toBe(rows[index + 1]?.top ?? height);
  });
  it('filters to one slot', () => { expect(railRows(parts, 'tools').rows).toHaveLength(3); });
});
describe('visibleRows', () => {
  const { rows } = railRows(Array.from({ length: 5000 }, (_, index) => part(index, 'messages', 1)), 'all');
  it('mounts only what shows, wherever the rail is scrolled', () => {
    for (const top of [0, 40_000, 1_000_000]) {
      const shown = visibleRows(rows, top, 500);
      expect(shown.length).toBeLessThan(40);
      expect(shown.length).toBeGreaterThan(0);
    }
    expect(visibleRows(rows, 40_000, 500).some(row => row.top <= 40_000 && row.top + row.height > 40_000)).toBe(true);
  });
});
describe('tapeSegments', () => {
  it('keeps every token and the slot order while merging slivers', () => {
    const parts = [...Array.from({ length: 400 }, (_, index) => part(index, 'tools', 1)), part(400, 'messages', 1000), part(401, 'messages', 1)];
    const segments = tapeSegments(parts, 100);
    expect(segments.length).toBeLessThanOrEqual(100);
    expect(segments.reduce((sum, segment) => sum + segment.tokens, 0)).toBe(1401);
    expect(segments.map(segment => segment.slot)).toEqual(segments.map(segment => segment.slot).sort((a, b) => (a === 'tools' ? 0 : 1) - (b === 'tools' ? 0 : 1)));
    expect(segments.flatMap(segment => [segment.first, segment.last]).every((value, index, all) => index === 0 || value >= all[index - 1])).toBe(true);
  });
  it('fits the narrowest panel with every segment at its least width', () => {
    const parts = Array.from({ length: 900 }, (_, index) => part(index, index < 100 ? 'system' : index < 300 ? 'tools' : 'messages', 1 + index % 7));
    for (const width of [240, 280, 480, 1036]) {
      const segments = tapeSegments(parts, tapeLimit(width));
      // 2px each, one of them 3px when selected, plus the unattributed rest, 1px gaps and three 5px slot margins.
      expect((segments.length + 1) * 2 + 1 + segments.length + 15).toBeLessThanOrEqual(width);
    }
    expect(tapeSegments(parts, tapeLimit(1036)).length).toBeGreaterThan(tapeSegments(parts, tapeLimit(280)).length);
  });
  it('leaves a short request alone and skips parts without a size', () => {
    expect(tapeSegments([part(0, 'system', 5), part(1, 'messages', null), part(2, 'messages', 5)], 100).map(segment => [segment.first, segment.last])).toEqual([[0, 0], [2, 2]]);
  });
});
describe('sectionTabs', () => {
  it('offers the whole call plus the sections a call has, each on its own tab', () => {
    const sections = [{ kind: 'input', text: 'in', chars: 2 }, { kind: 'error', text: 'bad', chars: 3 }] as const;
    const tabs = sectionTabs([...sections]);
    expect(tabs.map(tab => tab.id)).toEqual(['all', 'input', 'error']);
    expect(tabs.map(tab => tab.sections.length)).toEqual([2, 1, 1]);
  });
  it('has no tabs for plain text', () => { expect(sectionTabs([{ kind: 'text', text: 'a', chars: 1 }])).toEqual([]); });
});
describe('createLru', () => {
  it('drops the least recently used entry', () => {
    const cache = createLru<string, number>(2);
    cache.set('a', 1); cache.set('b', 2); cache.get('a'); cache.set('c', 3);
    expect([cache.get('a'), cache.get('b'), cache.get('c')]).toEqual([1, undefined, 3]);
  });
});
