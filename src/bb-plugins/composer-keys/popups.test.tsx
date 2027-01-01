// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest';
import { act, fireEvent, waitFor, within } from '@testing-library/react';
import { loadPluginApp, renderSlot, type RenderedSlot, type RenderSlotOptions } from '@get-bb/plugin-sdk/testing/app';
import type { StashEntry } from './contracts.ts';

let slot: RenderedSlot | undefined;
afterEach(() => { slot?.lifecycle.unmount(); slot = undefined; vi.useRealTimers(); });

const NOW = Date.now();
const resource = { kind: 'thread' as const, threadId: 'thr_sample', label: 'Sample thread' };
const file = { type: 'localFile' as const, path: 'uploads/notes.txt', name: 'notes.txt' };
const scope = { kind: 'thread' as const, threadId: 'thr_here', projectId: 'proj_sample', environmentId: null };
const said = (id: string, text: string, extra: object[] = []) =>
  ({ id, createdAt: NOW - 120_000, projectId: 'proj_sample', threadId: 'thr_other', scope: 'thread', input: [{ type: 'text', text, mentions: [] }, ...extra] });

// A popup inside a composer, as BB nests them.
async function open(id: string, options: RenderSlotOptions = {}) {
  const app = await loadPluginApp(() => import('./app.tsx'));
  const Popup = app.composerCustomizations.flatMap(item => item.experimental_popups ?? []).find(item => item.id === id)!.component;
  const Overlay = app.appOverlays[0]!.component;
  const Composer = ({ shown }: { shown: boolean }) => <form data-promptbox="" onSubmit={event => { event.preventDefault(); }}>
    <Overlay />
    <div data-promptbox-input-region="">
      <div data-promptbox-editor-scroll=""><div contentEditable suppressContentEditableWarning tabIndex={0} aria-label="Composer" /></div>
    </div>
    <button type="button">Attach</button>
    <button type="submit" data-promptbox-submit-action="">Send</button>
    {shown && <Popup />}
  </form>;
  const rendered = renderSlot({ component: Composer }, { shown: true }, options);
  slot = rendered;
  return {
    slot: rendered,
    input: rendered.getByRole('combobox'),
    preview: () => rendered.queryByRole('note', { name: 'Previewed prompt' })?.textContent ?? null,
    notice: () => rendered.queryByRole('status')?.textContent ?? null,
    draft: () => rendered.inspection.composer.draft,
    dismiss: () => act(() => { rendered.lifecycle.rerender(<Composer shown={false} />); }),
    active: () => rendered.container.querySelector('[role="option"][aria-selected="true"]')?.textContent ?? null,
    options: () => rendered.queryAllByRole('option').map(option => option.textContent),
  };
}

const press = (target: Element, key: string, init: KeyboardEventInit = {}) => act(async () => { fireEvent.keyDown(target, { key, ...init }); });
const type = (target: Element, value: string) => act(async () => { fireEvent.change(target, { target: { value } }); });

const past = [
  said('h3', 'see @sample', [file]),
  said('h2', 'Fix the parser'),
  said('h1', 'write docs'),
];
past[0]!.input[0] = { type: 'text', text: 'see @sample', mentions: [{ start: 4, end: 11, resource }] as never };
const threads = { get: async () => ({ id: 'thr_here', projectId: 'proj_sample' }) };
const historyFrom = (list: (args?: { cursor?: string }) => Promise<unknown>) => ({ experimental_promptHistory: { list }, threads }) as never;
const historySdk = (entries = past) => historyFrom(async () => ({ entries, nextCursor: null }));

const KEPT = { text: 'see @sample', mentions: [{ from: 4, to: 11, threadId: 'thr_sample' }], attachments: [file] };

test('history previews the newest prompt over the editor and leaves the draft alone', async () => {
  const { slot, draft, preview, dismiss } = await open('history', { composer: { text: 'my draft', scope }, sdk: historySdk() });
  await waitFor(() => expect(preview()).toBe('see @Sample thread1 attached'));
  // Beside the editor, so it covers it without resizing it.
  expect(slot.getByRole('note').parentElement).toBe(slot.container.querySelector('[data-promptbox-input-region]'));
  // What a reload would bring back.
  expect(draft().text).toBe('my draft');
  dismiss();
  expect(preview()).toBeNull();
  expect(draft().text).toBe('my draft');
});

