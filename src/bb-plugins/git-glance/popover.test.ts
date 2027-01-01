// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { act, createElement, Profiler } from 'react';
import { renderSlot, type RenderedSlot } from '@get-bb/plugin-sdk/testing/app';
import { GitPopover } from './popover.tsx';
import type { Branch, OpRequest, OpState, Repo, rpcContract } from './contracts.ts';
import { receiveOp, receiveSnapshot } from './repo-store.ts';

const root = '/trees/example';
const repo: Repo = {
  kind: 'repo', name: 'example', branch: { head: 'main', oid: 'abcdef1234567890abcdef1234567890abcdef12', upstream: 'origin/main', ahead: 0, behind: 0 },
  operation: null, remotes: ['origin'], stashes: [], hidden: 0, commits: [],
  changes: [{ path: 'README.md', origPath: null, area: 'unstaged', code: 'M', added: 1, removed: 0 }],
};
const fetching: OpState = { id: 'op_fetch', request: { kind: 'fetch' }, origin: 'auto', startedAt: 1, status: 'running', progress: null };
const review = { head: 'head', index: 'index', count: 1, blocked: null, draftKey: 'example' };

let slot: RenderedSlot | undefined;
beforeEach(() => {
  // Lets act() flush updates without a warning for each one.
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  // Node 26 defines its own localStorage, undefined without a flag, which hides jsdom's.
  vi.stubGlobal('localStorage', (globalThis as unknown as { jsdom: { window: Window } }).jsdom.window.localStorage);
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  localStorage.clear();
});
const { waitFor } = vi;
const key = (target: HTMLElement, value: string) => act(() => { target.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true })); });

afterEach(() => { slot?.lifecycle.unmount(); slot = undefined; vi.unstubAllGlobals(); });

/** The server is running a fetch the pop-up has not heard about: every other request is refused. */
function popover() {
  const threadId = crypto.randomUUID();
  const run = vi.fn(({ request }: { request: OpRequest }) => ({ op: request.kind === 'fetch' ? { ...fetching, request } : fetching }));
  slot = renderSlot<Parameters<typeof GitPopover>[0], Pick<typeof rpcContract, 'watch' | 'unwatch' | 'run' | 'review'>>({ component: GitPopover },
    { threadId, anchor: null, instant: true, onClose: () => {} },
    { rpc: {
      watch: () => ({ root, selected: false, snapshot: repo, op: null, fetch: { lastSucceededAt: null, failure: null } }),
      unwatch: () => ({}),
      run,
      review: () => review,
    } });
  return { view: slot, run, threadId };
}
const row = (view: RenderedSlot) => view.baseElement.querySelector<HTMLElement>('[data-file-path="README.md"]')!;

it('names the running operation when an action is refused, and clears once it finishes', async () => {
  const { view, threadId } = popover();
  await waitFor(() => expect(row(view)).toBeTruthy());
  act(() => view.getByRole('button', { name: 'Stage README.md' }).click());
  await view.findByText('Fetch is running. Try again when it finishes.');
  expect(view.getByRole('button', { name: /Cancel fetch/ })).toBeTruthy();

  act(() => receiveOp({ threadIds: [threadId], root, op: { ...fetching, status: 'succeeded', summary: 'Fetched', finishedAt: 2 }, fetch: { lastSucceededAt: 2, failure: null } }));
  await waitFor(() => expect(view.queryByText('Fetch is running. Try again when it finishes.')).toBeNull());
});

it('moves focus into the commit form, so a typed message never reaches row shortcuts', async () => {
  const { view, run } = popover();
  await waitFor(() => expect(row(view)).toBeTruthy());
  row(view).focus();
  key(row(view), 'c');
  const textarea = await view.findByRole('textbox', { name: /Commit subject/ });
  await waitFor(() => expect(view.baseElement.ownerDocument.activeElement).toBe(textarea));
  key(textarea, 'd');
  key(textarea, 'd');
  expect(run.mock.calls.filter(([input]) => input.request.kind === 'discard')).toHaveLength(0);

  key(textarea, 'Escape');
  expect(view.baseElement.ownerDocument.activeElement).toBe(view.getByRole('button', { name: 'Commit staged changes' }));
});

it('shows a sent request as starting until the server replies, so repeat clicks and keys send nothing', async () => {
  const threadId = crypto.randomUUID();
  let reply: (value: { op: OpState }) => void = () => {};
  const run = vi.fn(({ origin }: { origin: 'user' | 'auto' }) => origin === 'auto' ? { op: null } : new Promise<{ op: OpState }>(resolve => { reply = resolve; }));
  slot = renderSlot<Parameters<typeof GitPopover>[0], Pick<typeof rpcContract, 'watch' | 'unwatch' | 'run'>>({ component: GitPopover },
    { threadId, anchor: null, instant: true, onClose: () => {} },
    { rpc: {
      watch: () => ({ root, selected: false, snapshot: repo, op: null, fetch: { lastSucceededAt: null, failure: null } }),
      unwatch: () => ({}),
      run,
    } });
  const view = slot;
  const userRuns = () => run.mock.calls.filter(([input]) => input.origin === 'user').length;
  await waitFor(() => expect(row(view)).toBeTruthy());
  act(() => view.getByRole('button', { name: 'Fetch from the remote (f)' }).click());
  const starting = await view.findByRole('button', { name: 'Starting fetch' });
  // aria-disabled keeps keyboard focus on the button; a disabled button drops it to the page.
  expect(starting.getAttribute('aria-disabled')).toBe('true');
  act(() => starting.click());
  key(row(view), 'f');
  expect(userRuns()).toBe(1);
  expect((view.getByRole('button', { name: 'Stage README.md' }) as HTMLButtonElement).disabled).toBe(true);

  await act(async () => { reply({ op: { ...fetching, id: 'op_user', origin: 'user' } }); });
  const cancel = await view.findByRole('button', { name: 'Cancel fetch' });
  expect((cancel as HTMLButtonElement).disabled).toBe(false);
});

