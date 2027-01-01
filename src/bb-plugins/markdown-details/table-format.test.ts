import { describe, expect, it } from 'vitest';
import { classifyCell, isNumericColumn, isShortHeader, unitGaps } from './table-format.ts';

describe('classifyCell', () => {
  it.each([
    '4,221', '-5', '−12.5', '±17 ms', '~2,074 (2.0k)', '255 (35%)', '98.5 %', '224 MB', '1.21 s',
    '$1,200', '+$40', '2.06×', '3x', '9.0 / 10', '162/187', '-455 KiB / -148 KiB', '10-20 ms',
    '1,807–1,853 px', '12 → 15', '150–400+ MB', 'under 10 ms', '42 tok/s', '8:27',
    '0.87 ms (0.62 ms GPU)', '224\u00A0MB',
  ])('reads %s as a number', text => {
    expect(classifyCell(text)).toBe('numeric');
  });

  it.each([
    'Ready', '1. Clone repo', '3 days ago', '2026-01-02', '2026/01/02', '1.2.3', '1.2.3-rc.1',
    '3dc2009', '--port 8080', '-O2', 'v2', 'Phase 2', '10 synthetic notes were indexed',
    `${'1'.repeat(65)}`, '31/12/2026', '12-31-2026', '31.12.2026', '2026.01.02', '2026-01', '2026-01-02 10:30',
    '2026-01-02T10:30:00Z', '2026-01-02 → 2026-01-05', '31 Dec 2026', '1st January 2026', '4 May',
    '1.2.3+build.5', '1.2.3-rc.1+build.5', '1.2.3 → 1.2.4', `3${'0a1'.repeat(13)}`, `3${'0a1'.repeat(21)}`,
  ])('reads %s as text', text => {
    expect(classifyCell(text)).toBe('text');
  });

  it.each(['', '  ', '-', '–', '—', '...', 'n/a', 'N/A', 'TBD', 'none', 'skipped'])('ignores the placeholder "%s"', text => {
    expect(classifyCell(text)).toBe('empty');
  });
});

describe('isNumericColumn', () => {
  it('needs at least 65% numeric cells', () => {
    const column = (numeric: number, text: number) => [
      ...Array.from({ length: numeric }, (_, i) => `${i + 1}`),
      ...Array.from({ length: text }, () => 'Alpha'),
    ];
    expect(isNumericColumn(column(13, 7))).toBe(true);
    expect(isNumericColumn(column(64, 36))).toBe(false);
  });

  it.each([
    ['dates', ['31/12/2026', '01/01/2027', '15/02/2027']],
    ['versions with build metadata', ['1.2.3+build.5', '1.2.4+build.6', '1.3.0+build.7']],
    ['full commit IDs', ['1', '2', '3'].map(digit => `${digit}0a1`.repeat(10))],
  ])('reads a column of %s as text', (_, cells) => {
    expect(isNumericColumn(cells)).toBe(false);
  });

  it('still reads slash-separated figures and year ranges as numbers', () => {
    expect(isNumericColumn(['12/31/40', '162/187', '2019-2026'])).toBe(true);
  });

  it('leaves placeholders out of the share and rejects a column of only placeholders', () => {
    expect(isNumericColumn(['12', 'n/a', '-', 'TBD'])).toBe(true);
    expect(isNumericColumn(['n/a', '', '-'])).toBe(false);
    expect(isNumericColumn([])).toBe(false);
  });
});

describe('unitGaps', () => {
  const bind = (text: string) =>
    unitGaps(text).reduce((bound, at) => `${bound.slice(0, at)}\u00A0${bound.slice(at + 1)}`, text);

  it.each([
    ['224 MB', '224\u00A0MB'],
    ['1.21 s', '1.21\u00A0s'],
    ['98.5 %', '98.5\u00A0%'],
    ['0.87 ms (0.62 ms GPU)', '0.87\u00A0ms (0.62\u00A0ms GPU)'],
    ['🚀 12 MB', '🚀 12\u00A0MB'],
    ['12 MB/s, 40 tok/s', '12\u00A0MB/s, 40\u00A0tok/s'],
  ])('binds %s', (input, expected) => {
    expect(bind(input)).toBe(expected);
  });

  it.each(['5 minutes', '3 seconds', '4 MBps', '2  MB', 'about MB', '7 pts', '224\u00A0MB'])('leaves %s alone', text => {
    expect(unitGaps(text)).toEqual([]);
  });
});

describe('isShortHeader', () => {
  it('counts visible characters up to 16', () => {
    expect(isShortHeader('Avg work')).toBe(true);
    expect(isShortHeader('1234567890123456')).toBe(true);
    expect(isShortHeader('  1234567890\n 12345 ')).toBe(true);
    expect(isShortHeader('12345678901234567')).toBe(false);
    expect(isShortHeader('   ')).toBe(false);
  });
});