test('history: arrows preview, Escape leaves the draft and what was attached meanwhile', async () => {
  const mentions = [{ ...resource, from: 3, to: 9 }];
  const { draft, preview, input } = await open('history', { composer: { text: 'my @draft', mentions, attachments: [file], scope }, sdk: historySdk() });
  await waitFor(() => expect(preview()).toContain('see'));
  await press(input, 'ArrowDown');
  expect(preview()).toBe('Fix the parser');
  await press(input, 'Escape');
  expect(draft()).toMatchObject({ text: 'my @draft', mentions, attachments: [file] });
});

test('history: Enter keeps the prompt, its mentions and its attachments', async () => {
  const { draft, preview, input } = await open('history', { composer: { text: 'my draft', scope }, sdk: historySdk() });
  await waitFor(() => expect(preview()).not.toBeNull());
  await press(input, 'Enter');
  expect(draft()).toMatchObject(KEPT);
});

test('history: files attached while browsing stay when a prompt is kept', async () => {
  const own = { type: 'localFile' as const, path: 'uploads/own.txt', name: 'own.txt' };
  const { draft, preview, input } = await open('history', { composer: { text: '', attachments: [own], scope }, sdk: historySdk() });
  await waitFor(() => expect(preview()).not.toBeNull());
  await press(input, 'Enter');
  expect(draft().attachments).toMatchObject([own, file]);
});

test('history: a different file with the same path keeps both prompts until the user decides', async () => {
  const other = { ...file, sourceProjectId: 'proj_other' };
  const { slot, draft, preview, input } = await open('history', { composer: { text: 'my draft', attachments: [other], scope }, sdk: historySdk() });
  await waitFor(() => expect(preview()).not.toBeNull());
  await press(input, 'Enter');
  expect(slot.getByRole('alert').textContent).toBe('Both prompts attach a different notes.txt. Remove it from the composer first.');
  expect(draft()).toMatchObject({ text: 'my draft', attachments: [other] });
  // Send now sends the draft, so that is what shows.
  expect(preview()).toBeNull();
  fireEvent.pointerDown(slot.getByRole('button', { name: 'Send' }));
  expect(draft().text).toBe('my draft');
});

test('history: a draft edited before a slow list arrives is never overwritten', async () => {
  let arrive: (value: unknown) => void = () => {};
  const { slot, draft, preview, input, notice } = await open('history', { composer: { text: 'my draft', scope }, sdk: historyFrom(() => new Promise(resolve => { arrive = resolve; })) });
  await slot.behavior.setComposerText('my newer draft');
  await act(async () => { arrive({ entries: past, nextCursor: null }); });
  await waitFor(() => expect(preview()).not.toBeNull());
  expect(draft().text).toBe('my newer draft');
  await press(input, 'Enter');
  expect(draft().text).toBe('my newer draft');
  expect(notice()).toBe('Your draft changed while you searched, so it stays as it is.');
});

test('history: going back to the editor keeps the previewed prompt, a toolbar button does not', async () => {
  const { slot, draft, preview, input } = await open('history', { composer: { text: 'my draft', scope }, sdk: historySdk() });
  await waitFor(() => expect(preview()).not.toBeNull());
  input.focus();
  await press(input, 'ArrowDown');
  await act(async () => { slot.getByRole('button', { name: 'Attach' }).focus(); });
  expect(draft().text).toBe('my draft');
  await act(async () => { slot.getByLabelText('Composer').focus(); });
  expect(draft().text).toBe('Fix the parser');
});

test('history: Escape returning focus to the editor does not keep the preview', async () => {
  const { slot, draft, preview, input } = await open('history', { composer: { text: 'my draft', scope }, sdk: historySdk() });
  await waitFor(() => expect(preview()).not.toBeNull());
  input.focus();
  await press(input, 'Escape');
  await act(async () => { slot.getByLabelText('Composer').focus(); });
  expect(draft().text).toBe('my draft');
});