it('ignores the second click of a double-click on a running action, so a cancelled pull does not start again', async () => {
  const threadId = crypto.randomUUID();
  const pulling: OpState = { id: 'op_pull', request: { kind: 'pull' }, origin: 'user', startedAt: 1, status: 'running', progress: null };
  const behind = { ...repo, branch: { ...repo.branch, behind: 2 } };
  const run = vi.fn((_input: { origin: 'user' | 'auto' }) => ({ op: null }));
  const cancelled = () => receiveOp({ threadIds: [threadId], root, op: { ...pulling, status: 'failed', finishedAt: 2, failure: { reason: 'cancelled', message: 'Cancelled' } }, fetch: { lastSucceededAt: null, failure: null } });
  // The server ends the pull before the second click lands.
  const cancel = vi.fn(() => { setTimeout(act, 0, cancelled); return {}; });
  slot = renderSlot<Parameters<typeof GitPopover>[0], Pick<typeof rpcContract, 'watch' | 'unwatch' | 'run' | 'cancel'>>({ component: GitPopover },
    { threadId, anchor: null, instant: true, onClose: () => {} },
    { rpc: {
      watch: () => ({ root, selected: false, snapshot: behind, op: pulling, fetch: { lastSucceededAt: null, failure: null } }),
      unwatch: () => ({}),
      run,
      cancel,
    } });
  const view = slot;
  const pull = await view.findByRole('button', { name: 'Cancel pull' });
  act(() => pull.click());
  await waitFor(() => expect(view.getByRole('button', { name: /^Pull 2 commits/ })).toBeTruthy());
  act(() => view.getByRole('button', { name: /^Pull 2 commits/ }).click());
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(run.mock.calls.filter(([input]) => input.origin === 'user')).toHaveLength(0);
});

it('moves focus to the next row when the focused row disappears, so the row keys keep working', async () => {
  const two: Repo = { ...repo, changes: [...repo.changes, { path: 'NOTES.md', origPath: null, area: 'unstaged', code: 'M', added: 1, removed: 0 }] };
  const threadId = crypto.randomUUID();
  slot = renderSlot<Parameters<typeof GitPopover>[0], Pick<typeof rpcContract, 'watch' | 'unwatch' | 'run'>>({ component: GitPopover },
    { threadId, anchor: null, instant: true, onClose: () => {} },
    { rpc: {
      watch: () => ({ root, selected: false, snapshot: two, op: null, fetch: { lastSucceededAt: null, failure: null } }),
      unwatch: () => ({}),
      run: () => ({ op: null }),
    } });
  const view = slot;
  await waitFor(() => expect(row(view)).toBeTruthy());
  act(() => row(view).focus());
  act(() => receiveSnapshot({ threadIds: [threadId], root, snapshot: { ...two, changes: two.changes.slice(1) } }));
  await waitFor(() => expect(view.baseElement.ownerDocument.activeElement?.getAttribute('data-file-path')).toBe('NOTES.md'));
});

it('ignores the second click of a double-click on an idle action, so a push that just started is not cancelled', async () => {
  const threadId = crypto.randomUUID();
  const ahead = { ...repo, branch: { ...repo.branch, ahead: 2 } };
  const pushing: OpState = { id: 'op_push', request: { kind: 'push' }, origin: 'user', startedAt: 1, status: 'running', progress: null };
  const run = vi.fn(({ origin }: { origin: 'user' | 'auto' }) => ({ op: origin === 'user' ? pushing : null }));
  const cancel = vi.fn(() => ({}));
  slot = renderSlot<Parameters<typeof GitPopover>[0], Pick<typeof rpcContract, 'watch' | 'unwatch' | 'run' | 'cancel'>>({ component: GitPopover },
    { threadId, anchor: null, instant: true, onClose: () => {} },
    { rpc: {
      watch: () => ({ root, selected: false, snapshot: ahead, op: null, fetch: { lastSucceededAt: null, failure: null } }),
      unwatch: () => ({}),
      run,
      cancel,
    } });
  const view = slot;
  const push = await view.findByRole('button', { name: /^Push 2 commits/ });
  act(() => push.click());
  await waitFor(() => expect(run.mock.calls.filter(([input]) => input.origin === 'user')).toHaveLength(1));
  // The server's reply lands inside the double-click: the button now offers Cancel push.
  const second = await view.findByRole('button', { name: 'Cancel push' });
  act(() => second.click());
  expect(cancel).not.toHaveBeenCalled();
});

