// @vitest-environment jsdom
import { act } from 'react';
import { renderSlot } from '@get-bb/plugin-sdk/testing/app';
import { afterEach, expect, test, vi } from 'vitest';
import { buildTree, type Activity } from './activity';
import { OrchestrationTree } from './tree';
import { ActivityPreview } from './preview';
import { Breadcrumbs, Capsule, Status, Elapsed, duration, useNews } from './capsule';

const key = (key: string) => act(() => {
  document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
});
const click = (element: HTMLElement) => act(() => element.click());
const selected = () => document.querySelector('[aria-selected=true]')?.textContent;
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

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
    await act(async () => { view.getByRole('button', { name: 'Fix in thread' }).click(); });
    expect(view.container.querySelector('textarea')?.value).toContain('diagnostic');
    click(trigger);
    key('Escape');
    expect(document.activeElement).toBe(trigger);
    click(trigger);
    key('j');
    key('Enter');
    const nav = view.getByRole('navigation');
    const text = nav.textContent;
    click(view.getByRole('button', { name: 'Next worker' }));
    expect(nav.textContent).not.toBe(text);
  } finally { view.unmount(); }
});

test('count drops wait for busy and idle deadlines, new work cancels the drop, alerts are immediate', () => {
  vi.useFakeTimers();
  const render = (running: number, busy = true) => <Capsule counts={{ running, workflows: 1, approvals: running, failed: 0, questions: 0, stalled: 0, quiet: 0 }} busy={busy} open={false} onOpen={() => {}} />;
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
  const composer = { scope: { kind: 'thread' as const, threadId: 'owner' }, text: 'Keep me' };
  const failed = {
    id: 'release', parentId: null, threadId: 'owner', kind: 'workflow', title: 'Release',
    state: 'failed', start: 0, end: 1000, last: null, error: 'Bad output', approvals: 0, questions: 0,
  };
  const overlay = renderSlot(app.appOverlays[0], {}, { composer, rpc: {
    activeWorkflowThreads: () => ({ threadIds: [] }),
    activity: () => ({ items: [failed], partial: false }),
  } });
  const dock = renderSlot(banner, {}, { composer });
  try {
    const trigger = await dock.findByRole('button', { name: /1 failed/ });
    click(trigger);
    await act(async () => { overlay.getByRole('button', { name: 'Fix in thread' }).click(); });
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
    state: 'failed', start: 0, end: 1000, last: null, error: 'Broken link', approvals: 0, questions: 0,
  };
  const view = renderSlot({ component: ActivityHub }, {}, {
    rpc: { activity: () => ({ items: [failure], partial: false }) },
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
    state: 'running', start: 0, end: null, last: null, error: null, approvals: 0, questions: 0,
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
    state: 'failed', start: 0, end: 1000, last: null, error: 'Bad output', approvals: 0, questions: 0,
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
    approvals: 1, questions: 0, start: 0, end: null, error: null, last: null,
  };
  const view = renderSlot({ component: ActivityHub }, {}, {
    rpc: { activity: () => ({ items: ++reads >= 4 ? [approval] : [], partial: false }) },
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
  state: 'running', start: 0, end: null, last: null, error: null, approvals: 0, questions: 0,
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
  const none = { running: 0, workflows: 0, approvals: 0, failed: 0, questions: 0, stalled: 0, quiet: 0 };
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
  const counts = { approvals: 1, questions: 0, failed: 0, stalled: 0 };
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
  const counts = { running: 8, workflows: 2, approvals: 1, questions: 0, failed: 1, stalled: 1, quiet: 1 };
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
  const composer = { scope: { kind: 'thread' as const, threadId: 'owner' }, text: 'Keep me', isSubmitting: true };
  const overlay = renderSlot({ component: ActivityHub }, {}, {
    composer, rpc: { activity: () => ({ items: [{ ...base, state: 'failed', error: 'Bad output' }], partial: false }) },
  });
  const dock = renderSlot({ component: Dock }, {}, { composer });
  try {
    click(await dock.findByRole('button', { name: /1 failed/ }));
    expect(overlay.queryByRole('button', { name: 'Fix in thread' })).toBeNull();
    await act(async () => { overlay.getByRole('button', { name: 'Copy repair prompt' }).click(); });
    // The clipboard belongs to the window, so the log sits on the slot rendered last.
    expect(dock.experimental_clipboardWrites[0].text).toContain('Bad output');
    expect(overlay.composer.text).toBe('Keep me');
  } finally { dock.unmount(); overlay.unmount(); }
});
