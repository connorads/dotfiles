import type { RawIndexPart, RawPart } from '../native-contract';
import { wireSlots, type WireSlot } from './codex-wire';

export type SlotFilter = 'all' | WireSlot;
export type RailRow = { top: number; height: number } & ({ kind: 'header'; slot: WireSlot; count: number; tokens: number } | { kind: 'part'; part: RawIndexPart });
const headerHeight = 28;
const partHeight = { pointer: 32, touch: 44 };

export function railRows(parts: readonly RawIndexPart[], filter: SlotFilter, touch = false): { rows: RailRow[]; height: number } {
  const rows: RailRow[] = [];
  const height = touch ? partHeight.touch : partHeight.pointer;
  let top = 0;
  for (const slot of wireSlots) {
    if (filter !== 'all' && filter !== slot) continue;
    const own = parts.filter(part => part.slot === slot);
    if (!own.length) continue;
    rows.push({ kind: 'header', slot, count: own.length, tokens: own.reduce((sum, part) => sum + (part.tokens ?? 0), 0), top, height: headerHeight });
    top += headerHeight;
    for (const part of own) { rows.push({ kind: 'part', part, top, height }); top += height; }
  }
  return { rows, height: top };
}
const overscan = 6;
export function visibleRows(rows: readonly RailRow[], scrollTop: number, height: number): RailRow[] {
  let low = 0;
  let high = rows.length;
  while (low < high) { const middle = (low + high) >> 1; if (rows[middle].top + rows[middle].height <= scrollTop) low = middle + 1; else high = middle; }
  let end = Math.min(low, rows.length - 1);
  while (end < rows.length && rows[end].top < scrollTop + height) end++;
  return rows.slice(Math.max(0, Math.min(low, rows.length - 1) - overscan), end + overscan);
}

export interface TapeSegment { slot: WireSlot; bucket: RawIndexPart['bucket']; first: number; last: number; tokens: number }
/** The narrowest segment with its gap, and the space before each new slot and the unattributed rest. As in the stylesheet. */
const tape = { segment: 3, separator: 5 };
/** How many segments fit in `width` pixels when every one of them is as narrow as it gets. */
export function tapeLimit(width: number): number {
  // One segment more for the unattributed rest, and one pixel for the selected segment, which is wider.
  return Math.max(2 * wireSlots.length, Math.floor((width - 1 - tape.separator * wireSlots.length) / tape.segment) - 1);
}
/** Neighbouring slivers of one slot share a segment, so a long request keeps its proportions and still fits. */
export function tapeSegments(parts: readonly RawIndexPart[], limit: number): TapeSegment[] {
  const total = parts.reduce((sum, part) => sum + (part.tokens ?? 0), 0);
  // Two slivers that did not merge together exceed the floor, so there are at most `limit` segments.
  const floor = parts.length > limit ? total * 2 / (limit - wireSlots.length) : 0;
  const segments: TapeSegment[] = [];
  let largest = 0;
  for (const { slot, bucket, index, tokens } of parts) {
    if (!tokens) continue;
    const previous = segments[segments.length - 1];
    if (previous?.slot === slot && previous.tokens + tokens <= floor) {
      if (tokens > largest) { previous.bucket = bucket; largest = tokens; }
      previous.last = index;
      previous.tokens += tokens;
    } else { segments.push({ slot, bucket, first: index, last: index, tokens }); largest = tokens; }
  }
  return segments;
}

export type RawSection = RawPart['sections'][number];
export interface SectionTab { id: 'all' | 'input' | 'output' | 'error'; label: string; sections: RawSection[] }
const tabKinds = [['input', 'Input'], ['output', 'Output'], ['error', 'Error']] as const;
/** Tabs for a tool call. A section shows under Whole call and under exactly one other tab. */
export function sectionTabs(sections: readonly RawSection[]): SectionTab[] {
  const tabs = tabKinds.map(([id, label]) => ({ id, label, sections: sections.filter(section => section.kind === id) })).filter(tab => tab.sections.length);
  return tabs.length ? [{ id: 'all', label: 'Whole call', sections: [...sections] }, ...tabs] : [];
}

export interface Lru<Key, Value> { get(key: Key): Value | undefined; set(key: Key, value: Value): void }
export function createLru<Key, Value>(limit: number): Lru<Key, Value> {
  const entries = new Map<Key, Value>();
  return {
    get(key) {
      const value = entries.get(key);
      if (value !== undefined) { entries.delete(key); entries.set(key, value); }
      return value;
    },
    set(key, value) {
      entries.delete(key);
      entries.set(key, value);
      if (entries.size > limit) for (const oldest of entries.keys()) { entries.delete(oldest); break; }
    },
  };
}