/** A pop-up with its commit form open on a kept draft. */
async function composer(generateMessage: () => Promise<{ message: string }> = () => new Promise(() => {})) {
  const threadId = crypto.randomUUID();
  localStorage.setItem('git-glance:commit:example', 'Fix the regional table');
  slot = renderSlot<Parameters<typeof GitPopover>[0], Pick<typeof rpcContract, 'watch' | 'unwatch' | 'run' | 'review' | 'generateMessage' | 'cancelMessage'>>({ component: GitPopover },
    { threadId, anchor: null, instant: true, onClose: () => {} },
    { rpc: {
      watch: () => ({ root, selected: false, snapshot: repo, op: null, fetch: { lastSucceededAt: null, failure: null } }),
      unwatch: () => ({}),
      run: () => ({ op: null }),
      review: () => review,
      generateMessage,
      cancelMessage: () => ({}),
    } });
  const view = slot;
  await waitFor(() => expect(row(view)).toBeTruthy());
  key(row(view), 'c');
  const textarea = await view.findByRole('textbox', { name: /Commit subject/ }) as HTMLTextAreaElement;
  await waitFor(() => expect(view.baseElement.ownerDocument.activeElement).toBe(textarea));
  return { view, threadId, textarea };
}

it('keeps the caret where the user left it when an operation starts and ends while the commit form is open', async () => {
  const { view, threadId, textarea } = await composer();
  expect(textarea.selectionStart).toBe(textarea.value.length);
  act(() => textarea.setSelectionRange(4, 4));
  act(() => receiveOp({ threadIds: [threadId], root, op: fetching, fetch: { lastSucceededAt: null, failure: null } }));
  await waitFor(() => expect(view.baseElement.ownerDocument.activeElement).not.toBe(textarea));
  act(() => receiveOp({ threadIds: [threadId], root, op: { ...fetching, status: 'succeeded', summary: 'Fetched', finishedAt: 2 }, fetch: { lastSucceededAt: 2, failure: null } }));
  await waitFor(() => expect(view.baseElement.ownerDocument.activeElement).toBe(textarea));
  expect(textarea.selectionStart).toBe(4);
});

it('returns focus to the message when a generation is cancelled, so typed text never reaches row shortcuts', async () => {
  const { view, textarea } = await composer();
  act(() => view.getByRole('button', { name: 'Generate message' }).click());
  const cancel = await view.findByRole('button', { name: 'Cancel generation' });
  act(() => cancel.focus());
  act(() => cancel.click());
  await waitFor(() => expect(view.baseElement.ownerDocument.activeElement).toBe(textarea));
});

const folderRpc = {
  folders: () => ({ root, base: root, home: '/home/example', parent: '/trees', dotfiles: false, path: '.', repository: true, repoKind: 'repo' as const, folders: [], worktrees: [] }),
  repositories: () => ({ repositories: [], truncated: false }),
  recentPicks: () => ({ picks: [], host: [] }),
};

/** A pop-up on one snapshot, recording requests, closes and lazygit opens. */
async function showing(snapshot: Repo, { fetched = null, threadId = crypto.randomUUID(), connection = 'connected', blocked = null, op = null }: {
  fetched?: number | null; threadId?: string; connection?: 'connected' | 'reconnecting'; blocked?: string | null; op?: OpState | null;
} = {}) {
  const run = vi.fn((_input: { request: OpRequest; origin: 'user' | 'auto' }) => ({ op: null }));
  const onClose = vi.fn();
  const watch = vi.fn(() => ({ root, selected: false, snapshot, op, fetch: { lastSucceededAt: fetched, failure: null } }));
  const diff = vi.fn(() => ({ patch: '', truncated: false }));
  const lazygit = vi.fn((_event: Event) => { expect(onClose).toHaveBeenCalledTimes(1); });
  window.addEventListener('lazygit:open', lazygit);
  onTestFinished(() => window.removeEventListener('lazygit:open', lazygit));
  slot = renderSlot<Parameters<typeof GitPopover>[0], Pick<typeof rpcContract, 'watch' | 'unwatch' | 'run' | 'review' | 'diff' | 'folders' | 'repositories' | 'recentPicks'>>({ component: GitPopover },
    { threadId, anchor: null, instant: true, onClose },
    { realtimeConnectionState: connection, rpc: { watch, unwatch: () => ({}), run, review: () => ({ ...review, blocked }), diff, ...folderRpc } });
  const view = slot;
  await view.findByRole('button', { name: /^Fetch from the remote/ });
  const sent = () => run.mock.calls.filter(([input]) => input.origin === 'user').map(([input]) => input.request.kind);
  return { view, threadId, onClose, lazygit, sent, watch, diff };
}
const diverged: Repo = { ...repo, branch: { ...repo.branch, ahead: 2, behind: 1 } };

