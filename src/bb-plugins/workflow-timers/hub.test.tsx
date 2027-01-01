// @vitest-environment jsdom
import { act } from 'react';
import type { PluginComposerScope } from '@get-bb/plugin-sdk/app';
import { renderSlot } from '@get-bb/plugin-sdk/testing/app';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { buildTree, type Activity } from './activity';
import { rpcContract } from './contracts';
import { readDismissals, saveDismissals, settleDismissals } from './dismissals';
import { OrchestrationTree } from './tree';
import { ActivityPreview } from './preview';
import { Breadcrumbs, Capsule, Status, Elapsed, duration, useNews } from './capsule';

const key = (key: string) => act(() => {
  document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
});
const click = (element: HTMLElement) => act(() => element.click());
const selected = () => document.querySelector('[aria-selected=true]')?.textContent;
beforeEach(() => {
  // Node 26 defines its own localStorage, undefined without a flag, which hides jsdom's.
  vi.stubGlobal('localStorage', (globalThis as unknown as { jsdom: { window: Window } }).jsdom.window.localStorage);
});
afterEach(() => { vi.useRealTimers(); localStorage.clear(); vi.unstubAllGlobals(); });

/** Stands in for BB's thread change feed. */
function changes() {
  const listeners = new Set<(event: never) => void>();
  return {
    listeners,
    sdk: { subscribe: ({ callback }: { callback: (event: never) => void }) => {
      listeners.add(callback);
      return () => { listeners.delete(callback); };
    } },
    emit: (...kinds: string[]) => act(async () => {
      // SAFETY: the fake sends the same fields BB does. Each subscriber narrows by event name.
      for (const listener of listeners) listener({ type: 'changed', entity: 'thread', id: 'owner', changes: kinds } as never);
    }),
  };
}

test('preview uses the actual modal, keyboard scopes, folds, child navigation and focus return', async () => {
  const view = renderSlot({ component: ActivityPreview }, { initialOpen: false });
  try {
    const trigger = view.getByRole('button', { name: /Open orchestration tree/i });
    trigger.focus();
    click(trigger);
    expect(view.getByRole('dialog')).toBeTruthy();
    expect(view.getAllByRole('treeitem').length).toBeGreaterThan(12);
    key('ArrowLeft');
    expect(selected()).toMatch(/1 approval/);
    expect(selected()).toMatch(/1 quiet/);
    key('ArrowRight');
    key('j');
    const first = selected();
    key('ArrowDown');
    expect(selected()).not.toBe(first);
    key('k');
    expect(selected()).toBe(first);
    key('Tab');
    expect(selected()).toBe(first);
    key(']');

    expect(view.getByRole('button', { name: 'Workflows' }).getAttribute('aria-pressed')).toBe('true');
    key('[');
    expect(view.getByRole('button', { name: 'All' }).getAttribute('aria-pressed')).toBe('true');
    key('!');
    expect(view.getAllByRole('treeitem')).toHaveLength(3);
    click(view.getByRole('treeitem', { name: /failed/i }));
    await act(async () => { view.getByRole('button', { name: 'Fix in this thread' }).click(); });
    expect(view.container.querySelector('textarea')?.value).toContain('diagnostic');
    click(trigger);
    key('Escape');
    expect(document.activeElement).toBe(trigger);
    click(trigger);
    // Past both phases, to the first worker of the open one.
    for (let step = 0; step < 3; step++) key('j');
    key('Enter');
    const nav = view.getByRole('navigation');
    const text = nav.textContent;
    click(view.getByRole('button', { name: 'Next worker' }));
    expect(nav.textContent).not.toBe(text);
  } finally { view.unmount(); }
});

test('count drops wait for busy and idle deadlines, new work cancels the drop, alerts are immediate', () => {
  vi.useFakeTimers();
  const render = (running: number, busy = true) => <Capsule counts={{ running, workflows: 1, approvals: running, failed: 0, questions: 0, requests: 0, stalled: 0, quiet: 0 }} busy={busy} open={false} onOpen={() => {}} />;
  const view = renderSlot({ component: Capsule }, render(4).props);
  try {
    const change = (n: number, busy = true) => view.rerender(render(n, busy));
    const advance = (n: number) => act(() => { vi.advanceTimersByTime(n); });
    change(2);
    advance(999);
    expect(view.container.textContent).toMatch(/4 running.*2 approvals/);
    advance(1);
    expect(view.container.textContent).toContain('2 running');
    change(0, false);
    advance(340);
    change(3);
    advance(10);
    expect(view.container.textContent).toContain('3 running');
    change(0, false);
    advance(350);
    expect(view.container.textContent).not.toContain('running');
  } finally { view.unmount(); }
});

test('counts held for other threads never pass as work in this one', () => {
  vi.useFakeTimers();
  const none = { running: 0, workflows: 0, approvals: 0, failed: 0, questions: 0, requests: 0, stalled: 0, quiet: 0 };
  const props = { busy: true, open: false, onOpen: () => {} };
  const view = renderSlot({ component: Capsule }, { ...props, place: 'elsewhere' as const, counts: { ...none, running: 4, workflows: 2 } });
  try {
    const capsule = view.getByRole('button');
    expect(capsule.textContent).toContain('4 running');
    view.rerender(<Capsule {...props} place="here" counts={{ ...none, questions: 1 }} />);
    expect(capsule.textContent).toBe('1 question');
    // The same button stays, so focus can return to it when the tree closes.
    expect(view.getByRole('button')).toBe(capsule);
  } finally { view.unmount(); }
});

test('status settles after 250ms with a 500ms dwell and bypasses both for approvals', () => {
  vi.useFakeTimers();
  const view = renderSlot({ component: Status }, { value: 'running' as const });
  try {
    view.rerender(<Status value="quiet" />);
    act(() => { vi.advanceTimersByTime(499); });
    expect(view.container.textContent).toMatch(/running/i);
    act(() => { vi.advanceTimersByTime(1); });
    expect(view.container.textContent).toMatch(/quiet/i);
    view.rerender(<Status value="approval" />);
    expect(view.container.textContent).toMatch(/approval/i);
  } finally { view.unmount(); }
});

test('only visible live clocks run a one second interval and release it on unmount', () => {
  vi.useFakeTimers();
  let setVisible: (visible: boolean) => void = () => { throw new Error('No observer'); };
  vi.stubGlobal('IntersectionObserver', class {
    constructor(listener: (entries: { isIntersecting: boolean }[]) => void) {
      setVisible = visible => listener([{ isIntersecting: visible }]);
    }
    observe() {}
    disconnect() {}
  });
  const view = renderSlot({ component: Elapsed }, { start: Date.now() - 23000, end: null });
  const before = vi.getTimerCount();
  act(() => { setVisible(true); vi.advanceTimersByTime(1000); });
  expect(view.container.textContent).toBe('24s');
  expect(vi.getTimerCount()).toBe(before + 1);
  act(() => { setVisible(false); });
  expect(vi.getTimerCount()).toBe(before);
  act(() => { setVisible(true); });
  view.unmount();
  expect(vi.getTimerCount()).toBe(before);
});

