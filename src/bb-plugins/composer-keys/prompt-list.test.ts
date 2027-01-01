import { expect, test } from 'vitest';
import { activeAfter, firstLine, historyEntries, lineCount, matchingEntries, outlineRows, relativeTime, snippet, step } from './prompt-list.ts';

const projectId = 'proj_sample';
const text = (value: string) => [{ type: 'text', text: value, mentions: [] }];

test('snippet centres a match: 16 characters before it, from a word start, to 90 in all', () => {
  const words = `${'lead '.repeat(20)}needle ${'tail '.repeat(40)}`;
  const found = snippet(words, 'needle')!;
  expect(found.text.startsWith('…lead lead lead needle tail')).toBe(true);
  expect(found.text.endsWith('…')).toBe(true);
  expect(Array.from(found.text).length).toBe(92);
  expect(found.text.slice(...found.match!)).toBe('needle');
});

test('snippet without a query starts at the beginning and joins lines', () => {
  expect(snippet('first\n\n  second', '')).toEqual({ text: 'first second', match: null });
  expect(Array.from(snippet('x'.repeat(200), '')!.text)).toHaveLength(91);
});

test('snippet keeps 16 characters after a match longer than the window', () => {
  const needle = 'n'.repeat(100);
  expect(snippet(`${needle}${'z'.repeat(50)}`, needle)!.text).toBe(`${needle}${'z'.repeat(16)}…`);
});

test('snippet ignores case, finds phrases across line breaks and treats symbols literally', () => {
  expect(snippet('Fix the\nParser', 'the parser')?.match).toEqual([4, 14]);
  expect(snippet('cost (USD)', '(usd)')?.match).toEqual([5, 10]);
  expect(snippet('nothing here', 'absent')).toBeNull();
});

test('snippet counts an emoji as one character and never cuts it in half', () => {
  const found = snippet(`${'😀'.repeat(30)}needle`, 'needle')!;
  expect(found.text).toBe(`…${'😀'.repeat(16)}needle`);
  expect(found.text.slice(...found.match!)).toBe('needle');
});

test('relative time reads in minutes, hours and days, then a date', () => {
  const now = new Date(2030, 5, 15, 12).getTime();
  const ago = (ms: number) => relativeTime(now - ms, now);
  expect([ago(0), ago(59_000), ago(60_000), ago(59 * 60_000), ago(3_600_000), ago(86_400_000), ago(6 * 86_400_000)])
    .toEqual(['just now', 'just now', '1m ago', '59m ago', '1h ago', '1d ago', '6d ago']);
  expect(ago(10 * 86_400_000)).toBe('5 Jun');
  expect(relativeTime(new Date(2029, 11, 31).getTime(), now)).toBe('31 Dec 2029');
  // A server clock slightly ahead of this one.
  expect(ago(-5_000)).toBe('just now');
});

test('outline lists newest first and leaves out prompts with no words', () => {
  const prompts = [{ seq: 2, text: 'older', createdAt: 1 }, { seq: 5, text: ' ', createdAt: 2 }, { seq: 9, text: 'newer', createdAt: 3 }];
  expect(outlineRows(prompts, '').map(row => row.seq)).toEqual([9, 2]);
  expect(outlineRows(prompts, 'old').map(row => row.seq)).toEqual([2]);
});

test('history keeps the newest copy of a repeated prompt and drops empty ones', () => {
  const entries = historyEntries([
    { id: 'c', createdAt: 3, projectId, input: text('again') }, { id: 'b', createdAt: 2, projectId, input: text('') }, { id: 'a', createdAt: 1, projectId, input: text('again') },
  ]);
  expect(entries.map(entry => entry.id)).toEqual(['c']);
});

test('history keeps prompts apart that only look alike', () => {
  const notes = (threadId: string) => [{ type: 'text', text: '@notes', mentions: [{ start: 0, end: 6, resource: { kind: 'thread', threadId, label: 'notes' } }] }];
  const file = [{ type: 'localFile', path: 'uploads/a.txt', name: 'a.txt' }];
  const entries = historyEntries([
    { id: 'e', createdAt: 5, projectId, input: notes('thr_a') }, { id: 'd', createdAt: 4, projectId, input: notes('thr_b') },
    { id: 'c', createdAt: 3, projectId, input: file }, { id: 'b', createdAt: 2, projectId: 'proj_other', input: file },
    { id: 'a', createdAt: 1, projectId, input: file },
  ]);
  expect(entries.map(entry => entry.id)).toEqual(['e', 'd', 'c', 'b']);
  expect(entries[3]!.draft.attachments).toMatchObject([{ sourceProjectId: 'proj_other' }]);
});

test('history search matches words anywhere, ignoring case', () => {
  const entries = historyEntries([{ id: 'b', createdAt: 2, projectId, input: text('Fix the Parser') }, { id: 'a', createdAt: 1, projectId, input: text('Write docs') }]);
  expect(matchingEntries(entries, ' parser ').map(entry => entry.id)).toEqual(['b']);
  expect(matchingEntries(entries, '').map(entry => entry.id)).toEqual(['b', 'a']);
});

test('the highlighted row stays while it matches, else the first row takes over', () => {
  expect(activeAfter(['a', 'b'], 'b')).toBe('b');
  expect(activeAfter(['a', 'c'], 'b')).toBe('a');
  expect(activeAfter([], 'b')).toBeNull();
});

test('moving stops at both ends', () => {
  const ids = ['a', 'b', 'c'];
  expect([step(ids, 'a', -1), step(ids, 'a', 1), step(ids, 'c', 1), step(ids, 'a', Infinity), step(ids, 'c', -Infinity)]).toEqual(['a', 'b', 'c', 'c', 'a']);
  expect(step([], null, 1)).toBeNull();
});

test('a stash row shows its first nonblank line and how many lines it has', () => {
  expect(firstLine('\r\n  \t\r\n  Check the parser  \r\n')).toBe('Check the parser');
  expect(firstLine('')).toBe('');
  expect([lineCount('one'), lineCount('one\ntwo\r\nthree')]).toEqual([1, 3]);
});
