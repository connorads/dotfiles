import { expect, test } from 'vitest';
import { appendDraft, draftFromInput, isEmptyDraft, parseDraft, sameDraft, withAttachmentProject } from './prompt-input.ts';

const thread = { kind: 'thread', threadId: 'thr_sample', label: 'Sample thread' };

test('builds a draft with mention pills and attachments from a sent prompt', () => {
  expect(draftFromInput([
    { type: 'text', text: 'see @thread:thr_sample', mentions: [{ start: 4, end: 22, resource: thread }] },
    { type: 'localImage', path: 'uploads/diagram.png' },
    { type: 'localFile', path: 'uploads/notes.txt', name: 'notes.txt', mimeType: 'text/plain', sizeBytes: 12, sourceProjectId: 'proj_sample' },
  ])).toEqual({
    text: 'see @thread:thr_sample',
    mentions: [{ from: 4, to: 22, ...thread }],
    attachments: [
      { type: 'localImage', path: 'uploads/diagram.png', name: 'diagram.png' },
      { type: 'localFile', path: 'uploads/notes.txt', name: 'notes.txt', mimeType: 'text/plain', sizeBytes: 12, sourceProjectId: 'proj_sample' },
    ],
  });
});

test('splits a plugin item id into its provider and item', () => {
  const draft = draftFromInput([{ type: 'text', text: '@review', mentions: [
    { start: 0, end: 7, resource: { kind: 'plugin', pluginId: 'sample-skills', itemId: 'skills:host/review:latest', label: 'review' } },
  ] }]);
  expect(draft.mentions).toEqual([{ from: 0, to: 7, kind: 'plugin', pluginId: 'sample-skills', provider: 'skills', id: 'host/review:latest', label: 'review' }]);
});

test('leaves out blocks written only for the agent, and shifts mentions in later text blocks', () => {
  const draft = draftFromInput([
    { type: 'text', text: 'hidden preamble', mentions: [], visibility: 'agent-only' },
    { type: 'text', text: 'one', mentions: [] },
    { type: 'text', text: '@thread:thr_sample', mentions: [{ start: 0, end: 18, resource: thread }] },
  ]);
  expect(draft.text).toBe('one\n\n@thread:thr_sample');
  expect(draft.mentions).toMatchObject([{ from: 5, to: 23 }]);
});

test('drops a mention that does not fit its text or has an unknown kind, and keeps the text', () => {
  const draft = draftFromInput([{ type: 'text', text: 'short', mentions: [
    { start: 0, end: 99, resource: thread }, { start: 0, end: 2, resource: { kind: 'planet', label: 'Mars' } },
  ] }]);
  expect(draft).toEqual({ text: 'short', mentions: [], attachments: [] });
});

test('appending keeps the current draft and moves the added mentions', () => {
  const added = { text: '@x', mentions: [{ from: 0, to: 2, kind: 'thread' as const, threadId: 'thr_x', label: 'x' }], attachments: [] };
  expect(appendDraft({ text: 'current', mentions: [], attachments: [] }, added, null)).toMatchObject({ text: 'current\n\n@x', mentions: [{ from: 9, to: 11 }] });
  expect(appendDraft({ text: '', mentions: [], attachments: [] }, added, null)).toEqual(added);
});

test('appending never lists the same attachment twice', () => {
  const file = { type: 'localFile' as const, path: 'uploads/a.txt', name: 'a.txt' };
  const draft = { text: 'a', mentions: [], attachments: [file] };
  expect(appendDraft(draft, draft, 'proj_sample').attachments).toEqual([file]);
});

test('a file with the same path from another project or machine is a conflict, not a duplicate', () => {
  const file = { type: 'localFile' as const, path: 'uploads/a.txt', name: 'a.txt' };
  const withFile = (extra: object) => ({ text: 'a', mentions: [], attachments: [{ ...file, ...extra }] });
  const merge = (current: object, added: object) => () => appendDraft(withFile(current), withFile(added), 'proj_here');
  expect(merge({}, { sourceProjectId: 'proj_here' })().attachments).toEqual([file]);
  expect(merge({}, { sourceProjectId: 'proj_other' })).toThrow('Both prompts attach a different a.txt.');
  expect(merge({ hostId: 'host_a' }, { hostId: 'host_b' })).toThrow('Both prompts attach a different a.txt.');
});

test('a draft is empty only without text, mentions and attachments', () => {
  expect(isEmptyDraft({ text: ' \n', mentions: [], attachments: [] })).toBe(true);
  expect(isEmptyDraft({ text: '', mentions: [], attachments: [{ type: 'localFile', path: 'a', name: 'a' }] })).toBe(false);
});

test('an uploaded attachment remembers its project; a machine path does not need one', () => {
  const draft = { text: '', mentions: [], attachments: [
    { type: 'localFile' as const, path: 'uploads/a.txt', name: 'a.txt' },
    { type: 'localFile' as const, path: '/tmp/b.txt', name: 'b.txt', hostId: 'host_sample' },
  ] };
  expect(withAttachmentProject(draft, 'proj_sample').attachments).toEqual([
    { type: 'localFile', path: 'uploads/a.txt', name: 'a.txt', sourceProjectId: 'proj_sample' },
    { type: 'localFile', path: '/tmp/b.txt', name: 'b.txt', hostId: 'host_sample' },
  ]);
});

test('parsing rejects a value that is not a draft', () => {
  expect(parseDraft({ text: 1 })).toBeNull();
  expect(parseDraft(null)).toBeNull();
  expect(parseDraft({ text: 'ok', mentions: [], attachments: [] })).toEqual({ text: 'ok', mentions: [], attachments: [] });
});

test('drafts match by content, attachments included', () => {
  const draft = () => ({ text: 'a', mentions: [], attachments: [{ type: 'localFile' as const, path: 'uploads/a.txt', name: 'a.txt' }] });
  expect(sameDraft(draft(), draft())).toBe(true);
  expect(sameDraft(draft(), { ...draft(), attachments: [] })).toBe(false);
});

test('a plugin mention with no provider part still makes a draft BB accepts', () => {
  const draft = draftFromInput([{ type: 'text', text: '@x', mentions: [{ start: 0, end: 2, resource: { kind: 'plugin', pluginId: 'sample-skills', itemId: ':x', label: 'x' } }] }]);
  expect(draft.mentions).toMatchObject([{ provider: 'sample-skills', id: ':x' }]);
});