test('BB composer and overlay slots share activity and append a repair without sending the draft', async () => {
  const { loadPluginApp } = await import('@get-bb/plugin-sdk/testing/app');
  const app = await loadPluginApp(() => import('./app'));
  const banner = app.composerCustomizations[0]?.banners?.[0];
  if (!banner) throw new Error('Missing composer banner');
  const composer = { scope: { kind: 'thread' as const, threadId: 'owner', projectId: 'atlas', environmentId: null }, text: 'Keep me' };
  const failed = {
    id: 'release', parentId: null, threadId: 'owner', kind: 'workflow', title: 'Release',
    state: 'failed', start: 0, end: 1000, last: null, error: 'Bad output', approvals: 0, questions: 0, requests: 0, runId: null, projectId: null, projectName: null,
  };
  const overlay = renderSlot(app.appOverlays[0], {}, { composer, sdk: changes().sdk, rpc: {
    activeWorkflowThreads: () => ({ threadIds: [] }),
    activity: () => ({ items: [failed], partial: false }),
  } });
  const dock = renderSlot(banner, {}, { composer });
  try {
    const trigger = await dock.findByRole('button', { name: /1 failed/ });
    click(trigger);
    await act(async () => { overlay.getByRole('button', { name: 'Fix in this thread' }).click(); });
    expect(overlay.composer.text).toMatch(/^Keep me\n\nInvestigate.*[\s\S]*Bad output/);
    expect(overlay.composer.submits).toHaveLength(0);
    expect(overlay.queryByRole('dialog')).toBeNull();
    click(trigger);
    key('Enter');
    expect(overlay.navigateCalls[0]).toMatchObject({ threadId: 'owner' });
  } finally { dock.unmount(); overlay.unmount(); }
});

test('repair copies with feedback when the originating composer closes', async () => {
  const { ActivityHub, openTree } = await import('./hub');
  const failure = {
    id: 'check', parentId: null, threadId: null, kind: 'automation', title: 'Link check',
    state: 'failed', start: 0, end: 1000, last: null, error: 'Broken link', approvals: 0, questions: 0, requests: 0, runId: null, projectId: null, projectName: null,
  };
  const view = renderSlot({ component: ActivityHub }, {}, {
    sdk: changes().sdk, rpc: { activity: () => ({ items: [failure], partial: false }) },
    experimental_copyToClipboard: async () => true,
  });
  try {
    act(() => openTree());
    const button = await view.findByRole('button', { name: 'Copy repair prompt' });
    await act(async () => { button.click(); });
    expect(view.experimental_clipboardWrites[0].text).toContain('Broken link');
    expect(view.getByRole('status').textContent).toBe('Repair prompt copied');
    expect(view.composer.text).toBe('');
  } finally { view.unmount(); }
});

test('folded approval link reveals the affected worker without losing its ancestors', () => {
  const view = renderSlot({ component: ActivityPreview }, {});
  try {
    key('ArrowLeft');
    click(view.getByRole('button', { name: /Reveal Publish preview/ }));
    expect(selected()).toContain('Publish preview');
    expect(view.getAllByRole('treeitem').length).toBeGreaterThan(12);
  } finally { view.unmount(); }
});

test('attention lists every flagged worker once, using the same terms as the filters', () => {
  const view = renderSlot({ component: ActivityPreview }, {});
  try {
    expect(view.getAllByRole('treeitem')[0].textContent).toContain('Nightly link check');
    expect(selected()).toContain('Prepare the release');
    const lines = view.getByRole('list', { name: 'Needs attention' }).textContent;
    expect(lines).toMatch(/Publish previewapproval.*Run browser testsquiet/);
    expect(view.getByRole('region', { name: 'Selected activity' }).textContent).not.toContain('blocked');
    expect(view.queryByRole('group', { name: 'Filter by status' })).toBeNull();
    key('!');
    const quiet = view.getByRole('button', { name: '1 quiet' });
    click(quiet);
    expect(view.getAllByRole('treeitem')).toHaveLength(1);
    expect(selected()).toContain('Run browser tests');
    expect(quiet.getAttribute('aria-pressed')).toBe('true');
    click(quiet);
    expect(view.getAllByRole('treeitem')).toHaveLength(3);
    key('!');
    expect(view.getAllByRole('treeitem').length).toBeGreaterThan(12);
  } finally { view.unmount(); }
});

test('a pending approval leads the actions and opens the waiting worker, not the selected workflow', () => {
  const release: Activity = {
    id: 'release', parentId: null, threadId: 'owner', kind: 'workflow', title: 'Release',
    state: 'running', start: 0, end: null, last: null, error: null, approvals: 0, questions: 0, requests: 0, runId: null, projectId: null, projectName: null,
  };
  const worker: Activity = { ...release, id: 'publish', parentId: 'release', threadId: 'publisher', kind: 'worker', title: 'Publish', approvals: 1 };
  const go = vi.fn();
  const view = renderSlot({ component: OrchestrationTree }, {
    tree: buildTree([release, worker], 0), go, fix: vi.fn(), close: () => {},
  });
  try {
    const actions = Array.from(view.container.querySelectorAll('.wt-actions button')).map(button => button.textContent);
    expect(actions).toEqual(['Review approval', 'Open workflow']);
    click(view.getByRole('button', { name: 'Review approval' }));
    click(view.getByRole('button', { name: 'Open workflow' }));
    expect(go.mock.calls).toEqual([['publisher'], ['owner']]);
  } finally { view.unmount(); }
});

test('refresh never redirects Enter or fix after a row disappears, including the initial selection', () => {
  const failure: Activity = {
    id: 'first', parentId: null, threadId: 'owner', kind: 'workflow', title: 'Release',
    state: 'failed', start: 0, end: 1000, last: null, error: 'Bad output', approvals: 0, questions: 0, requests: 0, runId: null, projectId: null, projectName: null,
  };
  const second = { ...failure, id: 'second', title: 'Review' };
  const go = vi.fn();
  const fix = vi.fn();
  const props = { tree: buildTree([failure, second], 0), go, fix, close: () => {} };
  const view = renderSlot({ component: OrchestrationTree }, props);
  try {
    expect(selected()).toContain('Release');
    view.rerender(<OrchestrationTree {...props} tree={buildTree([second], 0)} />);
    key('Enter');
    key('f');
    expect(go).not.toHaveBeenCalled();
    expect(fix).not.toHaveBeenCalled();
    key('j');
    expect(selected()).toContain('Review');
    const output = view.container.querySelector('pre');
    expect(output?.tabIndex).toBe(0);
    output?.focus();
    key('ArrowUp');
    expect(document.activeElement).toBe(output);
  } finally { view.unmount(); }
});

test('closed idle hub slows down, opening refreshes immediately and new approvals remain reachable from the modal', async () => {
  const { ActivityHub, openTree } = await import('./hub');
  vi.useFakeTimers();
  let reads = 0;
  const approval: Activity = {
    id: 'review', threadId: 'review', parentId: null, kind: 'thread', title: 'Review', state: 'running',
    approvals: 1, questions: 0, requests: 0, runId: null, projectId: null, projectName: null, start: 0, end: null, error: null, last: null,
  };
  const view = renderSlot({ component: ActivityHub }, {}, {
    sdk: changes().sdk, rpc: { activity: () => ({ items: ++reads >= 4 ? [approval] : [], partial: false }) },
  });
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  try {
    await advance(10000);
    expect(reads).toBe(1);
    await advance(20000);
    expect(reads).toBe(2);
    await act(async () => { openTree(); });
    expect(reads).toBe(3);
    await advance(5000);
    key('!');
    expect(selected()).toContain('Review');
    key('Enter');
    expect(view.navigateCalls[0]).toMatchObject({ threadId: 'review' });
  } finally { view.unmount(); }
});

const base: Activity = {
  id: 'release', parentId: null, threadId: 'owner', kind: 'workflow', title: 'Release',
  state: 'running', start: 0, end: null, last: null, error: null, approvals: 0, questions: 0, requests: 0, runId: null, projectId: null, projectName: null,
};
const worker = (id: string, change: Partial<Activity> = {}): Activity =>
  ({ ...base, id, parentId: 'release', threadId: id, kind: 'worker', title: id, ...change });
function renderTree(items: Activity[], now = 0) {
  const props = { go: vi.fn(), fix: vi.fn(), close: vi.fn() };
  const view = renderSlot({ component: OrchestrationTree }, { ...props, tree: buildTree(items, now) });
  return { ...props, view, refresh: (next: Activity[]) => view.rerender(<OrchestrationTree {...props} tree={buildTree(next, now)} />) };
}
// React tracks the value property, so the change has to go through the native setter.
const type = (input: HTMLElement, text: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, text);
  input.dispatchEvent(new Event('input', { bubbles: true }));
});
const titles = () => Array.from(document.querySelectorAll('.wt-row .wt-title')).map(title => title.textContent);