it('offers lazygit, not Push, on a diverged branch, and keeps Fetch', async () => {
  const { view, threadId, onClose, lazygit, sent } = await showing(diverged);
  const pull = view.getByRole('button', { name: /^Pull 1:.*diverged/ }) as HTMLButtonElement;
  const push = view.getByRole('button', { name: /^Push 2:.*diverged/ }) as HTMLButtonElement;
  expect(pull.disabled).toBe(true);
  expect(push.disabled).toBe(true);
  expect(push.title).toMatch(/diverged/);
  key(row(view), 'P');
  key(row(view), 'p');
  expect(sent()).toEqual([]);
  key(row(view), 'f');
  expect(sent()).toEqual(['fetch']);

  act(() => view.getByRole('button', { name: 'Open lazygit' }).click());
  expect(onClose).toHaveBeenCalledTimes(1);
  expect((lazygit.mock.calls[0]![0] as CustomEvent).detail).toEqual({ threadId, cwd: root });
});

it('still pushes a branch that is only ahead, with no lazygit prompt', async () => {
  const { view, sent } = await showing({ ...repo, branch: { ...repo.branch, ahead: 2 } });
  expect(view.queryByRole('button', { name: 'Open lazygit' })).toBeNull();
  key(row(view), 'P');
  expect(sent()).toEqual(['push']);
});

it('says a branch diverged without offering lazygit where no thread can open it', async () => {
  const { view } = await showing(diverged, { threadId: 'project:example' });
  expect(view.getByText('Diverged')).toBeTruthy();
  expect(view.queryByRole('button', { name: 'Open lazygit' })).toBeNull();
});

const staged: Repo = { ...repo, changes: [
  { path: 'a.ts', origPath: null, area: 'staged', code: 'M', added: 1, removed: 0 },
  { path: 'b.ts', origPath: null, area: 'staged', code: 'M', added: 2, removed: 1 },
  ...repo.changes,
] };

it('keeps the path in the repository tooltip, and leaves the header free of facts shown elsewhere', async () => {
  const { view } = await showing({ ...repo, stashes: [{ sha: 'f'.repeat(40), index: 0, subject: 'On main: wip', time: 1 }] });
  expect(view.getByRole('button', { name: 'example' }).title).toContain(root);
  expect(view.queryByText(root)).toBeNull();
  expect(view.queryByText('abcdef1')).toBeNull();
  expect(view.queryByText('1 stash')).toBeNull();
  expect(view.getByRole('button', { name: /^Stashes/ })).toBeTruthy();
});

it('names the upstream only when it is not the branch of the same name', async () => {
  const { view, threadId } = await showing(repo);
  expect(view.queryByText('origin/main')).toBeNull();
  act(() => receiveSnapshot({ threadIds: [threadId], root, snapshot: { ...repo, branch: { ...repo.branch, upstream: 'origin/trunk' } } }));
  await view.findByText('origin/trunk');
});

it('puts the last remote check in the Fetch tooltip, and says so inline only when there was none', async () => {
  const { view, threadId } = await showing(repo);
  expect(view.getByText('Remote not checked')).toBeTruthy();
  act(() => receiveOp({ threadIds: [threadId], root, op: { ...fetching, status: 'succeeded', summary: 'Fetched', finishedAt: 2 }, fetch: { lastSucceededAt: Date.now() - 180_000, failure: null } }));
  await waitFor(() => expect(view.queryByText('Remote not checked')).toBeNull());
  expect(view.getByRole('button', { name: 'Fetch from the remote (f)' }).title).toContain('Remote checked 3m ago');
  expect(view.queryByText(/Remote checked/)).toBeNull();
});

it('has a footer message only while the status is out of date or reconnecting', async () => {
  const { view, watch } = await showing(repo);
  expect(view.getByRole('status').textContent).toBe('');
  expect(view.queryByText('Watching files')).toBeNull();
  watch.mockImplementation(() => { throw new Error('Host offline'); });
  key(row(view), 'R');
  await waitFor(() => expect(view.getByRole('status').textContent).toBe('Out of date: Host offline'));
});

it('says it is reconnecting while the connection is down', async () => {
  const { view } = await showing(repo, { connection: 'reconnecting' });
  expect(view.getByRole('status').textContent).toBe('Reconnecting…');
});

it('counts the staged files on the commit button, and stays quiet when nothing is staged', async () => {
  const { view, threadId } = await showing(staged);
  expect(view.getByRole('button', { name: 'Commit 2 staged files' }).className).toBe('gg-primary');
  act(() => receiveSnapshot({ threadIds: [threadId], root, snapshot: repo }));
  const quiet = await view.findByRole('button', { name: 'Commit staged changes' });
  expect(quiet.className).toBe('gg-ghost');
});

it('gives no staged count when the file list was cut short inside the staged files', async () => {
  const { view } = await showing({ ...staged, changes: staged.changes.slice(0, 2), hidden: 5 });
  expect(view.getByRole('button', { name: 'Commit staged files' })).toBeTruthy();
});

it('reduces the commit form to a message, a scope line, Commit and Generate', async () => {
  const { view } = await showing(staged);
  key(row(view), 'c');
  await view.findByText('1 staged file · edits outside the index stay out');
  const form = view.getByRole('form', { name: 'Commit staged changes' });
  expect(Array.from(form.querySelectorAll('button'), button => button.textContent)).toEqual(['Commit', 'Generate message']);
  const toggle = view.getByRole('button', { name: 'Commit 2 staged files' });
  act(() => toggle.click());
  expect(view.queryByRole('form')).toBeNull();
});

