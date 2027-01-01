import { expect, test } from 'vitest';
import { remapMentions } from './mention-mapping.ts';

const mention = (text: string, token: string, from = 0) => {
  const start = text.indexOf(token, from);
  return { start, end: start + token.length, token };
};
const covered = (text: string, spans: readonly { start: number; end: number }[]) => spans.map(span => text.slice(span.start, span.end));

test('text typed before a mention moves it', () => {
  const before = 'ask @review now';
  const after = 'please ask @review now';
  const mapped = remapMentions(before, after, [mention(before, '@review')]);
  expect(mapped).toEqual([{ start: 11, end: 18, token: '@review' }]);
});

test('text typed after a mention leaves it alone', () => {
  const before = 'ask @review now';
  expect(remapMentions(before, 'ask @review now please', [mention(before, '@review')])).toEqual([mention(before, '@review')]);
});

test('an edit inside a mention drops only that mention', () => {
  const before = '@design then @review';
  const after = '@desgn then @review';
  const mapped = remapMentions(before, after, [mention(before, '@design'), mention(before, '@review')]);
  expect(mapped.map(m => m.token)).toEqual(['@review']);
  expect(covered(after, mapped)).toEqual(['@review']);
});

test('edits on both sides of a mention in one step keep it', () => {
  const before = 'old start @review old end';
  const after = 'a new start @review and a new end';
  const mapped = remapMentions(before, after, [mention(before, '@review')]);
  expect(covered(after, mapped)).toEqual(['@review']);
});

test('a longer word that starts with the mention text is not that mention', () => {
  const before = 'old @review old';
  expect(remapMentions(before, 'new @reviewers new', [mention(before, '@review')])).toEqual([]);
});

test('typing on from a mention, or closing the gap after it, ends the mention', () => {
  const before = 'see @notes more';
  const notes = [mention(before, '@notes')];
  expect(remapMentions('@notes', '@notesm', [mention('@notes', '@notes')], 7)).toEqual([]);
  expect(remapMentions(before, 'see @notesmore', notes, 10)).toEqual([]);
  expect(remapMentions(before, 'see @notes, more', notes, 11)).toEqual(notes);
});

test('an edit before a mention that is joined to a word drops nothing new, and joining one to a word does', () => {
  const joined = 'a @notesmore';
  expect(covered('ab @notesmore', remapMentions(joined, 'ab @notesmore', [mention(joined, '@notes')]))).toEqual(['@notes']);
  const label = 'see Notes';
  expect(remapMentions(label, 'seeNotes', [mention(label, 'Notes')], 3)).toEqual([]);
});

test('the caret tells which of two equal labels was deleted', () => {
  const before = '@notes @notes';
  const first = { start: 0, end: 6, id: 'thr_a' };
  const second = { start: 7, end: 13, id: 'thr_b' };
  // Deleting the first mention and its space leaves the caret at 0.
  expect(remapMentions(before, '@notes', [first, second], 0)).toEqual([{ start: 0, end: 6, id: 'thr_b' }]);
  // Deleting the second leaves the caret at the end.
  expect(remapMentions(before, '@notes', [first, second], 6)).toEqual([{ start: 0, end: 6, id: 'thr_a' }]);
});

test('typing one character at a time around mentions never moves a mention off its text', () => {
  let text = '@design and @review';
  let spans = [mention(text, '@design'), mention(text, '@review')];
  for (const [at, typed] of [[0, 'a'], [1, ' '], [9, '!'], [10, '@'], [text.length + 4, '?']] as const) {
    const next = text.slice(0, at) + typed + text.slice(at);
    spans = remapMentions(text, next, spans, at + 1);
    text = next;
    expect(covered(text, spans)).toEqual(['@design', '@review']);
  }
});