test('status filters match the status itself, not words in a title, and count the rows they show', () => {
  const { view } = renderTree([{ ...base, state: 'failed' }, worker('Retry failed release', { approvals: 1 }), worker('Bundle', { state: 'failed' })]);
  try {
    key('!');
    click(view.getByRole('button', { name: '2 failed' }));
    expect(titles()).toEqual(['Release', 'Bundle']);
    expect(view.getAllByRole('treeitem')[1].textContent).toContain('Bundle Release');
  } finally { view.unmount(); }
});

test('a worker with both request types shows the one being filtered and offers the matching action', () => {
  const { view } = renderTree([base, worker('Publish', { approvals: 1, questions: 1 })]);
  try {
    expect(view.getByRole('button', { name: 'Review requests' })).toBeTruthy();
    key('!');
    click(view.getByRole('button', { name: '1 question' }));
    expect(selected()).toContain('question');
    expect(view.getByRole('button', { name: 'Answer question' })).toBeTruthy();
    click(view.getByRole('button', { name: '1 approval' }));
    expect(selected()).toContain('approval');
    expect(view.getByRole('button', { name: 'Review approval' })).toBeTruthy();
  } finally { view.unmount(); }
});

test('a newer request never takes over the named review target', () => {
  const late = worker('Sign', { approvals: 1 });
  const { view, refresh, go } = renderTree([base, { ...late, approvals: 0 }, worker('Publish', { approvals: 1 })]);
  try {
    expect(view.getByText(/Waiting in/).textContent).toBe('Waiting in Publish');
    refresh([base, late, worker('Publish', { approvals: 1 })]);
    click(view.getByRole('button', { name: 'Review approval' }));
    expect(go).toHaveBeenCalledWith('Publish');
  } finally { view.unmount(); }
});

test('folding keeps the status of the branch and lists buried alerts by urgency', () => {
  const { view } = renderTree([base, worker('Publish', { approvals: 1, last: 600_000 }), worker('Check', { last: 0 }), worker('Lint', { last: 400_000 })], 660_000);
  try {
    expect(view.getAllByRole('treeitem')[2].textContent).toContain('stalled 11m');
    key('ArrowLeft');
    const row = view.getByRole('treeitem');
    expect(row.querySelector('.wt-dot')?.getAttribute('data-status')).toBe('running');
    expect(Array.from(row.querySelectorAll('.wt-rollup [data-status]')).map(part => [part.getAttribute('data-status'), part.textContent]))
      .toEqual([['approval', '1 approval'], ['stalled', '1 stalled'], ['quiet', '1 quiet']]);
  } finally { view.unmount(); }
});

test('search announces its matches, and the first Down lands on the match it selected', () => {
  const { view } = renderTree([base, worker('Check types'), worker('Check links')]);
  try {
    key('/');
    const input = view.getByRole('searchbox');
    expect(document.activeElement).toBe(input);
    type(input, 'check');
    expect(view.getByText('2 matches. First: Check types')).toBeTruthy();
    key('ArrowDown');
    expect(document.activeElement).toBe(view.getByRole('tree'));
    expect(selected()).toContain('Check types');
    key('ArrowDown');
    expect(selected()).toContain('Check links');
  } finally { view.unmount(); }
});

test('arrows leave a focused action alone, and rows report their place among siblings', () => {
  const { view } = renderTree([base, worker('Build'), worker('Publish', { approvals: 1 })]);
  try {
    const action = view.getByRole('button', { name: 'Review approval' });
    action.focus();
    key('ArrowDown');
    expect(document.activeElement).toBe(action);
    expect(selected()).toContain('Release');
    expect(view.getAllByRole('treeitem').map(row => [row.getAttribute('aria-posinset'), row.getAttribute('aria-setsize')]))
      .toEqual([['1', '1'], ['1', '2'], ['2', '2']]);
  } finally { view.unmount(); }
});

test('the capsule stays for stalled work and for quiet work with nothing else to show', () => {
  const none = { running: 0, workflows: 0, approvals: 0, failed: 0, questions: 0, requests: 0, stalled: 0, quiet: 0 };
  const render = (counts: Partial<typeof none>) => <Capsule counts={{ ...none, ...counts }} busy={false} open={false} onOpen={() => {}} />;
  const view = renderSlot({ component: Capsule }, render({ stalled: 1, quiet: 2 }).props);
  try {
    expect(view.getByRole('button').textContent).toBe('1 stalled');
    view.rerender(render({ quiet: 2 }));
    expect(view.getByRole('button').textContent).toBe('2 quiet');
    view.rerender(render({}));
    expect(view.queryByRole('button')).toBeNull();
  } finally { view.unmount(); }
});

test('news names each rise in waiting work once and stays silent for the first load', () => {
  const counts = { approvals: 1, questions: 0, requests: 0, failed: 0, stalled: 0 };
  function News({ ready, ...alerts }: typeof counts & { ready: boolean }) { return <p>{useNews(alerts, ready)}</p>; }
  const view = renderSlot({ component: News }, { ...counts, approvals: 0, ready: false });
  try {
    const text = () => view.container.textContent;
    view.rerender(<News {...counts} ready />);
    expect(text()).toBe('');
    view.rerender(<News {...counts} approvals={2} failed={1} ready />);
    expect(text()).toBe('Needs attention: 2 approvals, 1 failed');
    view.rerender(<News {...counts} failed={1} ready />);
    expect(text()).toBe('');
  } finally { view.unmount(); }
});

test('durations separate their units and roll over to hours', () => {
  expect([24_000, 64_000, 1_482_000, 7_500_000].map(duration)).toEqual(['24s', '1m 04s', '24m 42s', '2h 05m']);
});

test('the inspector ranks attention by urgency while the tree keeps the order of the run', () => {
  const { view } = renderTree([base, worker('Lint', { last: 400_000 }), worker('Check', { last: 0 }), worker('Bundle', { state: 'failed' }),
    worker('Publish', { approvals: 1 })], 660_000);
  try {
    const ranked = Array.from(view.container.querySelectorAll('.wt-alerts .wt-title')).map(title => title.textContent);
    expect(ranked).toEqual(['Publish', 'Bundle', 'Check', 'Lint']);
    expect(titles()).toEqual(['Release', 'Lint', 'Check', 'Bundle', 'Publish']);
  } finally { view.unmount(); }
});

test('the open action names its destination, including a call that has no thread of its own', () => {
  const { view, go } = renderTree([base, worker('Build'), worker('Bundle', { threadId: 'owner' }),
    { ...base, id: 'nightly', kind: 'automation', title: 'Nightly', threadId: 'nightly' }]);
  try {
    for (const [title, label, target] of [
      ['Release', 'Open workflow', 'owner'], ['Build', 'Open worker', 'Build'],
      ['Bundle', 'Open workflow', 'owner'], ['Nightly', 'Open run', 'nightly'],
    ] as const) {
      click(view.getByRole('treeitem', { name: new RegExp(title) }));
      click(view.getByRole('button', { name: label }));
      expect(go).toHaveBeenLastCalledWith(target);
    }
  } finally { view.unmount(); }
});

test('failure output keeps a short status together and copies unchanged', () => {
  const error = 'Link check failed\n  docs/index.md:28 -> /guide (404 Not Found)\n  docs/api.md:4 -> /slots (404 Not Found)';
  const { view } = renderTree([{ ...base, state: 'failed', error }]);
  try {
    const output = view.getByRole('region', { name: 'Failure output' });
    expect(output.textContent).toBe(error + '\n');
    expect(Array.from(output.querySelectorAll('.wt-keep')).map(part => part.textContent)).toEqual(['(404 Not Found)', '(404 Not Found)']);
  } finally { view.unmount(); }
});

