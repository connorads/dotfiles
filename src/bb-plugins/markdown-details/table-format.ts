/** Reading rules for Markdown tables: which cells are figures, and where a line must not break. */

export type CellClass = 'numeric' | 'text' | 'empty';

const NUMERIC_SHARE = 0.65;
const SHORT_HEADER_CHARS = 16;
const MAX_METRIC_CHARS = 64;
const MAX_COMPOUND_CHARS = 42;
const MAX_COMPOUND_WORDS = 7;

/** Units bound to the figure before them. */
const BOUND_UNITS = [
  'KiB', 'MiB', 'GiB', 'TiB', 'kB', 'KB', 'MB', 'GB', 'TB', 'ms', 'µs', 'μs', 'us', 'ns', 's', 'sec', 'min', 'hr',
  'px', 'pt', 'fps', 'Hz', 'kHz', 'MHz', 'GHz', 'tok/s', 'req/s', 'ops/s', '%',
];

/** Suffixes that also mark a cell as a figure but are too short or informal to bind. */
const LOOSE_UNITS = ['x', '×', 'k', 'm', 'g', 't', 'b', 'h', 'd', 'kb/s', 'mb/s', 'gb/s'];

const METRIC_UNITS = new Set([...BOUND_UNITS, ...LOOSE_UNITS].map(unit => unit.toLowerCase()));

const UNIT_GAP = new RegExp(`(?<=\\d) (?=(?:${BOUND_UNITS.join('|')})(?![\\p{L}\\p{N}_]))`, 'gu');

const PLACEHOLDER = /^(?:[-\u2013\u2014]|\.\.\.|…|n\/a|na|never|none|not run|skipped|tbd)$/i;
const MONTH =
  '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
/** Text that starts with figures but names something. More may follow it, such as a time or the end of a range. */
const IDENTIFIERS = [
  /^(?:19|20)\d\d([-/.])\d\d\1\d\d(?=$|[T ,])/,
  /^(?:19|20)\d\d-(?:0[1-9]|1[0-2])(?=$| )/,
  /^\d{1,2}([-/.])\d{1,2}\1(?:19|20)\d\d(?=$|[ ,])/,
  new RegExp(`^\\d{1,2}(?:st|nd|rd|th)? ${MONTH}(?=$|[ ,.])`, 'i'),
  // A version, with any pre-release and build metadata.
  /^\d+(?:\.\d+){2,}(?:[-+]\S*)?(?=$| )/,
  // A commit ID, short or in full.
  /^(?=\d*[a-f])[\da-f]{7,64}$/i,
];
const SIMPLE_METRIC = /^(?:(?:over|under|about|up to) )?(?:[-+−±~≈<>≤≥$€£¥] ?){0,2}(\d[\d,_]*(?:\.\d[\d,_]*)?)\+? ?(\D*)$/i;
const TRAILING_METRIC = /^(.*?) ?\(([^()]+)\)$/;
const DASH_RANGE = /^(.*?[^/~<>+\-\s]) ?- ?(.+)$/;
const COMPOUND_START = /^[~≈<>≤≥±+\-−]?[$€£¥]?\d/;

function isSimpleMetric(text: string): boolean {
  const match = SIMPLE_METRIC.exec(text.trim());
  if (!match) return false;
  const unit = (match[2] ?? '').trim().toLowerCase();
  return unit === '' || METRIC_UNITS.has(unit);
}

/** One figure, a range, a change or up to three figures split by slashes, with an optional figure in brackets. */
function isMetric(text: string): boolean {
  const bracketed = TRAILING_METRIC.exec(text);
  if (bracketed && !isSimpleMetric(bracketed[2] ?? '')) return false;
  const main = bracketed?.[1] ?? text;

  const range = main.split(/\u2013|\u2014|→|->/);
  if (range.length > 1) return range.length === 2 && range.every(isSimpleMetric);

  const dashed = DASH_RANGE.exec(main);
  if (dashed && isSimpleMetric(dashed[1] ?? '') && isSimpleMetric(dashed[2] ?? '')) return true;

  const parts = main.split('/');
  if (parts.length > 1 && parts.length <= 3 && parts.every(isSimpleMetric)) return true;
  return isSimpleMetric(main);
}

/** Figures joined in ways `isMetric` does not list, such as `8:27` or `12:05 pm → 3:30 pm`. */
function isCompoundFigure(text: string): boolean {
  if (text.length > MAX_COMPOUND_CHARS || !COMPOUND_START.test(text)) return false;
  if (text.split(' ').length > MAX_COMPOUND_WORDS) return false;
  const digits = text.match(/\d/g)?.length ?? 0;
  const letters = text.match(/\p{L}/gu)?.length ?? 0;
  return digits >= 2 && digits >= letters * NUMERIC_SHARE;
}

function visibleText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function classifyCell(cell: string): CellClass {
  const text = visibleText(cell);
  if (text === '' || PLACEHOLDER.test(text)) return 'empty';
  if (text.length > MAX_METRIC_CHARS || IDENTIFIERS.some(pattern => pattern.test(text))) return 'text';
  return isMetric(text) || isCompoundFigure(text) ? 'numeric' : 'text';
}

/** Placeholders do not count for or against the column. */
export function isNumericColumn(cells: readonly string[]): boolean {
  const classes = cells.map(classifyCell).filter(cell => cell !== 'empty');
  const numeric = classes.filter(cell => cell === 'numeric').length;
  return numeric > 0 && numeric >= classes.length * NUMERIC_SHARE;
}

/** The offsets of the spaces between a figure and its unit, where a line must not break. */
export function unitGaps(text: string): number[] {
  return Array.from(text.matchAll(UNIT_GAP), match => match.index);
}

export function isShortHeader(header: string): boolean {
  const { length } = visibleText(header);
  return length > 0 && length <= SHORT_HEADER_CHARS;
}