it('offers another index review when a commit is blocked', async () => {
  const { view } = await showing(repo, { blocked: 'No staged changes.' });
  key(row(view), 'c');
  await view.findByText('No staged changes.');
  expect(view.getByRole('button', { name: 'Review index again' })).toBeTruthy();
  expect(view.queryByText(/stay out/)).toBeNull();
});

it('asks for another review when staged files change under an open form, and keeps focus in the form', async () => {
  const { view, threadId } = await showing(staged);
  key(row(view), 'c');
  const textarea = await view.findByRole('textbox', { name: /Commit subject/ });
  await waitFor(() => expect(view.baseElement.ownerDocument.activeElement).toBe(textarea));
  act(() => receiveSnapshot({ threadIds: [threadId], root, snapshot: { ...staged, changes: staged.changes.slice(1) } }));
  const again = await view.findByRole('button', { name: 'Review index again' });
  act(() => again.focus());
  act(() => again.click());
  await waitFor(() => expect(view.queryByRole('button', { name: 'Review index again' })).toBeNull());
  await waitFor(() => expect(view.baseElement.ownerDocument.activeElement).toBe(view.getByRole('textbox', { name: /Commit subject/ })));
});

it('opens a file preview on its first change, however much context git sends', async () => {
  const { view, diff } = await showing(repo);
  const lines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => ` line ${from + i}\n`).join('');
  diff.mockReturnValue({ patch: `--- a/README.md\n+++ b/README.md\n@@ -1,20 +1,21 @@\n${lines(1, 20)}+needle\n`, truncated: false });
  act(() => row(view).click());
  await waitFor(() => expect(view.baseElement.querySelector('.gg-diff')?.textContent).toContain('needle'));
  expect(view.baseElement.querySelector('.gg-diff')!.textContent).toContain('line 18');
  expect(view.baseElement.querySelector('.gg-diff')!.textContent).not.toContain('line 17');
});

it('sends a rejected push to lazygit, since Pull cannot take the remote commits either', async () => {
  const { view, threadId } = await showing({ ...repo, branch: { ...repo.branch, ahead: 1 } });
  act(() => receiveOp({ threadIds: [threadId], root, op: { ...fetching, request: { kind: 'push' }, origin: 'user', status: 'failed', finishedAt: 2, failure: { reason: 'rejected', message: '! [rejected]' } }, fetch: { lastSucceededAt: 1, failure: null } }));
  await view.findByText(/Fetch, then rebase or merge in lazygit/);
});

/** Escape as the browser delivers it: a key press on the focused element, then the dialog's cancel unless that was handled. */
const escape = (view: RenderedSlot) => act(() => {
  const press = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  if (view.baseElement.ownerDocument.activeElement!.dispatchEvent(press)) backGesture(view);
});
/** A phone's back gesture cancels the dialog with no key press. */
const backGesture = (view: RenderedSlot) => view.getByRole('dialog', { name: 'Git status' }).dispatchEvent(new Event('cancel', { cancelable: true }));
const press = (target: HTMLElement) => act(() => { target.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })); target.click(); });