test('the capsule names each count and marks only running work with a dot', () => {
  const counts = { running: 8, workflows: 2, approvals: 1, questions: 0, requests: 0, failed: 1, stalled: 1, quiet: 1 };
  const view = renderSlot({ component: Capsule }, { counts, busy: true, open: false, onOpen: () => {} });
  try {
    expect(view.getByRole('button', { name: 'Open orchestration tree, 8 running workers, 2 workflows, 1 approval, 1 failed, 1 stalled' })).toBeTruthy();
    const marked = Array.from(view.container.querySelectorAll('.wt-part:has(.wt-dot)'));
    expect(marked.map(part => part.getAttribute('data-status'))).toEqual(['running']);
  } finally { view.unmount(); }
});

test('the sibling pager names its position and the workflow it belongs to', () => {
  const view = renderSlot({ component: Breadcrumbs }, { items: [base, worker('Build'), worker('Publish')], threadId: 'Publish', go: () => {} });
  try {
    expect(view.getByRole('group', { name: 'Worker 2 of 2 in Release' }).textContent).toBe('2 of 2');
  } finally { view.unmount(); }
});

test('filters and folded summaries count rows, while the details keep the number of requests', () => {
  const { view } = renderTree([{ ...base, state: 'failed' }, worker('Publish', { approvals: 3 }), worker('Bundle', { state: 'failed' })]);
  try {
    key('ArrowLeft');
    const row = view.getByRole('treeitem');
    expect(Array.from(row.querySelectorAll('.wt-rollup [data-status]')).map(part => part.textContent)).toEqual(['1 approval', '1 failed']);
    // The branch failed too. Its own status stays beside the summary of what it hides.
    expect(row.querySelector('.wt-status')?.textContent).toBe('failed');
    key('!');
    click(view.getByRole('button', { name: '1 approval' }));
    expect(view.getAllByRole('treeitem')).toHaveLength(1);
    expect(view.getByText('3 approvals waiting for you')).toBeTruthy();
  } finally { view.unmount(); }
});

test('the running fact counts the workers below the selected one', () => {
  const { view } = renderTree([base, worker('Build'), worker('Lint', { parentId: 'Build' })]);
  try {
    click(view.getByRole('treeitem', { name: /Build/ }));
    expect(view.getByText('1 of 1 running')).toBeTruthy();
  } finally { view.unmount(); }
});

test('a refresh that removes the focused button keeps the keyboard in the dialog', () => {
  const { view, refresh } = renderTree([base, worker('Publish', { approvals: 1 }), worker('Bundle', { state: 'failed' })]);
  try {
    view.getByRole('button', { name: /Reveal Bundle/ }).focus();
    refresh([base, worker('Publish', { approvals: 1 }), worker('Bundle')]);
    expect(document.activeElement).toBe(view.getByRole('tree'));
  } finally { view.unmount(); }
});

test('an alert that arrives during a search is announced once, apart from the matches', () => {
  const { view, refresh } = renderTree([base, worker('Publish')]);
  const spoken = () => Array.from(view.container.querySelectorAll('[aria-live=polite]')).map(region => region.textContent);
  const input = view.getByRole('searchbox');
  try {
    type(input, 'publish');
    refresh([base, worker('Publish', { approvals: 1 })]);
    expect(spoken()).toEqual(['1 match. First: Publish', 'Needs attention: 1 approval']);
    refresh([base, worker('Publish')]);
    type(input, '');
    expect(spoken()).toEqual(['', '']);
  } finally { view.unmount(); }
});

test('the tree marks the thread on screen, but not a call that borrows the thread of its workflow', () => {
  const props = { tree: buildTree([base, worker('Build'), worker('Bundle', { threadId: 'owner' })], 0), go: vi.fn(), fix: vi.fn(), close: vi.fn() };
  const view = renderSlot({ component: OrchestrationTree }, { ...props, thread: 'Build' });
  const marked = () => Array.from(document.querySelectorAll('.wt-row:has(.wt-here) .wt-title')).map(title => title.textContent);
  try {
    expect(marked()).toEqual(['Build']);
    expect(selected()).toContain('Release');
    view.rerender(<OrchestrationTree {...props} thread="owner" />);
    expect(marked()).toEqual(['Release']);
    view.rerender(<OrchestrationTree {...props} />);
    expect(marked()).toEqual([]);
  } finally { view.unmount(); }
});

test('a submitting composer offers a copy, so the label matches what the button does', async () => {
  const { ActivityHub, Dock } = await import('./hub');
  const composer = { scope: { kind: 'thread' as const, threadId: 'owner', projectId: 'atlas', environmentId: null }, text: 'Keep me', isSubmitting: true };
  const overlay = renderSlot({ component: ActivityHub }, {}, {
    composer, sdk: changes().sdk, rpc: { activity: () => ({ items: [{ ...base, state: 'failed', error: 'Bad output' }], partial: false }) },
  });
  const dock = renderSlot({ component: Dock }, {}, { composer });
  try {
    click(await dock.findByRole('button', { name: /1 failed/ }));
    expect(overlay.queryByRole('button', { name: /^Fix in/ })).toBeNull();
    await act(async () => { overlay.getByRole('button', { name: 'Copy repair prompt' }).click(); });
    // The clipboard belongs to the window, so the log sits on the slot rendered last.
    expect(dock.experimental_clipboardWrites[0].text).toContain('Bad output');
    expect(overlay.composer.text).toBe('Keep me');
  } finally { dock.unmount(); overlay.unmount(); }
});

/** The window-level hub with one composer, as BB mounts them. */
async function mount({ activity, lineage = () => [], threadId = 'owner', projectId = 'atlas', scope = { kind: 'thread', threadId, projectId, environmentId: null } }: {
  activity: () => { items: Activity[]; partial: boolean }; lineage?: (threadId: string) => Activity[] | null;
  threadId?: string; projectId?: string; scope?: PluginComposerScope;
}) {
  const { ActivityHub, Dock } = await import('./hub');
  const feed = changes();
  const ancestry = (input: unknown) => ({ rows: lineage(rpcContract.lineage.input.parse(input).threadId) });
  const options = {
    composer: { scope, text: 'Keep me' }, context: { threadId: scope.kind === 'new-thread' ? null : threadId, projectId }, rpc: { lineage: ancestry },
  };
  /** One entry per read: whether it asked to skip the shared snapshot. */
  const reads: boolean[] = [];
  const dock = renderSlot({ component: Dock }, {}, options);
  const hub = renderSlot({ component: ActivityHub }, {}, {
    ...options, sdk: feed.sdk, rpc: { activity: (input: unknown) => {
      reads.push(rpcContract.activity.input.parse(input).force === true);
      return activity();
    } },
  });
  await act(async () => {});
  return { dock, hub, feed, reads, unmount: () => { dock.unmount(); hub.unmount(); } };
}

test('a prompt answered on another client leaves at once, and streamed output never triggers a read', async () => {
  let items = [{ ...base, approvals: 1 }];
  const app = await mount({ activity: () => ({ items, partial: false }) });
  try {
    expect(app.dock.getByRole('button').textContent).toBe('1 approval');
    await app.feed.emit('events-appended', 'read-state-changed');
    expect(app.reads).toEqual([false]);
    items = [{ ...base }];
    await app.feed.emit('interactions-changed');
    expect(app.reads).toEqual([false, true]);
    expect(app.dock.queryByRole('button')).toBeNull();
  } finally { app.unmount(); }
  expect(app.feed.listeners.size).toBe(0);
});

