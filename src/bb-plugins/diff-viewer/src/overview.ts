// Pure: the overview rail's bands, viewport lens and pointer targets. Positions are pixels in the
// scrolled content. A row's position is its share of its diff's height, because BB's diff component
// reports no row positions, unless wrapped lines were measured.
import type { ChangeRun, RowLayout } from './hunks.ts';

/** The rail's vertical resolution, so any diff draws at most this many bands. */
export const bucketCount = 128;
/** A band this thin is hard to hit, so pointing at it or right beside it means its change. */
const narrowBuckets = 4;
const contextRows = 3;
const minLensHeight = 16;

/** One file card as laid out. `bodyHeight` is zero while no diff shows. */
export interface FileBox {
  path: string; top: number; bodyTop: number; bodyHeight: number; rows: RowLayout;
  /** Each row's offset in the diff, where wrapped lines make rows differ in height. */
  tops?: readonly number[] | undefined;
}

export interface Band {
  /** Buckets, `end` exclusive. */
  start: number;
  end: number;
  kind: 'add' | 'del' | 'mixed';
  additions: number;
  deletions: number;
  /** The first change in the band. */
  box: FileBox;
  path: string;
  row: number;
  line: number;
  /** How many files changed inside the band. More than one only when a single bucket holds them all. */
  files: number;
}
export interface Overview { boxes: readonly FileBox[]; contentHeight: number; bands: readonly Band[] }

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));
/** The top of a row's drawn position. A fraction is that far down the row. */
export function rowTop({ bodyTop, bodyHeight, rows: { rows }, tops }: FileBox, row: number): number {
  if (!tops) return bodyTop + (rows.length ? row / rows.length * bodyHeight : 0);
  const whole = Math.floor(row), top = tops[whole] ?? bodyHeight;
  return bodyTop + top + (row - whole) * ((tops[whole + 1] ?? bodyHeight) - top);
}
/** The row drawn at an offset in the diff. */
function rowAt({ bodyHeight, rows: { rows }, tops }: FileBox, offset: number): number {
  const row = tops ? tops.findLastIndex(top => top <= offset) : Math.floor(offset / bodyHeight * rows.length);
  return clamp(row, 0, Math.max(rows.length - 1, 0));
}

export function projectOverview(boxes: readonly FileBox[], contentHeight: number): Overview {
  if (!(contentHeight > 0)) return { boxes, contentHeight: 0, bands: [] };
  // `lastBox` tells a bucket's next file from another run in the same one.
  const buckets: (Band & { lastBox: FileBox } | null)[] = Array.from({ length: bucketCount }, () => null);
  const bucketOf = (y: number) => clamp(Math.floor(y / contentHeight * bucketCount), 0, bucketCount - 1);
  for (const box of boxes) {
    if (box.bodyHeight <= 0) continue;
    for (const run of box.rows.runs) {
      const start = bucketOf(rowTop(box, run.first));
      // The middle of the last row: its bottom edge can belong to the next bucket.
      const end = bucketOf(rowTop(box, run.last + .5)) + 1;
      const kind = run.additions && run.deletions ? 'mixed' : run.additions ? 'add' : 'del';
      // Spread the counts so that the buckets always sum to the run.
      const share = (total: number, index: number) => Math.floor(total * (index + 1) / (end - start)) - Math.floor(total * index / (end - start));
      for (let bucket = start; bucket < end; bucket++) {
        const additions = share(run.additions, bucket - start), deletions = share(run.deletions, bucket - start);
        const held = buckets[bucket];
        buckets[bucket] = held
          ? { ...held, kind: held.kind === kind ? kind : 'mixed', additions: held.additions + additions, deletions: held.deletions + deletions,
            files: held.files + (held.lastBox === box ? 0 : 1), lastBox: box }
          : { start: bucket, end: bucket + 1, kind, additions, deletions, box, path: box.path, row: run.first, line: run.line, files: 1, lastBox: box };
      }
    }
  }
  const bands: Band[] = [];
  for (const band of buckets) {
    if (!band) continue;
    const last = bands.at(-1);
    if (last && last.end === band.start && last.kind === band.kind && last.box === band.box && last.files === 1 && band.files === 1) {
      bands[bands.length - 1] = { ...last, end: band.end, additions: last.additions + band.additions, deletions: last.deletions + band.deletions };
    } else bands.push(band);
  }
  return { boxes, contentHeight, bands };
}

/** The band in `bucket`, or the one directly beside it. */
function nearestBand(bands: readonly Band[], bucket: number): Band | null {
  return bands.find(band => bucket >= band.start && bucket < band.end)
    ?? bands.find(band => bucket === band.start - 1 || bucket === band.end) ?? null;
}

/** What a position on the rail refers to. */
export interface RailPoint {
  /** Position in the content, in pixels. */
  y: number;
  box: FileBox;
  path: string;
  row: number;
  /** Null where no line shows, such as a collapsed file. */
  line: number | null;
  additions: number;
  deletions: number;
  files: number;
  /** A narrow band took the pointer, so a click goes to its change and not to the exact position. */
  snapped: boolean;
}

