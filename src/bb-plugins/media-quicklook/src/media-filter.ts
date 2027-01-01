import { collapseDuplicates, type MediaItem, type MediaKind, type MediaTurn } from './media-index.ts';

export type MediaFilter = 'all' | MediaKind;

export function countKinds(turns: readonly MediaTurn[]): Record<MediaFilter, number> {
  const counts = { all: 0, image: 0, video: 0, diagram: 0, html: 0 };
  for (const { kind } of turns.flatMap(turn => collapseDuplicates(turn.items).unique)) {
    counts.all++;
    counts[kind]++;
  }
  return counts;
}

export interface FilteredTurn { readonly turn: MediaTurn; readonly items: readonly MediaItem[] }

/** `turn 2` finds that turn. Any other text matches names. Each asset shows once per turn. */
export function filterTurns(turns: readonly MediaTurn[], filter: MediaFilter, search: string): FilteredTurn[] {
  const query = search.trim().toLowerCase();
  const number = /^turn\s+(\d+)$/.exec(query)?.[1];
  const matches = (turn: MediaTurn, item: MediaItem) => (filter === 'all' || item.kind === filter)
    && (number === undefined ? item.name.toLowerCase().includes(query) : turn.number === Number(number));
  return turns
    .map(turn => ({ turn, items: collapseDuplicates(turn.items).unique.filter(item => matches(turn, item)) }))
    .filter(({ items }) => items.length > 0);
}