it('closes the commit form before the pop-up on Escape, wherever focus is', async () => {
  for (const from of ['toggle', 'row']) {
    const { view, onClose } = await showing(staged);
    key(row(view), 'c');
    await view.findByRole('form', { name: 'Commit staged changes' });
    const toggle = view.getByRole('button', { name: 'Commit 2 staged files' });
    act(() => (from === 'toggle' ? toggle : row(view)).focus());
    escape(view);
    expect(view.queryByRole('form')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    escape(view);
    expect(onClose).toHaveBeenCalledOnce();
    slot?.lifecycle.unmount();
  }
});

/** A pop-up with its branch picker open. */
async function picking() {
  const threadId = crypto.randomUUID();
  const onClose = vi.fn();
  const branch: Branch = { name: 'main', kind: 'local', current: true, upstream: null, ahead: 0, behind: 0, gone: false, time: 1, subject: 'Example' };
  slot = renderSlot<Parameters<typeof GitPopover>[0], Pick<typeof rpcContract, 'watch' | 'unwatch' | 'run' | 'branches'>>({ component: GitPopover },
    { threadId, anchor: null, instant: true, onClose },
    { rpc: {
      watch: () => ({ root, selected: false, snapshot: repo, op: null, fetch: { lastSucceededAt: null, failure: null } }),
      unwatch: () => ({}),
      run: () => ({ op: null }),
      branches: () => [branch, { ...branch, name: 'next', current: false }],
    } });
  const view = slot;
  await waitFor(() => expect(row(view)).toBeTruthy());
  const trigger = view.getByRole('button', { name: 'main' });
  act(() => trigger.click());
  await view.findByRole('option', { name: /next/ });
  return { view, onClose, trigger, open: () => view.queryByRole('dialog', { name: 'Switch branch' }) !== null };
}

it('closes the branch picker, not the pop-up, on Escape and returns focus to the branch', async () => {
  for (const leave of [escape, (view: RenderedSlot) => act(() => { backGesture(view); })]) {
    const { view, onClose, trigger, open } = await picking();
    leave(view);
    expect(open()).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    expect(view.baseElement.ownerDocument.activeElement).toBe(trigger);
    slot?.lifecycle.unmount();
  }
});

it('closes the branch picker when the pointer or focus goes elsewhere, and stays closed from its own button', async () => {
  const pressed = await picking();
  press(pressed.view.getByText('changed'));
  expect(pressed.open()).toBe(false);
  slot?.lifecycle.unmount();

  const left = await picking();
  // Options answer to the arrow keys, so Tab leaves the picker rather than walking every branch.
  expect(left.view.getAllByRole('option').every(option => option.tabIndex === -1)).toBe(true);
  act(() => row(left.view).focus());
  expect(left.open()).toBe(false);
  expect(left.view.baseElement.ownerDocument.activeElement).toBe(row(left.view));
  slot?.lifecycle.unmount();

  const toggled = await picking();
  press(toggled.trigger);
  expect(toggled.open()).toBe(false);
});

const commit = { sha: 'c'.repeat(40), parents: [], author: 'Example', time: 0, subject: 'Add a table', refs: [], unpushed: true };

it('updates ages without rendering the whole pop-up every second', async () => {
  vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ['Date', 'setInterval', 'clearInterval'] });
  onTestFinished(() => { vi.useRealTimers(); });
  let renders = 0;
  const threadId = crypto.randomUUID();
  const Counted = (props: Parameters<typeof GitPopover>[0]) =>
    createElement(Profiler, { id: 'pop-up', onRender: () => { renders++; } }, createElement(GitPopover, props));
  slot = renderSlot<Parameters<typeof GitPopover>[0], Pick<typeof rpcContract, 'watch' | 'unwatch' | 'run'>>({ component: Counted },
    { threadId, anchor: null, instant: true, onClose: () => {} },
    { rpc: {
      watch: () => ({ root, selected: false, snapshot: { ...repo, commits: [{ ...commit, time: 1_800_000_000 - 3600 }] }, op: null, fetch: { lastSucceededAt: 1_800_000_000_000, failure: null } }),
      unwatch: () => ({}),
      run: () => ({ op: null }),
    } });
  const view = slot;
  await view.findByText('1h');
  // Lets the opening fetch settle, inside the first minute after a remote check.
  await act(async () => { vi.advanceTimersByTime(10_000); });
  renders = 0;
  act(() => { vi.advanceTimersByTime(20_000); });
  expect(renders).toBe(0);
  // An hour on, the next tick shows it.
  vi.setSystemTime(Date.now() + 3_600_000);
  act(() => { vi.advanceTimersByTime(1000); });
  expect(view.getByText('2h')).toBeTruthy();
});

const pushed = (finishedAt: number): OpState => ({ ...fetching, id: 'op_pushed', request: { kind: 'push' }, origin: 'user', status: 'succeeded', summary: 'Pushed 2 commits', finishedAt });

it('shows a finished action for a few seconds, whatever the clock on the host says', async () => {
  for (const skew of [-3_600_000, 0, 3_600_000]) {
    const { view, threadId } = await showing(repo);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => { vi.useRealTimers(); });
    act(() => receiveOp({ threadIds: [threadId], root, op: pushed(Date.now() + skew), fetch: { lastSucceededAt: null, failure: null } }));
    const banner = view.getByText('Pushed 2 commits').closest<HTMLElement>('[role="status"]')!;
    act(() => { vi.advanceTimersByTime(4900); });
    expect(banner.dataset.leaving).toBeUndefined();
    // An unrelated update does not restart the countdown.
    act(() => receiveSnapshot({ threadIds: [threadId], root, snapshot: { ...repo } }));
    act(() => { vi.advanceTimersByTime(200); });
    expect(banner.dataset.leaving).toBe('true');
    act(() => { vi.advanceTimersByTime(1000); });
    expect(view.queryByText('Pushed 2 commits')).toBeNull();
    vi.useRealTimers();
    slot?.lifecycle.unmount();
  }
});

it('does not announce an action that finished before the pop-up opened', async () => {
  const { view } = await showing(repo, { op: pushed(Date.now()) });
  expect(view.queryByText('Pushed 2 commits')).toBeNull();
});

it('sizes the progress bar by width, so its fill is never stretched', async () => {
  const { view, threadId } = await showing(repo);
  act(() => receiveOp({ threadIds: [threadId], root, op: { ...fetching, progress: { phase: 'Receiving objects', percent: 40 } }, fetch: { lastSucceededAt: null, failure: null } }));
  const bar = await view.findByRole('progressbar');
  expect(bar.querySelector('i')!.style.width).toBe('40%');
});

it('prints only the line counts a file has', async () => {
  const { view } = await showing({ ...repo, changes: [
    { path: 'new.ts', origPath: null, area: 'staged', code: 'A', added: 34, removed: 0 },
    { path: 'cut.ts', origPath: null, area: 'staged', code: 'M', added: 0, removed: 7 },
  ] });
  const text = (path: string) => view.baseElement.querySelector(`[data-file-path="${path}"]`)!.textContent;
  expect(text('new.ts')).toBe('Anew.ts+34');
  expect(text('cut.ts')).toBe('Mcut.ts−7');
});