test.each([
  ['clicking the preview', (slot: RenderedSlot) => { fireEvent.click(slot.getByRole('note')); }],
  ['pressing Send', (slot: RenderedSlot) => { fireEvent.pointerDown(slot.getByRole('button', { name: 'Send' })); }],
  ['Enter on Send', (slot: RenderedSlot) => { fireEvent.keyDown(slot.getByRole('button', { name: 'Send' }), { key: 'Enter' }); }],
])('history: %s keeps the prompt on show before BB reads the draft', async (_, act) => {
  const { slot, draft, preview } = await open('history', { composer: { text: 'my draft', scope }, sdk: historySdk() });
  await waitFor(() => expect(preview()).not.toBeNull());
  act(slot);
  expect(draft()).toMatchObject(KEPT);
});

test('history: the + menu handing focus back while the popup opens does not keep the preview', async () => {
  const { slot, draft, preview, input } = await open('history', { composer: { text: 'my draft', scope }, sdk: historySdk() });
  await waitFor(() => expect(preview()).not.toBeNull());
  await act(async () => { slot.getByLabelText('Composer').focus(); input.focus(); });
  expect(draft().text).toBe('my draft');
});

test('history: moving down past the last prompt loads older ones', async () => {
  const list = async (args?: { cursor?: string }) => args?.cursor === 'next'
    ? { entries: [said('h0', 'oldest')], nextCursor: null } : { entries: [said('h1', 'recent')], nextCursor: 'next' };
  const { input, options } = await open('history', { composer: { scope }, sdk: historyFrom(list) });
  await waitFor(() => expect(options()).toHaveLength(1));
  await press(input, 'ArrowDown');
  await waitFor(() => expect(options()).toHaveLength(2));
});

test.each([{}, { shiftKey: true }, { altKey: true }])('Enter in a popup never submits the composer around it (%o)', async init => {
  const { input } = await open('stash', { composer: { scope }, rpc: stashServer([]).rpc });
  let passed = true;
  await act(async () => { passed = fireEvent.keyDown(input, { key: 'Enter', ...init }); });
  expect(passed).toBe(false);
});

test('history: searching previews the first match, and no match shows the draft', async () => {
  const { draft, preview, input, options } = await open('history', { composer: { text: 'my draft', scope }, sdk: historySdk() });
  await waitFor(() => expect(options()).toHaveLength(3));
  await type(input, 'parser');
  expect(preview()).toBe('Fix the parser');
  expect(options()).toEqual(['Fix the parser2m ago']);
  await type(input, 'absent');
  expect(preview()).toBeNull();
  await press(input, 'Enter');
  expect(draft().text).toBe('my draft');
});

test('history: a failed load says why and Enter tries again', async () => {
  let attempts = 0;
  const list = async () => { if (++attempts === 1) throw new Error('HTTP 500'); return { entries: past, nextCursor: null }; };
  const { slot, preview, input } = await open('history', { composer: { text: 'my draft', scope }, sdk: historyFrom(list) });
  await waitFor(() => expect(slot.getByRole('alert').textContent).toBe('HTTP 500'));
  await press(input, 'Enter');
  await waitFor(() => expect(preview()).toContain('see'));
});

test('history: older prompts load on request', async () => {
  const list = async (args?: { cursor?: string }) => args?.cursor === 'next'
    ? { entries: [said('h0', 'oldest')], nextCursor: null } : { entries: past, nextCursor: 'next' };
  const { slot, options } = await open('history', { composer: { scope }, sdk: historyFrom(list) });
  await waitFor(() => expect(options()).toHaveLength(3));
  await act(async () => { fireEvent.click(slot.getByRole('button', { name: 'Load older' })); });
  await waitFor(() => expect(options()).toHaveLength(4));
  expect(slot.queryByRole('button', { name: 'Load older' })).toBeNull();
});

const asked = (seq: number, text: string) =>
  ({ id: `e${seq}`, seq, createdAt: NOW - 3 * 3_600_000, type: 'client/turn/requested', data: { initiator: 'user', input: [{ type: 'text', text, mentions: [] }] } });
const outlineSdk = { threads: { events: { list: async () => [asked(2, 'first question'), asked(9, 'Second question')] } } } as never;