test('a first read that fails offers a retry, and a confirmed empty workspace takes no space', async () => {
  let online = false;
  const app = await mount({ activity: () => {
    if (!online) throw new Error('Offline');
    return { items: [], partial: false };
  } });
  try {
    const retry = app.dock.getByRole('button', { name: 'Activity unavailable. Retry' });
    online = true;
    await act(async () => { retry.click(); });
    expect(app.reads.at(-1)).toBe(true);
    expect(app.dock.container.querySelector('.wt-lane')).toBeNull();
  } finally { app.unmount(); }
});

test('partial activity is marked, whether or not anything else shows', async () => {
  let items: Activity[] = [];
  const app = await mount({ activity: () => ({ items, partial: true }) });
  try {
    expect(app.dock.getByRole('button', { name: 'Some activity unavailable. Retry' })).toBeTruthy();
    items = [{ ...base, state: 'failed' }];
    await app.feed.emit('status-changed');
    expect(app.dock.getByRole('button', { name: 'Open orchestration tree, 1 failed, some activity unavailable' })).toBeTruthy();
  } finally { app.unmount(); }
});

test('healthy work shows only from another thread, and says so', async () => {
  const items = [base, worker('Build')];
  const here = await mount({ activity: () => ({ items, partial: false }) });
  try {
    expect(here.dock.queryByRole('button')).toBeNull();
  } finally { here.unmount(); }
  const other = await mount({ threadId: 'other', activity: () => ({ items, partial: false }) });
  try {
    const capsule = other.dock.getByRole('button', { name: 'Open orchestration tree, 1 running worker, 1 workflow in other threads' });
    const parts = Array.from(capsule.querySelectorAll('.wt-part')).map(part => part.textContent);
    expect(parts).toEqual(['1 running', '1 workflow', 'elsewhere']);
  } finally { other.unmount(); }
});

const atlas = { projectId: 'atlas', projectName: 'Atlas' };
const nightly: Activity = { ...base, ...atlas, id: 'nightly', threadId: 'nightly', kind: 'automation', title: 'Link check', state: 'failed', error: 'Broken link' };

test('a failure in the same project joins the draft, and the prompt says where it came from', async () => {
  const app = await mount({ activity: () => ({ items: [nightly], partial: false }) });
  try {
    click(app.dock.getByRole('button'));
    await act(async () => { app.hub.getByRole('button', { name: 'Fix in this thread' }).click(); });
    expect(app.hub.composer.text).toMatch(/^Keep me\n\nInvestigate[\s\S]*Project: Atlas \(atlas\)\n- Thread: @thread:nightly/);
  } finally { app.unmount(); }
});

test('a failure in another project is copied, never added to the open draft', async () => {
  const app = await mount({ projectId: 'docs', activity: () => ({ items: [nightly], partial: false }) });
  try {
    click(app.dock.getByRole('button'));
    expect(app.hub.queryByRole('button', { name: /^Fix in/ })).toBeNull();
    expect(app.hub.getByText(/Failed in/).textContent).toBe('Copies the prompt. Failed in Atlas.');
    await act(async () => { app.hub.getByRole('button', { name: 'Copy repair prompt' }).click(); });
    expect(app.hub.composer.text).toBe('Keep me');
    expect(app.hub.experimental_clipboardWrites[0].text).toContain('Broken link');
    expect(app.hub.getByText('Repair prompt copied. Paste it into a thread in Atlas.')).toBeTruthy();
  } finally { app.unmount(); }
});

test('a repair follows the project picked in the new-thread composer', async () => {
  const app = await mount({ scope: { kind: 'new-thread', projectId: 'atlas' }, activity: () => ({ items: [nightly], partial: false }) });
  const pick = async (projectId: string) => {
    await app.dock.setComposerScope({ kind: 'new-thread', projectId });
    await app.hub.setComposerScope({ kind: 'new-thread', projectId });
  };
  try {
    click(app.dock.getByRole('button'));
    expect(app.hub.getByRole('button', { name: 'Fix in new thread' })).toBeTruthy();
    await pick('docs');
    expect(app.hub.queryByRole('button', { name: /^Fix in/ })).toBeNull();
    await act(async () => { app.hub.getByRole('button', { name: 'Copy repair prompt' }).click(); });
    expect(app.hub.composer.text).toBe('Keep me');
    await pick('atlas');
    await act(async () => { app.hub.getByRole('button', { name: 'Fix in new thread' }).click(); });
    expect(app.hub.composer.text).toMatch(/^Keep me\n\nInvestigate/);
  } finally { app.unmount(); }
});

test('a split pane repairs into its own thread and project, not those of the thread in view', async () => {
  const writer: Activity = { ...base, ...atlas, id: 'thread/writer', threadId: 'writer', kind: 'thread', title: 'Writer' };
  const spelling: Activity = { ...nightly, id: 'spelling', title: 'Spelling', projectId: 'docs', projectName: 'Docs' };
  const app = await mount({
    threadId: 'owner', projectId: 'docs', scope: { kind: 'thread', threadId: 'writer', projectId: 'docs', environmentId: null },
    activity: () => ({ items: [writer, nightly, spelling], partial: false }),
  });
  try {
    click(app.dock.getByRole('button'));
    click(app.hub.getByRole('treeitem', { name: /Spelling/ }));
    expect(app.hub.queryByRole('button', { name: /^Fix in/ })).toBeNull();
    expect(app.hub.getByRole('button', { name: 'Copy repair prompt' })).toBeTruthy();
    click(app.hub.getByRole('treeitem', { name: /Link check/ }));
    await act(async () => { app.hub.getByRole('button', { name: 'Fix in this thread' }).click(); });
    expect(app.hub.composer.text).toMatch(/^Keep me\n\nInvestigate[\s\S]*Link check/);
  } finally { app.unmount(); }
});

test('copy feedback belongs to the selected row and its latest attempt', async () => {
  const copies: ((result: 'copied' | 'failed') => void)[] = [];
  const view = renderSlot({ component: OrchestrationTree }, {
    tree: buildTree([{ ...nightly, title: 'Atlas' }, { ...nightly, id: 'beta', title: 'Beta' }], 0), go: vi.fn(), close: vi.fn(),
    fix: () => new Promise<'copied' | 'failed'>(resolve => { copies.push(resolve); }),
  });
  const notice = () => view.getByRole('status').textContent;
  const copy = () => click(view.getByRole('button', { name: 'Copy repair prompt' }));
  const settle = (attempt: number, result: 'copied' | 'failed') => act(async () => { copies[attempt](result); });
  try {
    copy();
    click(view.getByRole('treeitem', { name: /Beta/ }));
    await settle(0, 'copied');
    expect(notice()).toBe('');
    copy();
    copy();
    await settle(2, 'copied');
    await settle(1, 'failed');
    expect(notice()).toBe('Repair prompt copied');
  } finally { view.unmount(); }
});

test('This thread lists one branch from its own root, and appears only when a thread is open', () => {
  const props = { tree: buildTree([base, worker('Build'), worker('Lint', { parentId: 'Build' }), nightly], 0), go: vi.fn(), fix: vi.fn(), close: vi.fn() };
  const view = renderSlot({ component: OrchestrationTree }, { ...props, thread: 'Build' });
  try {
    click(view.getByRole('button', { name: 'This thread' }));
    expect(view.getAllByRole('treeitem').map(row => [row.querySelector('.wt-title')?.textContent, row.getAttribute('aria-level')]))
      .toEqual([['Build', '1'], ['Lint', '2']]);
    key('ArrowLeft');
    key('ArrowLeft');
    expect(selected()).toContain('Build');
    key('ArrowRight');
    view.rerender(<OrchestrationTree {...props} />);
    expect(view.queryByRole('button', { name: 'This thread' })).toBeNull();
    expect(view.getAllByRole('treeitem')).toHaveLength(4);
  } finally { view.unmount(); }
});