export function pointAt(overview: Overview, fraction: number): RailPoint | null {
  const { bands, boxes, contentHeight } = overview;
  if (!(contentHeight > 0)) return null;
  const at = clamp(fraction, 0, 1);
  const y = at * contentHeight;
  const bucket = Math.min(Math.floor(at * bucketCount), bucketCount - 1);
  const band = nearestBand(bands, bucket);
  if (band && band.end - band.start <= narrowBuckets) {
    const { box, path, row, line, additions, deletions, files } = band;
    return { y, box, path, row, line, additions, deletions, files, snapped: true };
  }
  const box = boxes.findLast(candidate => candidate.top <= y);
  if (!box) return null;
  const rows = box.rows.rows;
  const row = box.bodyHeight > 0 ? rowAt(box, y - box.bodyTop) : 0;
  // A separator has no number, so it takes the line below it.
  const shown = box.bodyHeight > 0 ? rows[row]?.newLine ?? rows[row]?.oldLine ?? rows[row + 1]?.newLine ?? rows[row + 1]?.oldLine ?? null : null;
  const inside = band && bucket >= band.start && bucket < band.end ? band : null;
  return { y, box, path: box.path, row, line: shown, additions: inside?.additions ?? 0, deletions: inside?.deletions ?? 0, files: 1, snapped: false };
}

/** The scroll position that shows `row` under the file's sticky header, with up to three rows of its hunk above. */
export function rowScrollTop(box: FileBox, row: number): number {
  const rows = box.rows.rows;
  if (box.bodyHeight <= 0 || rows.length === 0) return box.top;
  let first = row;
  while (first > 0 && row - first < contextRows && rows[first - 1]?.hunk === rows[row]?.hunk) first--;
  return rowTop(box, first) - (box.bodyTop - box.top);
}

export function scrollFor(overview: Overview, point: RailPoint, viewHeight: number): number {
  return Math.max(0, point.snapped ? rowScrollTop(point.box, point.row) : point.y - viewHeight / 2);
}

export interface Viewport { scrollTop: number; viewHeight: number; contentHeight: number; railHeight: number }

/** Where the lens sits on the rail, or null when everything shows at once. Its travel covers the whole scroll range, whatever its height. */
export function lensAt({ scrollTop, viewHeight, contentHeight, railHeight }: Viewport): { top: number; height: number } | null {
  if (!(railHeight > 0) || contentHeight <= viewHeight) return null;
  const height = clamp(viewHeight / contentHeight * railHeight, Math.min(minLensHeight, railHeight), railHeight);
  return { top: clamp(scrollTop / (contentHeight - viewHeight), 0, 1) * (railHeight - height), height };
}

/** The scroll position that puts the lens at `top`: the inverse of `lensAt`. */
export function dragScroll(top: number, view: Omit<Viewport, 'scrollTop'>): number {
  const lens = lensAt({ ...view, scrollTop: 0 });
  const travel = lens ? view.railHeight - lens.height : 0;
  return travel > 0 ? clamp(top / travel, 0, 1) * (view.contentHeight - view.viewHeight) : 0;
}

export interface Change extends Pick<ChangeRun, 'line' | 'additions' | 'deletions'> { path: string; /** The scroll position that shows it. */ top: number }

/** The next or previous change, or null at either end. */
export function nextChange(overview: Overview, scrollTop: number, direction: 1 | -1, slack = 4): Change | null {
  const changes = overview.boxes.flatMap(box => box.bodyHeight > 0
    ? box.rows.runs.map(({ first, line, additions, deletions }) => ({ path: box.path, top: rowScrollTop(box, first), line, additions, deletions })) : []);
  return (direction === 1 ? changes.find(change => change.top > scrollTop + slack) : changes.findLast(change => change.top < scrollTop - slack)) ?? null;
}

export interface TopLine { path: string; side: 'old' | 'new'; line: number }

/** The line directly under the sticky header, to keep in place while the view changes. */
export function lineAtTop(overview: Overview, scrollTop: number): TopLine | null {
  const box = overview.boxes.findLast(candidate => candidate.bodyHeight > 0 && candidate.top <= scrollTop);
  if (!box) return null;
  const rows = box.rows.rows;
  const at = box.bodyTop + scrollTop - box.top;
  const row = rowAt(box, scrollTop - box.top);
  // A row more than half hidden gives way to the next one.
  const first = at >= rowTop(box, row + .5) ? row + 1 : row;
  for (const { newLine, oldLine } of rows.slice(first)) {
    if (newLine !== null) return { path: box.path, side: 'new', line: newLine };
    if (oldLine !== null) return { path: box.path, side: 'old', line: oldLine };
  }
  return null;
}

/** The scroll position that puts a line directly under its file's sticky header. */
export function scrollToLine(overview: Overview, { path, side, line }: TopLine): number | null {
  const box = overview.boxes.find(candidate => candidate.path === path && candidate.bodyHeight > 0);
  const row = box ? box.rows.rows.findIndex(candidate => (side === 'new' ? candidate.newLine : candidate.oldLine) === line) : -1;
  return box && row >= 0 ? rowTop(box, row) - (box.bodyTop - box.top) : null;
}
