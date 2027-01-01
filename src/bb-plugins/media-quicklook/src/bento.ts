/**
 * Packs one turn's media into a grid without cropping any of it hard. Pure: aspect ratios and a width in,
 * tile boxes out. Each arrangement is priced by what it crops and how far its height is from a comfortable
 * one, and the cheapest wins. Rows are split by dynamic programming over the media in reading order.
 */

export type BentoArrangement = 'single' | 'pair' | 'stack' | 'heroLeading' | 'heroTop' | 'rows';
/** `contain` letterboxes media that `cover` would crop by more than `maxCrop`. */
export type TileFit = 'cover' | 'contain';
export interface BentoTile { readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly fit: TileFit }
export interface BentoLayout { readonly arrangement: BentoArrangement; readonly tiles: readonly BentoTile[]; readonly height: number }
type Box = Omit<BentoTile, 'fit'>;
type Shape = { readonly aspect: number; readonly index: number };

export const maxCrop = 0.3;
const minAspect = 0.2;
const maxAspect = 8;
const gap = 6;
const loneMaxHeight = 360;

/** The share of a picture that `cover` cuts off when its box has another shape. */
export function cropShare(boxAspect: number, aspect: number): number {
  if (!(boxAspect > 0 && aspect > 0)) return 0;
  const ratio = boxAspect / aspect;
  return 1 - Math.min(ratio, 1 / ratio);
}

export function layoutBento(aspects: readonly number[], width: number): BentoLayout {
  if (aspects.length === 0 || !(width > 0)) return { arrangement: 'single', tiles: [], height: 0 };
  const usable = aspects.map(aspect => (Number.isFinite(aspect) && aspect > 0 ? aspect : 1));
  const shapes = usable.map((aspect, index): Shape => ({ index, aspect: Math.min(maxAspect, Math.max(minAspect, aspect)) }));
  const { arrangement, boxes } = arrange(shapes, width);
  const tiles = boxes.map((box, index): BentoTile => ({
    ...box, fit: cropShare(box.width / box.height, usable[index] ?? 1) > maxCrop ? 'contain' : 'cover',
  }));
  return { arrangement, tiles, height: bottomOf(boxes) };
}

const bottomOf = (boxes: readonly Box[]) => boxes.reduce((bottom, box) => Math.max(bottom, box.y + box.height), 0);
const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

