import { expect, test } from 'vitest';
import { remapMentions } from './mention-mapping.ts';
import { editedInput, promptsFromEvents, type Prompt } from './rewind.ts';

const requested = (seq: number, initiator: string, input: unknown[]) =>
  ({ seq, type: 'client/turn/requested', data: { initiator, input } });

// One edit, as the edit view makes it.
const edited = (prompt: Prompt, text: string) => editedInput(prompt, text, remapMentions(prompt.text, text, prompt.mentions));

test('keeps user prompts in order with their event sequence', () => {
  const prompts = promptsFromEvents([
    requested(9, 'user', [{ type: 'text', text: 'second', mentions: [] }]),
    { seq: 5, type: 'turn/started', data: {} },
    requested(4, 'user', [{ type: 'text', text: 'first', mentions: [] }, { type: 'image', path: '/a.png' }]),
    requested(7, 'agent', [{ type: 'text', text: 'from another thread', mentions: [] }]),
  ]);
  expect(prompts.map(p => [p.seq, p.text])).toEqual([[4, 'first'], [9, 'second']]);
});

test('unchanged text keeps mentions; edited text drops them but keeps attachments', () => {
  const [prompt] = promptsFromEvents([requested(3, 'user', [
    { type: 'text', text: 'see @thread', mentions: [{ start: 4, end: 11 }] },
    { type: 'image', path: '/a.png' },
  ])]);
  expect(edited(prompt!, 'see @thread')).toEqual(prompt!.input);
  expect(edited(prompt!, 'new text')).toEqual([
    { type: 'text', text: 'new text', mentions: [] },
    { type: 'image', path: '/a.png' },
  ]);
});

const skill = (text: string, label: string) => {
  const start = text.indexOf(`@${label}`);
  return { start, end: start + label.length + 1, resource: { kind: 'plugin', pluginId: 'sample-skills', itemId: `skills:${label}`, label } };
};
const context = (label: string) =>
  ({ type: 'text', text: `Context for @${label} (resolved by plugin "sample-skills"):\nbody of ${label}`, mentions: [], visibility: 'agent-only' });

test('editing around a mention keeps it at its new place', () => {
  const text = 'ask @review now';
  const [prompt] = promptsFromEvents([requested(3, 'user', [{ type: 'text', text, mentions: [skill(text, 'review')] }])]);
  const next = 'please ask @review now';
  expect(edited(prompt!, next)).toEqual([{ type: 'text', text: next, mentions: [skill(next, 'review')] }]);
});

test('what plugins told the agent is never resent, because BB resolves the mentions again', () => {
  const text = '@review and @design';
  const own = [{ type: 'text', text, mentions: [skill(text, 'review'), skill(text, 'design')] }, { type: 'localFile', path: 'uploads/a.txt' }];
  const [prompt] = promptsFromEvents([requested(3, 'user', [...own, context('review'), context('design'),
    { type: 'localImage', path: 'uploads/context.png', visibility: 'agent-only' }])]);
  expect(edited(prompt!, text)).toEqual(own);
  expect(edited(prompt!, 'only @design')).toEqual([
    { type: 'text', text: 'only @design', mentions: [skill('only @design', 'design')] },
    { type: 'localFile', path: 'uploads/a.txt' },
  ]);
});

test('deleting a mention and typing the same text again sends plain text', () => {
  const text = 'ask @review';
  const [prompt] = promptsFromEvents([requested(3, 'user', [{ type: 'text', text, mentions: [skill(text, 'review')] }])]);
  const shorter = remapMentions(text, 'ask @revie', prompt!.mentions, 10);
  const retyped = remapMentions('ask @revie', text, shorter, 11);
  expect(editedInput(prompt!, text, retyped)).toEqual([{ type: 'text', text, mentions: [] }]);
});

test('BB adds its own leading instructions again, so they are neither shown nor resent', () => {
  const visible = { type: 'text', text: 'visible', mentions: [] };
  const [prompt] = promptsFromEvents([requested(3, 'user', [{ type: 'text', text: 'hidden', mentions: [], visibility: 'agent-only' }, visible])]);
  expect(prompt!.text).toBe('visible');
  expect(edited(prompt!, 'visible')).toEqual([visible]);
  expect(edited(prompt!, 'changed')).toEqual([{ type: 'text', text: 'changed', mentions: [] }]);
});

test('mentions in a second paragraph block are found in the joined text', () => {
  const [prompt] = promptsFromEvents([requested(3, 'user', [
    { type: 'text', text: 'first', mentions: [] }, { type: 'text', text: '@review', mentions: [skill('@review', 'review')] },
  ])]);
  const next = `${prompt!.text}!`;
  expect(edited(prompt!, next)).toEqual([{ type: 'text', text: next, mentions: [skill(next, 'review')] }]);
});