test('outline lists this thread newest first, marks the match and jumps without touching the draft', async () => {
  const { slot, draft, input, options } = await open('outline', { composer: { text: 'my draft', scope }, sdk: outlineSdk });
  await waitFor(() => expect(options()).toEqual(['Second question3h ago', 'first question3h ago']));
  await type(input, 'FIRST');
  expect(slot.container.querySelector('mark')?.textContent).toBe('first');
  await press(input, 'Enter');
  expect(slot.inspection.navigateCalls).toEqual([{ method: 'toThread', threadId: 'thr_here', options: { messageSeq: 2 } }]);
  expect(draft().text).toBe('my draft');
});

test('outline outside a thread says there is nothing to list', async () => {
  const { slot } = await open('outline', { composer: { scope: { kind: 'new-thread', projectId: null } } });
  await waitFor(() => expect(slot.container.textContent).toContain('No prompts in this thread yet.'));
});

// Holds stashed prompts and claims like the plugin's server does. `lose` drops the reply to a method after it has run.
function stashServer(texts: string[], { attachments = [], lose }: { attachments?: StashEntry['draft']['attachments']; lose?: string } = {}) {
  let entries: StashEntry[] = texts.map((text, index) => ({ id: `s${index}`, createdAt: NOW - index * 60_000, draft: { text, mentions: [], attachments } }));
  const claims = new Map<string, string>();
  const drop = (id: string) => { entries = entries.filter(entry => entry.id !== id); };
  const handlers = {
    stash_list: () => ({ entries }),
    stash_claim: ({ id }: { id: string }) => {
      const entry = entries.find(candidate => candidate.id === id);
      if (!entry || claims.has(id)) return { claimed: null };
      claims.set(id, `claim-${id}`);
      return { claimed: { claim: `claim-${id}`, entry } };
    },
    stash_settle: ({ id, claim, used }: { id: string; claim: string; used: boolean }) => {
      if (claims.get(id) !== claim) return {};
      claims.delete(id);
      if (used) drop(id);
      return {};
    },
    stash_delete: ({ id }: { id: string }) => { drop(id); return {}; },
  };
  const rpc = Object.fromEntries(Object.entries(handlers).map(([method, handle]) => [method, async (input: never) => {
    const result = handle(input);
    if (method === lose) throw new Error('Connection lost');
    return result;
  }]));
  return { rpc: rpc as never, claims, texts: () => entries.map(entry => entry.draft.text), remove: drop };
}

test('stash: a lost reply leaves the prompt in the stash', async () => {
  const server = stashServer(['newest'], { lose: 'stash_claim' });
  const { slot, draft, input, options } = await open('stash', { composer: { text: 'my draft', scope }, rpc: server.rpc });
  await waitFor(() => expect(options()).toHaveLength(1));
  await press(input, 'Enter');
  await waitFor(() => expect(slot.getByRole('alert').textContent).toBe('Connection lost'));
  expect(server.texts()).toEqual(['newest']);
  expect(draft().text).toBe('my draft');
});

test('stash: a prompt the composer took says so when it could not be removed', async () => {
  const server = stashServer(['newest'], { lose: 'stash_settle' });
  const { draft, input, options, notice } = await open('stash', { composer: { scope }, rpc: server.rpc });
  await waitFor(() => expect(options()).toHaveLength(1));
  await press(input, 'Enter');
  await waitFor(() => expect(notice()).toBe('Prompt added. It may still be in the stash too.'));
  expect(draft().text).toBe('newest');
});

test('stash: a different file with the same path keeps the draft, and frees the stashed prompt', async () => {
  const server = stashServer(['newest'], { attachments: [{ ...file, sourceProjectId: 'proj_other' }] });
  const { slot, draft, input, options } = await open('stash', { composer: { text: 'my draft', attachments: [file], scope }, rpc: server.rpc, sdk: { threads } as never });
  await waitFor(() => expect(options()).toHaveLength(1));
  await press(input, 'Enter');
  await waitFor(() => expect(slot.getByRole('alert').textContent).toContain('Both prompts attach a different notes.txt.'));
  expect(draft()).toMatchObject({ text: 'my draft', attachments: [file] });
  expect([server.texts(), server.claims.size]).toEqual([['newest'], 0]);
});