test('rows from another project carry its name', () => {
  const view = renderSlot({ component: OrchestrationTree }, {
    tree: buildTree([base, nightly], 0), project: 'docs', go: vi.fn(), fix: vi.fn(), close: vi.fn(),
  });
  try {
    expect(Array.from(document.querySelectorAll('.wt-path')).map(path => path.textContent?.trim())).toEqual(['Atlas']);
    view.rerender(<OrchestrationTree tree={buildTree([base, nightly], 0)} project="atlas" go={vi.fn()} fix={vi.fn()} close={vi.fn()} />);
    expect(document.querySelector('.wt-path')).toBeNull();
  } finally { view.unmount(); }
});

test('Enter on a branch opens its waiting worker, the same one the first button names', () => {
  const { view, go } = renderTree([base, worker('Build'), worker('Publish', { approvals: 1 })]);
  try {
    expect(selected()).toContain('Release');
    key('Enter');
    expect(go).toHaveBeenLastCalledWith('Publish');
    key('j');
    key('Enter');
    expect(go).toHaveBeenLastCalledWith('Build');
  } finally { view.unmount(); }
});

test('an unclassified request is never called an approval or a question', () => {
  const { view } = renderTree([base, worker('Deploy', { requests: 1 })]);
  try {
    expect(view.getByRole('button', { name: 'Open request' })).toBeTruthy();
    expect(view.container.textContent).not.toMatch(/approval|question/i);
  } finally { view.unmount(); }
});

test('the modal keeps every key from BB and leaves browser editing alone', () => {
  const behind = vi.fn();
  document.addEventListener('keydown', behind);
  const { view } = renderTree([base]);
  const press = (init: KeyboardEventInit) => {
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    act(() => { document.activeElement?.dispatchEvent(event); });
    return event;
  };
  try {
    expect(view.getByRole('dialog').getAttribute('aria-modal')).toBe('true');
    press({ key: 'k', metaKey: true });
    press({ key: 'b', ctrlKey: true });
    press({ key: 'x', altKey: true });
    press({ key: 'n' });
    key('/');
    for (const letter of ['a', 'c', 'v']) expect(press({ key: letter, metaKey: true }).defaultPrevented).toBe(false);
    expect(behind).not.toHaveBeenCalled();
  } finally { view.unmount(); document.removeEventListener('keydown', behind); }
});

const phase = (number: number, title: string, change: Partial<Activity> = {}): Activity =>
  ({ ...base, id: 'release/phase/' + title, parentId: 'release', threadId: null, kind: 'phase', title, phase: { number, detail: null }, ...change });
const inPhase = (title: string, id: string, change: Partial<Activity> = {}) => worker(id, { parentId: 'release/phase/' + title, runId: 'release', ...change });
const done = { state: 'succeeded', end: 1000 } as const;
const releaseRun = [
  base, phase(1, 'Build', done), inPhase('Build', 'Compile', done), inPhase('Build', 'Bundle', done),
  phase(2, 'Test'), inPhase('Test', 'Unit', done), inPhase('Test', 'Browser'), worker('Tidy up'),
];

test('finished phases start folded, the active one starts open and each says how far it is', () => {
  const { view, refresh } = renderTree(releaseRun);
  try {
    expect(titles()).toEqual(['Release', 'Build', 'Test', 'Unit', 'Browser', 'Tidy up']);
    const [, build, test] = view.getAllByRole('treeitem');
    expect([build, test].map(row => [row.getAttribute('aria-expanded'), row.querySelector('.wt-state')?.textContent]))
      .toEqual([['false', 'Phase 1 \u00b7 2 of 2 done'], ['true', 'Phase 2 \u00b7 1 of 2 done']]);
    click(build);
    key('ArrowRight');
    key('ArrowRight');
    expect(selected()).toContain('Compile');
    key('ArrowLeft');
    key('ArrowLeft');
    expect(titles()).toHaveLength(6);
    // A phase that ends while the tree is open never folds under the reader.
    refresh(releaseRun.map(row => row.title === 'Test' || row.title === 'Browser' ? { ...row, ...done } : row));
    expect(titles()).toContain('Browser');
  } finally { view.unmount(); }
});

test('a finished phase with a failure stays open, and so does the only phase of a run', () => {
  const broken = releaseRun.map(row => row.title === 'Bundle' ? { ...row, state: 'failed' as const } : row);
  const first = renderTree(broken);
  try { expect(titles()).toContain('Bundle'); } finally { first.view.unmount(); }
  const only = renderTree([base, phase(1, 'Build', done), inPhase('Build', 'Compile', done)]);
  try { expect(titles()).toContain('Compile'); } finally { only.view.unmount(); }
});

test('a phase opens its run, and a worker names both', () => {
  const { view, go } = renderTree(releaseRun);
  try {
    click(view.getByRole('treeitem', { name: /^Test/ }));
    click(view.getByRole('button', { name: 'Open workflow' }));
    key('Enter');
    expect(go.mock.calls).toEqual([['owner'], ['owner']]);
    click(view.getByRole('treeitem', { name: /Browser/ }));
    expect(view.container.querySelector('dl')?.textContent).toMatch(/Part ofReleasePhaseTest/);
  } finally { view.unmount(); }
});

test('a phase already called Phase does not repeat its number, and one without calls is starting', () => {
  const { view } = renderTree([base, phase(1, 'Phase 1: Build')]);
  try {
    expect(view.getAllByRole('treeitem')[1].querySelector('.wt-state')?.textContent).toBe('starting');
  } finally { view.unmount(); }
});

test('an unreadable worker says so without raising an alert', () => {
  const { view } = renderTree([base, worker('Build', { eventUnreadable: true, last: 1000 })], 900_000);
  try {
    click(view.getByRole('treeitem', { name: /Build/ }));
    expect(selected()).toContain('unknown');
    expect(view.getByText(/events could not be read/)).toBeTruthy();
    expect(view.container.querySelector('dl')?.textContent).toContain('Last known event');
    expect(view.getByRole('button', { name: 'Attention' }).textContent).toBe('Attention');
  } finally { view.unmount(); }
});

test('a Code Mode group opens the thread that started it', () => {
  const group: Activity = { ...base, id: 'codemode/owner', kind: 'codemode', title: 'Code Mode: Tidy imports', start: null };
  const { view, go } = renderTree([group, worker('lint', { parentId: group.id })]);
  try {
    expect(view.getByText('Code Mode')).toBeTruthy();
    click(view.getByRole('button', { name: 'Open origin thread' }));
    expect(go).toHaveBeenCalledWith('owner');
  } finally { view.unmount(); }
  // Below the origin's own row the group borrows that thread, and still names where it leads.
  const nested = renderTree([{ ...base, id: 'thread/owner', kind: 'thread', title: 'Tidy' }, { ...group, parentId: 'thread/owner' }, worker('lint', { parentId: group.id })]);
  try {
    click(nested.view.getByRole('treeitem', { name: /Code Mode/ }));
    click(nested.view.getByRole('button', { name: 'Open origin thread' }));
    expect(nested.go).toHaveBeenCalledWith('owner');
  } finally { nested.view.unmount(); }
});

test('a dismissed failure leaves the capsule and the tree, survives a reload and can be restored', async () => {
  const items = [nightly, { ...nightly, id: 'spelling', title: 'Spelling' }];
  const activity = () => ({ items, partial: false });
  const app = await mount({ activity });
  try {
    click(app.dock.getByRole('button'));
    click(app.hub.getByRole('button', { name: 'Dismiss' }));
    expect(titles()).toEqual(['Spelling']);
    expect(selected()).toContain('Spelling');
    expect(app.hub.getByText('Dismissed Link check')).toBeTruthy();
    expect(capsuleText()).toBe('1 failedelsewhere');
    key('d');
    expect(capsuleText()).toBeNull();
    expect(app.hub.queryAllByRole('treeitem')).toHaveLength(0);
  } finally { app.unmount(); }
  const again = await mount({ activity });
  const { openTree } = await import('./hub');
  try {
    expect(again.dock.queryByRole('button')).toBeNull();
    act(() => openTree());
    click(again.hub.getByRole('button', { name: 'Restore 2 dismissed' }));
    expect(titles()).toEqual(['Link check', 'Spelling']);
    expect(again.hub.queryByRole('button', { name: /^Restore/ })).toBeNull();
    expect(document.activeElement).toBe(again.hub.getByRole('tree'));
  } finally { again.unmount(); }
});

