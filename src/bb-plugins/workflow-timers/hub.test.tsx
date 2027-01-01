// @vitest-environment jsdom
import { act } from 'react';
import { renderSlot } from '@get-bb/plugin-sdk/testing/app';
import { afterEach, expect, test, vi } from 'vitest';
import { buildTree, type Activity } from './activity';
import { OrchestrationTree } from './tree';
import { ActivityPreview } from './preview';
import { Capsule, Status, Elapsed } from './capsule';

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
  const render = (running: number, busy = true) => <Capsule counts={{ running, workflows: 1, approvals: running, failed: 0, questions: 0 }} busy={busy} open={false} onOpen={() => {}} />;
  const view = renderSlot({ component: Capsule }, render(4).props);
  try {
    const change = (n: number, busy = true) => view.rerender(render(n, busy));
    const advance = (n: number) => act(() => { vi.advanceTimersByTime(n); });
    change(2);
    advance(999);
    expect(view.container.textContent).toMatch(/4 workers.*2 approvals/);
    advance(1);
    expect(view.container.textContent).toContain('2 workers');
    change(0, false);
    advance(340);
    change(3);
    advance(10);
    expect(view.container.textContent).toContain('3 workers');
    change(0, false);
    advance(350);
    expect(view.container.textContent).not.toContain('workers');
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
    const button = await view.findByRole('button', { name: 'Fix in thread' });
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
    const quiet = view.getByRole('button', { name: '1 quiet' });
    click(quiet);
    expect(view.getAllByRole('treeitem')).toHaveLength(1);
    expect(selected()).toContain('Run browser tests');
    expect(quiet.getAttribute('aria-pressed')).toBe('true');
    click(quiet);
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
    expect(actions).toEqual(['Review approval', 'Open thread']);
    click(view.getByRole('button', { name: 'Review approval' }));
    click(view.getByRole('button', { name: 'Open thread' }));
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
    click(view.getByRole('button', { name: '1 approval' }));
    expect(selected()).toContain('Review');
    key('Enter');
    expect(view.navigateCalls[0]).toMatchObject({ threadId: 'review' });
  } finally { view.unmount(); }
});