test('stash rows show the first nonblank line, line count and age', async () => {
  const { options } = await open('stash', { composer: { scope }, rpc: stashServer(['\n  Check the parser\nand tests', 'short']).rpc });
  await waitFor(() => expect(options()).toEqual(['Check the parser3 linesjust now', 'short1m ago']));
});

test('stash: Enter moves the prompt below the current draft and out of the stash', async () => {
  const server = stashServer(['newest', 'older']);
  const { draft, input, options } = await open('stash', { composer: { text: 'my draft', scope }, rpc: server.rpc });
  await waitFor(() => expect(options()).toHaveLength(2));
  await press(input, 'Enter');
  expect(draft().text).toBe('my draft\n\nnewest');
  expect(server.texts()).toEqual(['older']);
});

test('stash: a prompt another window took is reported and the list refreshes', async () => {
  const server = stashServer(['newest', 'older']);
  const { slot, draft, input, options } = await open('stash', { composer: { text: 'my draft', scope }, rpc: server.rpc });
  await waitFor(() => expect(options()).toHaveLength(2));
  server.remove('s0');
  await press(input, 'Enter');
  await waitFor(() => expect(options()).toHaveLength(1));
  expect(slot.getByRole('alert').textContent).toBe('That prompt has gone, or another window is using it.');
  expect(draft().text).toBe('my draft');
});

test('stash: deleting needs a second press on the same row', async () => {
  const server = stashServer(['newest', 'older']);
  const { draft, input, active, options } = await open('stash', { composer: { scope }, rpc: server.rpc });
  await waitFor(() => expect(options()).toHaveLength(2));
  await press(input, 'd', { ctrlKey: true });
  expect(active()).toContain('Press again to delete');
  // Moving away cancels, so coming back starts over.
  await press(input, 'ArrowDown');
  await press(input, 'ArrowUp');
  await press(input, 'd', { ctrlKey: true });
  expect(server.texts()).toEqual(['newest', 'older']);
  await press(input, 'd', { ctrlKey: true });
  await waitFor(() => expect(options()).toHaveLength(1));
  expect(server.texts()).toEqual(['older']);
  expect(draft().text).toBe('');
});

test('stash: holding the delete key down does not confirm', async () => {
  const server = stashServer(['newest']);
  const { input, options } = await open('stash', { composer: { scope }, rpc: server.rpc });
  await waitFor(() => expect(options()).toHaveLength(1));
  await press(input, 'd', { ctrlKey: true });
  await press(input, 'd', { ctrlKey: true, repeat: true });
  expect(server.texts()).toEqual(['newest']);
});

test('stash: the row button deletes in two taps without using the prompt', async () => {
  const server = stashServer(['newest', 'older']);
  const { slot, draft, options } = await open('stash', { composer: { scope }, rpc: server.rpc });
  await waitFor(() => expect(options()).toHaveLength(2));
  await act(async () => { fireEvent.click(slot.getByRole('button', { name: 'Delete older' })); });
  await act(async () => { fireEvent.click(slot.getByRole('button', { name: 'Confirm deleting older' })); });
  await waitFor(() => expect(options()).toHaveLength(1));
  expect(server.texts()).toEqual(['newest']);
  expect(draft().text).toBe('');
});

test('the search field names the list it controls and the active row', async () => {
  const { slot, input } = await open('stash', { composer: { scope }, rpc: stashServer(['newest', 'older']).rpc });
  const list = await waitFor(() => slot.getByRole('listbox', { name: 'Stashed prompts' }));
  await waitFor(() => expect(within(list).getAllByRole('option')).toHaveLength(2));
  // A listbox may only hold options, so the buttons sit outside it.
  expect(within(list).queryByRole('button')).toBeNull();
  expect(slot.getAllByRole('button', { name: /^Delete / })).toHaveLength(2);
  await press(input, 'ArrowDown');
  expect(input.getAttribute('aria-controls')).toBe(list.id);
  expect(input.getAttribute('aria-activedescendant')).toBe(within(list).getAllByRole('option')[1]!.id);
});