test('only failures offer Dismiss', () => {
  const view = renderSlot({ component: OrchestrationTree }, {
    tree: buildTree([base, worker('Publish', { approvals: 1 })], 0), go: vi.fn(), fix: vi.fn(), close: vi.fn(), dismiss: vi.fn(),
  });
  try {
    expect(view.queryByRole('button', { name: 'Dismiss' })).toBeNull();
  } finally { view.unmount(); }
});

test('a dismissal holds for the session when the browser blocks storage', async () => {
  const items = [nightly, { ...nightly, id: 'spelling', title: 'Spelling' }];
  const app = await mount({ activity: () => ({ items, partial: false }) });
  const writes = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Blocked'); });
  try {
    click(app.dock.getByRole('button'));
    key('d');
    await app.feed.emit('status-changed');
    expect(titles()).toEqual(['Spelling']);
  } finally { writes.mockRestore(); saveDismissals({}); app.unmount(); }
});

test('a refresh writes to storage only when a dismissal expires', async () => {
  const app = await mount({ activity: () => ({ items: [nightly], partial: false }) });
  const writes = vi.spyOn(Storage.prototype, 'setItem');
  try {
    await app.feed.emit('status-changed');
    expect(writes).not.toHaveBeenCalled();
    saveDismissals({ gone: 0 });
    await app.feed.emit('status-changed');
    expect(readDismissals()).toEqual({});
  } finally { writes.mockRestore(); app.unmount(); }
});

test('dismissals expire with their failure, and a damaged store starts empty', () => {
  const hour = 3_600_000;
  const listed = [worker('listed')];
  saveDismissals({ old: 0, listed: 0, fresh: hour });
  expect(readDismissals()).toEqual({ old: 0, listed: 0, fresh: hour });
  expect(settleDismissals(readDismissals(), listed, { now: hour + 1, complete: true })).toEqual({ listed: 0, fresh: hour });
  // An incomplete reading cannot tell whether a failure has gone.
  expect(settleDismissals(readDismissals(), [], { now: hour + 1, complete: false })).toEqual(readDismissals());
  const [stored] = Object.keys(localStorage);
  localStorage.setItem(stored, '{"a":"b"}');
  expect(readDismissals()).toEqual({});
  localStorage.setItem(stored, 'nonsense');
  expect(readDismissals()).toEqual({});
});

const capsuleText = () => document.querySelector('.wt-capsule')?.textContent ?? null;
test('the preview covers a folded phase, a dismissible failure and the quick peek', () => {
  const view = renderSlot({ component: ActivityPreview }, { initialView: 'peek', opens: 'peek' });
  try {
    expect(peekTitles()).toEqual(['Publish preview', 'Nightly link check']);
    click(view.getByRole('button', { name: 'Dismiss' }));
    click(view.getByRole('button', { name: 'See all' }));
    expect(view.getByRole('treeitem', { name: /^Prepare Phase 1/ }).getAttribute('aria-expanded')).toBe('false');
    expect(titles()).not.toContain('Nightly link check');
    click(view.getByRole('button', { name: 'Restore 1 dismissed' }));
    expect(titles()).toContain('Nightly link check');
  } finally { view.unmount(); }
});

const phone = () => vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('max-width: 640px') }));
const peekTitles = () => Array.from(document.querySelectorAll('.wt-peek .wt-title')).map(title => title.textContent);

