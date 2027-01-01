import { bucketInfo, type SegmentId } from './taxonomy';

/** `small` stands for everything folded into the map's Other tile. */
export type FocusId = SegmentId | 'small';
export const tileName = (id: FocusId) => id === 'small' ? 'Other' : bucketInfo[id].label;
export interface MapTile { id: FocusId; tokens: number }
interface Rect { x: number; y: number; width: number; height: number }
/** A split's children fill it along `direction` by weight. Rects are fractions of the whole map. */
export type MapNode =
  | { kind: 'leaf'; weight: number; tile: MapTile; rect: Rect }
  | { kind: 'split'; weight: number; direction: 'row' | 'column'; children: MapNode[] };

/** Laid out once at this size. Flex weights then stretch it to any panel width. */
const canonical = { width: 480, height: 96 };

/** The worst aspect ratio in a strip of `tokens` laid along `side`, where one token covers `scale` area. */
function worstAspect(tokens: readonly number[], side: number, scale: number): number {
  const thickness = tokens.reduce((sum, value) => sum + value, 0) * scale / side;
  return Math.max(...tokens.map(value => { const length = value * scale / thickness; return Math.max(length / thickness, thickness / length); }));
}

/** Bruls, Huizing and van Wijk's squarified treemap: fill the shorter side while the strip's worst aspect improves. */
function squarify(tiles: readonly MapTile[], frame: Rect, weight: number): MapNode {
  const total = tiles.reduce((sum, tile) => sum + tile.tokens, 0);
  // A wide frame takes a column of tiles off its left; a tall one takes a row off its top.
  const wide = frame.width * canonical.width >= frame.height * canonical.height;
  const side = wide ? frame.height * canonical.height : frame.width * canonical.width;
  const scale = frame.width * canonical.width * frame.height * canonical.height / total;
  let count = 1;
  const tokens = tiles.map(tile => tile.tokens);
  while (count < tiles.length && worstAspect(tokens.slice(0, count + 1), side, scale) <= worstAspect(tokens.slice(0, count), side, scale)) count++;
  const strip = tiles.slice(0, count);
  const stripTokens = strip.reduce((sum, tile) => sum + tile.tokens, 0);
  const share = stripTokens / total;
  let offset = 0;
  const children = strip.map((tile): MapNode => {
    const part = tile.tokens / stripTokens;
    const rect = wide ? { x: frame.x, y: frame.y + offset * frame.height, width: frame.width * share, height: frame.height * part }
      : { x: frame.x + offset * frame.width, y: frame.y, width: frame.width * part, height: frame.height * share };
    offset += part;
    return { kind: 'leaf', weight: part, tile, rect };
  });
  const rest = tiles.slice(count);
  const only = children.length === 1 ? children[0] : null;
  const node: MapNode = only ? { ...only, weight: share } : { kind: 'split', weight: share, direction: wide ? 'column' : 'row', children };
  if (!rest.length) return { ...node, weight };
  const remaining = wide ? { ...frame, x: frame.x + frame.width * share, width: frame.width * (1 - share) }
    : { ...frame, y: frame.y + frame.height * share, height: frame.height * (1 - share) };
  return { kind: 'split', weight, direction: wide ? 'row' : 'column', children: [node, squarify(rest, remaining, 1 - share)] };
}

/** The Other tile comes after the named ones, and the residual takes a full-height column on the right. */
export function layoutTreemap(tiles: readonly MapTile[]): MapNode | null {
  const shown = tiles.filter(tile => tile.tokens > 0);
  const residual = shown.find(tile => tile.id === 'unattributed');
  const known = shown.filter(tile => tile !== residual).sort((a, b) => Number(a.id === 'small') - Number(b.id === 'small') || b.tokens - a.tokens);
  const total = shown.reduce((sum, tile) => sum + tile.tokens, 0);
  if (!residual) return known.length ? squarify(known, { x: 0, y: 0, width: 1, height: 1 }, 1) : null;
  const share = residual.tokens / total;
  const leaf: MapNode = { kind: 'leaf', weight: share, tile: residual, rect: { x: 1 - share, y: 0, width: share, height: 1 } };
  if (!known.length) return leaf;
  return { kind: 'split', weight: 1, direction: 'row', children: [squarify(known, { x: 0, y: 0, width: 1 - share, height: 1 }, 1 - share), leaf] };
}

/** What a tile shows. Every tile in a fitted map shows at least its name and share. */
export interface TileText { icon: boolean; wrap: boolean; tokens: boolean; large: boolean }
/** Widths at the tile's 11px type, on the generous side so that no name is cut off. */
const text = { character: 6.2, icon: 17, padding: 14 };
/** Null when the name and share do not fit in a tile of this size in pixels. */
export function tileText(name: string, share: string, tokens: string, box: { width: number; height: number }): TileText | null {
  const { width, height } = box;
  const room = width - text.padding;
  const wide = name.length * text.character;
  const wrap = wide > room && height >= 58;
  const needed = wrap ? Math.max(...name.split(' ').map(word => word.length)) * text.character : wide;
  if (needed > room || height < 40) return null;
  const large = height >= 56;
  return { icon: needed + text.icon <= room, wrap, large, tokens: (share.length + tokens.length) * (large ? 7.4 : text.character) + 6 <= room };
}

export interface FittedMap { root: MapNode; folded: SegmentId[] }
/**
 * The map with as many tiles as can carry a name and a share at this size. The rest share one Other tile, which the
 * unattributed remainder joins when its own column is too narrow. Null when even two tiles cannot both be read.
 */
export function fitTreemap(parts: readonly { id: SegmentId; tokens: number }[], total: number, box: { width: number; height: number }, format: { share: (share: number) => string; tokens: (tokens: number) => string }): FittedMap | null {
  const { width, height } = box;
  const shown = parts.filter(part => part.tokens > 0);
  const known = shown.filter(part => part.id !== 'unattributed').sort((a, b) => b.tokens - a.tokens);
  const residual = shown.filter(part => part.id === 'unattributed');
  const fits = (node: MapNode): boolean => node.kind === 'split' ? node.children.every(fits)
    : tileText(tileName(node.tile.id), format.share(node.tile.tokens / total), format.tokens(node.tile.tokens), { width: node.rect.width * width - 2, height: node.rect.height * height - 2 }) !== null;
  for (let kept = known.length; kept > 0; kept--) for (const apart of residual.length ? [true, false] : [true]) {
    const folded = [...known.slice(kept), ...apart ? [] : residual];
    // Folding one part saves no tile and hides its name.
    if (folded.length === 1) continue;
    const tiles: MapTile[] = [...known.slice(0, kept), ...folded.length ? [{ id: 'small' as const, tokens: folded.reduce((sum, part) => sum + part.tokens, 0) }] : [], ...apart ? residual : []];
    const root = layoutTreemap(tiles.map(({ id, tokens }) => ({ id, tokens })));
    if (root && fits(root)) return { root, folded: folded.map(part => part.id) };
  }
  return null;
}