function arrange(shapes: readonly Shape[], width: number): { arrangement: BentoArrangement; boxes: readonly Box[] } {
  const count = shapes.length;
  const maxHeight = Math.min(width * 1.2, 540);
  const minTile = Math.max(width * 0.2, 56);

  /** Shares a row by aspect ratio, and holds every tile at `floor` or wider. */
  const shareRow = (row: readonly Shape[], room: number, floor: number): number[] => {
    const narrow = new Set<Shape>();
    for (;;) {
      const open = sum(row.filter(shape => !narrow.has(shape)).map(shape => shape.aspect));
      const left = Math.max(0, room - floor * narrow.size);
      const widths = row.map(shape => (narrow.has(shape) ? floor : (left * shape.aspect) / open));
      const next = row.filter((shape, i) => !narrow.has(shape) && (widths[i] ?? floor) < floor - 1e-6);
      if (next.length === 0) return widths;
      next.forEach(shape => narrow.add(shape));
    }
  };

  const placeRow = (row: readonly Shape[], y: number): Box[] => {
    const room = width - gap * (row.length - 1);
    const widths = shareRow(row, room, Math.min(minTile, room / row.length));
    const natural = row.map((shape, i) => (widths[i] ?? 0) / shape.aspect);
    const floor = count >= 5 && row.length === 3 ? minTile : Math.max(width * 0.28, minTile);
    const height = Math.min(maxHeight, Math.max(floor, Math.sqrt(Math.min(...natural) * Math.max(...natural))));
    let x = 0;
    return widths.map((tile, i) => {
      const box = { x, y, width: i === widths.length - 1 ? width - x : tile, height };
      x += tile + gap;
      return box;
    });
  };

  const placeRows = (rows: readonly (readonly Shape[])[]): Box[] => {
    const boxes: Box[] = [];
    for (const row of rows) boxes.push(...placeRow(row, boxes.length > 0 ? bottomOf(boxes) + gap : 0));
    return boxes;
  };

  const rowCost = (row: readonly Shape[]): number => {
    const boxes = placeRow(row, 0);
    const target = (width / row.length) * (row.length === 1 ? 0.5 : 0.95);
    return (((boxes[0]?.height ?? 0) - target) / width) ** 2
      + 4 * sum(boxes.map((box, i) => cropShare(box.width / box.height, row[i]?.aspect ?? 1) ** 2));
  };

  /** The cheapest split into rows of one to three. Only a wide picture may have a row to itself. */
  const splitRows = (): (readonly Shape[])[] => {
    type Split = { cost: number; rows: (readonly Shape[])[] };
    const best: (Split | null)[] = [{ cost: 0, rows: [] }];
    for (let end = 1; end <= count; end++) {
      let pick: Split | null = null;
      for (const size of [1, 2, 3]) {
        const before = best[end - size];
        const row = shapes.slice(Math.max(0, end - size), end);
        if (!before || (size === 1 && (row[0]?.aspect ?? 0) < 1.7)) continue;
        const cost = before.cost + rowCost(row);
        if (!pick || cost < pick.cost) pick = { cost, rows: [...before.rows, row] };
      }
      best.push(pick);
    }
    return best[count]?.rows ?? [shapes];
  };

  const heroLeading = ([hero, ...rest]: readonly [Shape, ...Shape[]]): Box[] => {
    const gaps = gap * (rest.length - 1);
    const inverse = sum(rest.map(shape => 1 / shape.aspect));
    const solved = (width - gap - hero.aspect * gaps) / (1 + hero.aspect * inverse);
    const lead = width * Math.min(0.72, Math.max(0.45, (width - gap - solved) / width));
    const height = lead / hero.aspect;
    const boxes: Box[] = [{ x: 0, y: 0, width: lead, height }];
    let y = 0;
    rest.forEach((shape, i) => {
      const tall = i === rest.length - 1 ? height - y : (height - gaps) / shape.aspect / inverse;
      boxes.push({ x: lead + gap, y, width: width - gap - lead, height: tall });
      y += tall + gap;
    });
    return boxes;
  };

  const heroTop = ([hero, ...rest]: readonly [Shape, ...Shape[]]): Box[] => {
    const height = Math.min(width / hero.aspect, width * 0.68);
    return [{ x: 0, y: 0, width, height }, ...placeRow(rest, height + gap)];
  };

  const stack = (): Box[] => {
    let y = 0;
    return shapes.map(({ aspect }) => {
      const box = { x: 0, y, width, height: width / aspect };
      y += box.height + gap;
      return box;
    });
  };

  const single = (aspect: number): Box => {
    if (width / aspect <= loneMaxHeight) return { x: 0, y: 0, width, height: width / aspect };
    const narrow = loneMaxHeight * aspect;
    return { x: 0, y: 0, width: narrow >= width * 0.8 ? width : narrow, height: loneMaxHeight };
  };

  /** Squeezes a tall arrangement to the height limit and keeps the gaps whole. */
  const cap = (boxes: readonly Box[]): Box[] => {
    const scale = Math.min(1, maxHeight / bottomOf(boxes));
    return boxes.map(box => {
      const keep = box.y > 0.5 ? gap * (1 - scale) : 0;
      return { ...box, y: box.y * scale + keep, height: Math.max(1, box.height * scale - keep) };
    });
  };

  const price = (arrangement: BentoArrangement, boxes: readonly Box[]): number => {
    const crops = boxes.map((box, i) => cropShare(box.width / box.height, shapes[i]?.aspect ?? 1));
    const comfortable = count === 2 ? 0.7 : count === 3 ? 0.85 : 0.95;
    const small = sum(boxes.map(box => {
      const short = minTile - Math.min(box.width, box.height);
      return short > 1e-6 ? 40 * (short / width) ** 2 + 1 : 0;
    }));
    const tallStack = arrangement === 'stack' && shapes.some(shape => shape.aspect < 1.6) ? 0.25 : 0;
    return 4 * Math.max(...crops) ** 2 + (2 * sum(crops)) / count + (bottomOf(boxes) / width - comfortable) ** 2 + small + tallStack;
  };

  const [first, second, third] = shapes;
  if (!first || !second) return { arrangement: 'single', boxes: [single(first?.aspect ?? 1)] };
  if (count > 6) return { arrangement: 'rows', boxes: placeRows(splitRows()) };
  if (count > 4) return { arrangement: 'rows', boxes: cap(placeRows([shapes.slice(0, 3), shapes.slice(3)])) };

  const all: readonly [Shape, ...Shape[]] = [first, ...shapes.slice(1)];
  const candidates: [BentoArrangement, Box[]][] = !third
    ? [['pair', cap(placeRow(shapes, 0))], ['stack', cap(stack())]]
    : [['heroLeading', cap(heroLeading(all))], ['heroTop', cap(heroTop(all))]];
  if (count === 4) candidates.push(['rows', cap(placeRows(splitRows()))]);
  const [cheapest] = candidates
    .map(([arrangement, boxes]) => ({ arrangement, boxes, cost: price(arrangement, boxes) }))
    .sort((a, b) => a.cost - b.cost);
  return cheapest ?? { arrangement: 'rows', boxes: placeRow(shapes, 0) };
}