it('names the checked-out branch once, in the header, and keeps other refs on their commits', async () => {
  const { view } = await showing({ ...repo, commits: [{ ...commit, refs: [{ name: 'main', kind: 'head' }, { name: 'origin/main', kind: 'remote' }] }] });
  expect(view.getAllByText('main')).toHaveLength(1);
  expect(view.getByText('origin/main')).toBeTruthy();
});

it('leaves a closed file closed when it is staged, and keeps an open diff open', async () => {
  const moved: Repo = { ...repo, changes: [{ ...repo.changes[0]!, area: 'staged' }] };
  const { view, threadId, diff, sent } = await showing(repo);
  act(() => view.getByRole('button', { name: 'Stage README.md' }).click());
  expect(sent()).toEqual(['stage']);
  act(() => receiveSnapshot({ threadIds: [threadId], root, snapshot: moved }));
  await view.findByRole('button', { name: 'Unstage README.md' });
  expect(row(view).getAttribute('aria-expanded')).toBe('false');
  expect(diff).not.toHaveBeenCalled();

  act(() => row(view).click());
  expect(row(view).getAttribute('aria-expanded')).toBe('true');
  await waitFor(() => expect((view.getByRole('button', { name: 'Unstage README.md' }) as HTMLButtonElement).disabled).toBe(false));
  act(() => view.getByRole('button', { name: 'Unstage README.md' }).click());
  act(() => receiveSnapshot({ threadIds: [threadId], root, snapshot: { ...repo, changes: [...repo.changes] } }));
  await view.findByRole('button', { name: 'Stage README.md' });
  expect(row(view).getAttribute('aria-expanded')).toBe('true');
});

it('goes back to Git status from the folder browser on Escape, without the dialog cancel that Chrome can force', async () => {
  const { view, onClose } = await showing(repo);
  key(row(view), 'o');
  const search = await view.findByRole('textbox', { name: /Find a repository/ });
  const press = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  act(() => { search.dispatchEvent(press); });
  expect(press.defaultPrevented).toBe(true);
  expect(view.queryByRole('region', { name: 'Choose repository' })).toBeNull();
  expect(onClose).not.toHaveBeenCalled();
  await waitFor(() => expect(view.baseElement.ownerDocument.activeElement).toBe(view.getByRole('button', { name: 'example' })));
});

it('has a Close button in the folder browser, with or without a repository to go back to', async () => {
  const browsing = await showing(repo);
  key(row(browsing.view), 'o');
  act(() => browsing.view.getByRole('button', { name: 'Close' }).click());
  expect(browsing.onClose).toHaveBeenCalledOnce();
  slot?.lifecycle.unmount();

  const onClose = vi.fn();
  slot = renderSlot<Parameters<typeof GitPopover>[0], Pick<typeof rpcContract, 'watch' | 'unwatch' | 'folders' | 'repositories' | 'recentPicks'>>({ component: GitPopover },
    { threadId: crypto.randomUUID(), anchor: null, instant: true, onClose },
    { rpc: { watch: () => ({ root, selected: false, snapshot: { kind: 'none' }, op: null, fetch: { lastSucceededAt: null, failure: null } }), unwatch: () => ({}), ...folderRpc } });
  await slot.findByRole('heading', { name: 'No repository here' });
  expect(slot.queryByRole('button', { name: 'Back to Git' })).toBeNull();
  act(() => slot!.getByRole('button', { name: 'Close' }).click());
  expect(onClose).toHaveBeenCalledOnce();
});

it('exposes the branch as a heading around its picker button', async () => {
  const { view } = await showing(repo);
  expect(view.getByRole('heading', { name: 'main' }).contains(view.getByRole('button', { name: 'main' }))).toBe(true);
});

it('keeps an armed discard as short as its label, so the file name beside it stays readable', async () => {
  const { view, sent } = await showing(repo);
  key(row(view), 'd');
  const armed = view.getByRole('button', { name: 'Press again to discard' });
  expect(armed.textContent).toBe('Discard?');
  key(row(view), 'd');
  expect(sent()).toEqual(['discard']);
});

it('counts the refs a narrow commit row leaves out', async () => {
  const refs = [{ name: 'main', kind: 'head' }, { name: 'origin/main', kind: 'remote' }, { name: 'v1', kind: 'tag' }, { name: 'next', kind: 'local' }] as const;
  const { view } = await showing({ ...repo, commits: [{ ...commit, refs: [...refs] }, { ...commit, sha: 'd'.repeat(40), refs: refs.slice(0, 2) }] });
  expect(view.getAllByText(/^\+\d+$/, { selector: '.gg-ref-more' }).map(more => [more.textContent, more.title])).toEqual([['+2', 'v1, next']]);
});