test('on a phone the capsule opens a quick peek, and See all opens the tree', async () => {
  phone();
  const items = [base, worker('Publish', { approvals: 1 }), worker('Lint', { questions: 1 }), worker('Build'), nightly, { ...nightly, id: 'spelling', title: 'Spelling' }];
  const app = await mount({ activity: () => ({ items, partial: false }) });
  try {
    const capsule = app.dock.getByRole('button');
    capsule.focus();
    click(capsule);
    const card = app.hub.getByRole('dialog', { name: 'Needs you' });
    expect(peekTitles()).toEqual(['Publish', 'Lint', 'Link check']);
    expect(card.textContent).toContain('1 more needs you');
    expect(card.textContent).toContain('1 workflow \u00b7 1 running');
    expect(app.hub.queryByRole('tree')).toBeNull();
    click(app.hub.getByRole('button', { name: 'See all' }));
    expect(app.hub.getByRole('dialog', { name: 'Orchestration tree' })).toBeTruthy();
    expect(app.hub.getAllByRole('treeitem').length).toBeGreaterThan(4);
    key('Escape');
    expect(app.hub.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(capsule);
  } finally { app.unmount(); }
});

test('the command palette opens the tree even on a phone', async () => {
  phone();
  const app = await mount({ activity: () => ({ items: [nightly], partial: false }) });
  const { openTree } = await import('./hub');
  try {
    act(() => openTree());
    expect(app.hub.getByRole('tree')).toBeTruthy();
  } finally { app.unmount(); }
});

test('each quick peek item has one action that reaches the right place', async () => {
  phone();
  const items = [base, worker('Publish', { approvals: 1 }), { ...nightly, projectId: 'docs', projectName: 'Docs' }];
  const app = await mount({ activity: () => ({ items, partial: false }) });
  const open = () => click(app.dock.getByRole('button'));
  try {
    open();
    await act(async () => { app.hub.getByRole('button', { name: 'Copy repair prompt' }).click(); });
    expect(app.hub.getByRole('status').textContent).toBe('Repair prompt copied. Paste it into a thread in Docs.');
    expect(app.hub.composer.text).toBe('Keep me');
    click(app.hub.getByRole('button', { name: 'Review approval' }));
    expect(app.hub.navigateCalls[0]).toMatchObject({ threadId: 'Publish' });
    expect(app.hub.queryByRole('dialog')).toBeNull();
  } finally { app.unmount(); }
});

test('the quick peek names where outside work belongs, and repairs into this draft', async () => {
  phone();
  const app = await mount({ threadId: 'other', activity: () => ({ items: [{ ...base, title: 'Docs run' }, worker('Publish', { approvals: 1 }), nightly], partial: false }) });
  try {
    click(app.dock.getByRole('button'));
    const [publish, check] = app.hub.getAllByRole('listitem');
    expect(publish.textContent).toContain('Docs run');
    expect(check.textContent).toContain('Atlas');
    await act(async () => { app.hub.getByRole('button', { name: 'Fix in this thread' }).click(); });
    expect(app.hub.composer.text).toMatch(/^Keep me\n\nInvestigate/);
    expect(app.hub.queryByRole('dialog')).toBeNull();
  } finally { app.unmount(); }
});

test('dismissing in the quick peek updates the capsule, and Escape or the backdrop closes it', async () => {
  phone();
  const items = [nightly, worker('Publish', { parentId: null, approvals: 1 })];
  const app = await mount({ activity: () => ({ items, partial: false }) });
  const open = () => click(app.dock.getByRole('button'));
  try {
    open();
    expect(app.hub.getAllByRole('button', { name: 'Dismiss' })).toHaveLength(1);
    click(app.hub.getByRole('button', { name: 'Dismiss' }));
    expect(peekTitles()).toEqual(['Publish']);
    expect(app.hub.getByRole('dialog').contains(document.activeElement)).toBe(true);
    expect(capsuleText()).toBe('1 approvalelsewhere');
    key('Escape');
    expect(app.hub.queryByRole('dialog')).toBeNull();
    open();
    click(app.hub.getByRole('dialog'));
    expect(app.hub.queryByRole('dialog')).toBeNull();
    open();
    click(app.hub.getByRole('button', { name: 'Close' }));
    expect(app.hub.queryByRole('dialog')).toBeNull();
  } finally { app.unmount(); }
});

test('a quick peek with only healthy work says that nothing needs you', async () => {
  phone();
  const app = await mount({ threadId: 'other', activity: () => ({ items: [base, worker('Build')], partial: true }) });
  try {
    click(app.dock.getByRole('button'));
    const card = app.hub.getByRole('dialog', { name: 'Nothing needs you' });
    expect(card.textContent).toContain('1 workflow \u00b7 1 running');
    expect(card.textContent).toContain('Some activity is unavailable');
  } finally { app.unmount(); }
});

const finishedRun = releaseRun.map(row => ({ ...row, ...done }));
const ancestry = (threadId: string) => finishedRun.some(row => row.threadId === threadId) ? finishedRun : [];

test('a worker keeps its breadcrumb after its run succeeds', async () => {
  let items = releaseRun;
  const asked: string[] = [];
  const app = await mount({ threadId: 'Unit', activity: () => ({ items, partial: false }), lineage: id => { asked.push(id); return ancestry(id); } });
  const crumb = () => app.dock.queryByRole('group', { name: 'Worker 3 of 5 in Release' });
  try {
    expect(crumb()).toBeTruthy();
    expect(asked).toEqual([]);
    items = [];
    await app.feed.emit('status-changed');
    expect(crumb()).toBeTruthy();
    expect(app.dock.queryByRole('button', { name: /Open orchestration tree/ })).toBeNull();
    await app.feed.emit('status-changed');
    expect(asked).toEqual(['Unit']);
  } finally { app.unmount(); }
});

test('each worker in a split view keeps its own breadcrumb, whichever thread has focus', async () => {
  const app = await mount({ threadId: 'unrelated', scope: { kind: 'thread', threadId: 'Unit', projectId: 'atlas', environmentId: null }, activity: () => ({ items: [], partial: false }), lineage: ancestry });
  const { Dock } = await import('./hub');
  const pane = (threadId: string) => renderSlot({ component: Dock }, {}, {
    composer: { scope: { kind: 'thread', threadId, projectId: 'atlas', environmentId: null } }, context: { threadId: 'unrelated' }, rpc: { lineage: () => ({ rows: ancestry(threadId) }) },
  });
  const browser = pane('Browser');
  const unrelated = pane('unrelated');
  try {
    expect(await browser.findByRole('group', { name: 'Worker 4 of 5 in Release' })).toBeTruthy();
    expect(app.dock.getByRole('group', { name: 'Worker 3 of 5 in Release' })).toBeTruthy();
    await app.feed.emit('status-changed');
    expect(app.dock.getByRole('group', { name: 'Worker 3 of 5 in Release' })).toBeTruthy();
    expect(unrelated.container.querySelector('nav')).toBeNull();
  } finally { browser.unmount(); unrelated.unmount(); app.unmount(); }
});

test('a breadcrumb that could not be read is tried again after the next refresh', async () => {
  let online = false;
  const app = await mount({ threadId: 'Unit', activity: () => ({ items: [], partial: false }), lineage: id => online ? ancestry(id) : null });
  try {
    expect(app.dock.queryByRole('navigation')).toBeNull();
    online = true;
    await app.feed.emit('status-changed');
    expect(app.dock.getByRole('navigation')).toBeTruthy();
  } finally { app.unmount(); }
});

test('an incomplete reading never forgets what was dismissed', async () => {
  let items = [nightly];
  let partial = false;
  const app = await mount({ activity: () => ({ items, partial }) });
  const old = { nightly: Date.now() - 3_600_001 };
  try {
    saveDismissals(old);
    items = [];
    partial = true;
    await app.feed.emit('status-changed');
    expect(readDismissals()).toEqual(old);
    items = [nightly];
    await app.feed.emit('status-changed');
    expect(capsuleText()).not.toContain('failed');
    items = [];
    partial = false;
    await app.feed.emit('status-changed');
    expect(readDismissals()).toEqual({});
  } finally { app.unmount(); }
});

test('a failed call that waits for approval can be dismissed, and its approval stays', async () => {
  const items = [base, worker('Publish', { state: 'failed', runId: 'release', approvals: 1 })];
  const app = await mount({ activity: () => ({ items, partial: false }) });
  try {
    click(app.dock.getByRole('button', { name: /1 approval, 1 failed/ }));
    click(app.hub.getByRole('treeitem', { name: /Publish/ }));
    click(app.hub.getByRole('button', { name: 'Dismiss' }));
    expect(capsuleText()).toBe('1 approval');
    expect(selected()).toContain('Publish');
    expect(app.hub.queryByRole('button', { name: 'Dismiss' })).toBeNull();
    expect(app.hub.getByText('Dismissed Publish')).toBeTruthy();
    expect(app.hub.getByRole('button', { name: 'Review approval' })).toBeTruthy();
    key('!');
    expect(app.hub.queryByRole('button', { name: '1 failed' })).toBeNull();
    expect(titles()).toEqual(['Publish']);
  } finally { app.unmount(); }
});

test('a dismissed automation stays dismissed once its run is read, or when only its summary is left', async () => {
  const summary: Activity = { ...nightly, id: 'automation/check/unverified/1,2', threadId: null, start: null };
  const verified: Activity = { ...nightly, id: 'automation/check/1', runId: 'run-1', summaryId: summary.id };
  let items = [summary];
  const app = await mount({ activity: () => ({ items, partial: false }) });
  const show = async (...next: Activity[]) => { items = next; await app.feed.emit('status-changed'); };
  try {
    click(app.dock.getByRole('button'));
    key('d');
    expect(capsuleText()).toBeNull();
    await show(verified);
    expect(capsuleText()).toBeNull();
    click(app.hub.getByRole('button', { name: 'Restore 1 dismissed' }));
    expect(titles()).toEqual(['Link check']);
    await show(summary);
    await show(verified);
    expect(titles()).toEqual(['Link check']);
    // The run is a new row, so it has to be selected before anything acts on it.
    key('d');
    expect(titles()).toEqual(['Link check']);
    key('j');
    key('d');
    await show(summary);
    expect(capsuleText()).toBeNull();
    // An edit gives the same run a new summary.
    await show({ ...verified, summaryId: 'automation/check/unverified/1,3' });
    expect(capsuleText()).toBeNull();
    await show({ ...verified, id: 'automation/check/9', summaryId: 'automation/check/unverified/9,9' });
    expect(capsuleText()).toContain('1 failed');
  } finally { app.unmount(); }
});

test('a settled row in the quick peek hands its slot to the next one, and the other buttons stay', async () => {
  phone();
  const asking = (id: string) => worker(id, { parentId: null, approvals: 1 });
  let items = ['A', 'B', 'C', 'D'].map(asking);
  const app = await mount({ activity: () => ({ items, partial: false }) });
  const rows = () => app.hub.getAllByRole('listitem').map(row => row.querySelector('.wt-title')?.textContent ?? null);
  const settle = async (...left: string[]) => { items = left.map(asking); await app.feed.emit('interactions-changed'); };
  try {
    click(app.dock.getByRole('button'));
    expect(rows()).toEqual(['A', 'B', 'C']);
    await settle('B', 'C', 'D');
    expect(rows()).toEqual(['D', 'B', 'C']);
    await settle('D', 'C');
    expect(rows()).toEqual(['D', null, 'C']);
    // The card rests on the capsule, so a gap above every other row can close without moving them.
    await settle('C');
    expect(rows()).toEqual(['C']);
    await settle();
    expect(app.hub.getByRole('dialog', { name: 'Nothing needs you' })).toBeTruthy();
    expect(app.hub.queryByRole('list')).toBeNull();
  } finally { app.unmount(); }
});
