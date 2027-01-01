import { describe, expect, test } from 'vitest';
import { cropShare, layoutBento, type BentoLayout } from './bento.ts';

const landscape = 1440 / 900;
const portrait = 390 / 844;

function overlaps(layout: BentoLayout): boolean {
  return layout.tiles.some((a, i) => layout.tiles.slice(i + 1).some(b =>
    a.x < b.x + b.width - 0.01 && b.x < a.x + a.width - 0.01 && a.y < b.y + b.height - 0.01 && b.y < a.y + a.height - 0.01));
}

describe('layoutBento', () => {
  test('has no tiles without media or width', () => {
    expect(layoutBento([], 700)).toEqual({ arrangement: 'single', tiles: [], height: 0 });
    expect(layoutBento([landscape], 0).tiles).toEqual([]);
  });

  test('gives one landscape image the full width and caps a tall one', () => {
    expect(layoutBento([2], 700).tiles).toEqual([{ x: 0, y: 0, width: 700, height: 350, fit: 'cover' }]);
    const [tall] = layoutBento([portrait], 700).tiles;
    expect(tall?.height).toBe(360);
    expect(tall?.width).toBeCloseTo(360 * portrait, 5);
    expect(tall?.fit).toBe('cover');
  });

  test('puts two landscape images side by side at one height', () => {
    const { arrangement, tiles } = layoutBento([landscape, landscape], 700);
    expect(arrangement).toBe('pair');
    expect(tiles[0]?.height).toBe(tiles[1]?.height);
    expect(tiles[1]?.x).toBeCloseTo((tiles[0]?.width ?? 0) + 6, 5);
  });

  test('packs the mixed turn of the visual reference without cropping its phone capture hard', () => {
    const { arrangement, tiles } = layoutBento([landscape, landscape, portrait, 1280 / 720], 734);
    expect(arrangement).toBe('rows');
    expect(tiles.map(tile => tile.y === 0)).toEqual([true, true, false, false]);
    expect(tiles.map(tile => tile.fit)).toEqual(['cover', 'cover', 'cover', 'cover']);
  });

  test('letterboxes only media that would lose more than 30%', () => {
    for (const aspects of [[8, portrait, 1], [0.25, 6, 1.6, 1.6], [portrait, portrait, 5, 1, 1.6, 2, 0.3]]) {
      const { tiles } = layoutBento(aspects, 640);
      tiles.forEach((tile, index) => {
        const crop = cropShare(tile.width / tile.height, aspects[index] ?? 1);
        expect(tile.fit).toBe(crop > 0.3 ? 'contain' : 'cover');
      });
    }
    expect(layoutBento([0.3, 5], 734).tiles.map(tile => tile.fit)).toEqual(['contain', 'contain']);
  });

  test('letterboxes extreme shapes, which are laid out at a clamped ratio', () => {
    expect(layoutBento([0.05], 600).tiles[0]?.fit).toBe('contain');
    expect(layoutBento([20], 600).tiles[0]?.fit).toBe('contain');
  });

  test('treats an unusable ratio as square', () => {
    expect(layoutBento([Number.NaN, 0], 600)).toEqual(layoutBento([1, 1], 600));
  });

  test('keeps every tile inside the width, in order and apart, for any count and width', () => {
    const shapes = [landscape, portrait, 1, 2.4, 0.7, 5, 0.3];
    for (let count = 1; count <= 14; count++) {
      for (const width of [260, 390, 734, 1100]) {
        const aspects = Array.from({ length: count }, (_, i) => shapes[(i * 3 + count) % shapes.length] ?? 1);
        const layout = layoutBento(aspects, width);
        expect(layout.tiles).toHaveLength(count);
        expect(overlaps(layout)).toBe(false);
        for (const tile of layout.tiles) {
          expect(tile.x).toBeGreaterThanOrEqual(0);
          expect(tile.x + tile.width).toBeLessThanOrEqual(width + 0.01);
          expect(tile.width).toBeGreaterThan(0);
          expect(tile.height).toBeGreaterThan(0);
          expect(tile.y + tile.height).toBeLessThanOrEqual(layout.height + 0.01);
        }
      }
    }
  });
});