it('keeps the draft when a commit is refused, and sends it only on a deliberate Enter', async () => {
  let attempts = 0;
  const threadId = crypto.randomUUID();
  slot = renderSlot<Parameters<typeof GitPopover>[0], Pick<typeof rpcContract, 'watch' | 'unwatch' | 'run' | 'review' | 'cancelMessage'>>({ component: GitPopover },
    { threadId, anchor: null, instant: true, onClose: () => {} },
    { rpc: {
      watch: () => ({ root, selected: false, snapshot: staged, op: null, fetch: { lastSucceededAt: null, failure: null } }),
      unwatch: () => ({}),
      run: ({ request }) => {
        if (request.kind === 'create-commit' && ++attempts === 1) throw new Error('Host offline');
        return { op: null };
      },
      review: () => review,
      cancelMessage: () => ({}),
    } });
  const view = slot;
  await waitFor(() => expect(row(view)).toBeTruthy());
  key(row(view), 'c');
  const textarea = await view.findByRole('textbox', { name: /Commit subject/ }) as HTMLTextAreaElement;
  await waitFor(() => expect(textarea.disabled).toBe(false));
  act(() => {
    Reflect.set(HTMLTextAreaElement.prototype, 'value', 'Keep this draft', textarea);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const enter = (init: KeyboardEventInit) => act(async () => { textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init })); });
  await enter({ shiftKey: true });
  await enter({ repeat: true });
  await enter({ isComposing: true });
  expect(attempts).toBe(0);

  await enter({});
  await view.findByText(/failed: .*Host offline/);
  expect(textarea.value).toBe('Keep this draft');
  expect(localStorage.getItem('git-glance:commit:example')).toBe('Keep this draft');
  expect(localStorage.getItem('git-glance:commit:example:pending')).toBeNull();
  const submit = view.getByRole('button', { name: 'Commit' }) as HTMLButtonElement;
  expect(submit.disabled).toBe(false);
  await act(async () => { submit.click(); });
  expect(attempts).toBe(2);
  expect(localStorage.getItem('git-glance:commit:example:pending')).not.toBeNull();
});

/** The pop-up beside a Diff Viewer that accepts, or ignores, each request to open. */
function reviewing({ threadId = crypto.randomUUID(), selected = false, snapshot = repo, accepts = true }: { threadId?: string; selected?: boolean; snapshot?: Repo; accepts?: boolean } = {}) {
  const opened = vi.fn<(detail: unknown) => void>(), onClose = vi.fn();
  const listen = (event: Event) => { if (accepts) event.preventDefault(); opened(event instanceof CustomEvent ? event.detail : null); };
  window.addEventListener('diff-viewer:open', listen);
  onTestFinished(() => window.removeEventListener('diff-viewer:open', listen));
  slot = renderSlot<Parameters<typeof GitPopover>[0], Pick<typeof rpcContract, 'watch' | 'unwatch' | 'run' | 'diff' | 'reviewTarget'>>({ component: GitPopover },
    { threadId, anchor: null, instant: true, onClose },
    { rpc: {
      watch: () => ({ root, selected, snapshot, op: null, fetch: { lastSucceededAt: null, failure: null } }),
      unwatch: () => ({}),
      run: () => ({ op: null }),
      diff: () => ({ patch: '', truncated: false }),
      reviewTarget: () => ({ hostId: 'host_example', path: root }),
    } });
  return { view: slot, opened, onClose, threadId, target: { hostId: 'host_example', path: root } };
}

it('opens every uncommitted change in Diff Viewer from the header', async () => {
  const { view, opened, onClose, threadId, target } = reviewing();
  await waitFor(() => expect(row(view)).toBeTruthy());
  act(() => view.getByRole('button', { name: 'Open in Diff Viewer' }).click());
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(opened.mock.calls).toEqual([[{ threadId, target, scope: { kind: 'uncommitted' } }]]);
});

it('opens the last turn in Diff Viewer, even when everything was committed', async () => {
  const { view, opened, onClose, threadId, target } = reviewing({ snapshot: { ...repo, changes: [] } });
  await view.findByText('Working tree clean');
  act(() => view.getByRole('button', { name: 'Last turn' }).click());
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(opened.mock.calls).toEqual([[{ threadId, target, scope: { kind: 'turn' } }]]);
});

it('offers no last turn for another checkout or outside a thread, where none is recorded', async () => {
  const other = reviewing({ selected: true });
  await waitFor(() => expect(row(other.view)).toBeTruthy());
  expect(other.view.queryByRole('button', { name: 'Last turn' })).toBeNull();
  other.view.lifecycle.unmount();
  const project = reviewing({ threadId: `project:${crypto.randomUUID()}` });
  await waitFor(() => expect(row(project.view)).toBeTruthy());
  expect(project.view.queryByRole('button', { name: 'Last turn' })).toBeNull();
});

it('opens Diff Viewer at an open file', async () => {
  const { view, opened, onClose, threadId, target } = reviewing();
  await waitFor(() => expect(row(view)).toBeTruthy());
  expect(view.queryByRole('button', { name: 'Open README.md in Diff Viewer' })).toBeNull();
  act(() => row(view).click());
  act(() => view.getByRole('button', { name: 'Open README.md in Diff Viewer' }).click());
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(opened.mock.calls).toEqual([[{ threadId, target, scope: { kind: 'uncommitted' }, anchor: { file: 'README.md', line: null, text: null } }]]);
});

it('stays open and says so when no Diff Viewer answers', async () => {
  const { view, onClose } = reviewing({ accepts: false });
  await waitFor(() => expect(row(view)).toBeTruthy());
  act(() => view.getByRole('button', { name: 'Last turn' }).click());
  await view.findByText('Diff Viewer is unavailable. Enable it and focus this thread.');
  expect(onClose).not.toHaveBeenCalled();
});
