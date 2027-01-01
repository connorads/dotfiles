import { describe, expect, it } from 'vitest';
import { formatShare, formatTokens } from './format';
import { fitTreemap, layoutTreemap, tileName, tileText, type MapNode, type MapTile } from './treemap';

const tile = (id: MapTile['id'], tokens: number): MapTile => ({ id, tokens });
const leaves = (node: MapNode | null): Extract<MapNode, { kind: 'leaf' }>[] => !node ? [] : node.kind === 'leaf' ? [node] : node.children.flatMap(leaves);
const weightsSum = (node: MapNode): boolean => node.kind === 'leaf'
  || (Math.abs(node.children.reduce((sum, child) => sum + child.weight, 0) - 1) < 1e-9 && node.children.every(weightsSum));

describe('layoutTreemap', () => {
  const tiles = [tile('shell', 48), tile('files', 26), tile('chat', 19), tile('mcp', 14), tile('skills', 11), tile('unattributed', 12)];
  const root = layoutTreemap(tiles);
  it('gives every tile an area in proportion to its tokens', () => {
    const total = 130;
    expect(leaves(root)).toHaveLength(tiles.length);
    for (const leaf of leaves(root)) expect(leaf.rect.width * leaf.rect.height).toBeCloseTo(leaf.tile.tokens / total, 6);
  });
  it('nests flex weights that sum to one at every split', () => {
    if (!root) throw new Error('Expected a layout');
    expect(weightsSum(root)).toBe(true);
  });
  it('keeps the tiles inside the frame without overlaps', () => {
    const rects = leaves(root).map(leaf => leaf.rect);
    for (const [index, a] of rects.entries()) {
      expect(a.x + a.width).toBeLessThanOrEqual(1 + 1e-9);
      expect(a.y + a.height).toBeLessThanOrEqual(1 + 1e-9);
      for (const b of rects.slice(index + 1)) {
        const wide = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
        const high = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
        expect(wide > 1e-9 && high > 1e-9).toBe(false);
      }
    }
  });
  it('puts the residual last, at full height', () => {
    expect(leaves(root).at(-1)).toMatchObject({ tile: { id: 'unattributed' }, rect: { y: 0, height: 1 } });
  });
  it('squarifies: no large tile is a sliver', () => {
    for (const { rect } of leaves(layoutTreemap([tile('shell', 30), tile('files', 25), tile('chat', 25), tile('mcp', 20)]))) {
      const aspect = (rect.width * 480) / (rect.height * 96);
      expect(Math.max(aspect, 1 / aspect)).toBeLessThan(3);
    }
  });
  it('lays out one tile, and nothing for no tokens', () => {
    expect(layoutTreemap([tile('chat', 5)])).toMatchObject({ kind: 'leaf', weight: 1 });
    expect(layoutTreemap([])).toBeNull();
    expect(layoutTreemap([tile('chat', 0)])).toBeNull();
  });
});

describe('fitTreemap', () => {
  const format = { share: formatShare, tokens: formatTokens };
  const fit = (parts: Parameters<typeof fitTreemap>[0], width = 480) => fitTreemap(parts, parts.reduce((sum, part) => sum + part.tokens, 0), { width, height: 96 }, format);
  const ids = (map: ReturnType<typeof fit>) => leaves(map?.root ?? null).map(leaf => leaf.tile.id);
  const long = [{ id: 'shell', tokens: 350 }, { id: 'codemode', tokens: 340 }, { id: 'files', tokens: 140 }, { id: 'baseline', tokens: 40 }, { id: 'skills', tokens: 30 }, { id: 'mcp', tokens: 30 }, { id: 'unattributed', tokens: 70 }] as const;
  it('gives every tile a name and a share at any width', () => {
    for (let width = 220; width <= 900; width += 20) {
      const map = fit(long, width);
      if (!map) throw new Error(`No map at ${width}`);
      for (const { tile: { id, tokens }, rect } of leaves(map.root)) expect(tileText(tileName(id), formatShare(tokens / 1000), formatTokens(tokens), { width: rect.width * width - 2, height: rect.height * 96 - 2 }), `${id} at ${width}`).not.toBeNull();
      expect(leaves(map.root).reduce((sum, leaf) => sum + leaf.tile.tokens, 0)).toBe(1000);
    }
  });
  it('folds what cannot be read into one Other tile, a narrow remainder included', () => {
    const map = fit(long);
    expect(ids(map)).toEqual(['shell', 'codemode', 'files', 'small']);
    expect(map?.folded).toEqual(['baseline', 'skills', 'mcp', 'unattributed']);
  });
  it('keeps a remainder that has room for its name as its own column', () => {
    expect(ids(fit([{ id: 'shell', tokens: 600 }, { id: 'unattributed', tokens: 400 }]))).toEqual(['shell', 'unattributed']);
  });
  it('never folds a single part, which would only hide its name', () => {
    for (let width = 220; width <= 900; width += 20) expect(fit(long, width)?.folded.length).not.toBe(1);
  });
  it('draws nothing when one kind leaves no readable room for the rest', () => {
    expect(fit([{ id: 'shell', tokens: 970 }, { id: 'skills', tokens: 15 }, { id: 'baseline', tokens: 15 }])).toBeNull();
  });
});
