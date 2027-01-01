// @vitest-environment jsdom
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { act, fireEvent, waitFor, within } from '@testing-library/react';
import { loadPluginApp, renderSlot, type PluginRpcTestHandlers } from '@get-bb/plugin-sdk/testing/app';
import type { PluginNavPanelProps } from '@get-bb/plugin-sdk';
import type { ThreadHeaderChipProps } from '@bb-plugins/chip/header';
import type { Progress, rpcContract, SummaryView, ThreadView } from './contracts.ts';
import { clampTooltip, showXAxisLabel, xAxisStep } from './chart.tsx';
import { nearestScatterPoint } from './insights-view.tsx';
import { emptyCost } from './src/report.ts';
import { setGrouped, setPeriod, setUnit, type Days } from './src/period.ts';

afterEach(() => { act(() => { setPeriod(30); setGrouped(false); setUnit('cost'); }); });

const day = (index: number) => new Date(Date.UTC(2026, 2, 1 + index)).toISOString().slice(0, 10);

/** A summary whose total and day count name the period it covers. */
function summary(days: Days): SummaryView {
  return {
    total: { ...emptyCost(), usd: days, requests: 1 }, models: [], threads: [], byProvider: { 'claude-code': days },
    tokensByProvider: { 'claude-code': days * 1000 },
    days: Array.from({ length: days }, (_, index) => ({
      day: day(index), usd: 1, byProvider: { 'claude-code': 1 }, tokens: 1000, tokensByProvider: { 'claude-code': 1000 },
    })),
    pricesAt: null, firstDay: day(0), lastDay: day(days - 1), threadInfo: {}, threadCount: 0, projects: [],
    plans: [], monthUsd: 0, monthTokens: 0, monthUnpricedTokens: 0, firstAt: 1,
  };
}

const idle = { state: 'idle' as const, startedAt: null, finishedAt: null, error: null, files: 0, filesDone: 0, bytes: 0, bytesDone: 0, records: 0 };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

type Handlers = PluginRpcTestHandlers<typeof rpcContract>;
const unused = () => { throw new Error('Not used by this test.'); };

async function usagePage(summaryFor: (days: Days) => Promise<SummaryView>, extra: Partial<Handlers> = {}) {
  const app = await loadPluginApp(() => import('./app.tsx'));
  return renderSlot<PluginNavPanelProps, typeof rpcContract>(app.navPanels[0]!, { subPath: '' } as PluginNavPanelProps, {
    rpc: { summary: ({ days }) => summaryFor(days), progress: () => idle, insights: () => ({ points: [] }), thread: unused, series: unused, ...extra },
  });
}

const eyebrow = (slot: { container: HTMLElement }) => slot.container.querySelector('.cost-eyebrow')?.textContent;

test('a slow reply for an earlier period does not replace the period picked last', async () => {
  const replies = { 30: deferred<SummaryView>(), 7: deferred<SummaryView>(), 90: deferred<SummaryView>() };
  const slot = await usagePage(days => replies[days].promise);
  try {
    await act(async () => replies[30].resolve(summary(30)));
    await waitFor(() => expect(eyebrow(slot)).toBe('Last 30 days at API prices'));
    act(() => setPeriod(7));
    act(() => setPeriod(90));
    // The old figures stay, dimmed and labelled with their own period, while the new one loads.
    expect(eyebrow(slot)).toBe('Last 30 days at API prices');
    expect(slot.container.querySelector('.cost-column')?.getAttribute('aria-busy')).toBe('true');
    await act(async () => replies[90].resolve(summary(90)));
    await act(async () => replies[7].resolve(summary(7)));
    expect(eyebrow(slot)).toBe('Last 90 days at API prices');
    expect(slot.container.querySelectorAll('.cost-columns > li')).toHaveLength(90);
    expect(slot.container.querySelector('.cost-column')?.hasAttribute('aria-busy')).toBe(false);
  } finally { slot.lifecycle.unmount(); }
});

test('the page body offers the sub-thread switch for narrow headers and names the grouping it shows', async () => {
  const asked: boolean[] = [];
  const slot = await usagePage(async days => summary(days), { summary: ({ days, group }) => { asked.push(group === true); return summary(days); } });
  try {
    await waitFor(() => expect(eyebrow(slot)).toBe('Last 30 days at API prices'));
    const body = slot.getByRole('radiogroup', { name: 'Sub-threads' });
    fireEvent.click(within(body).getByRole('radio', { name: 'With sub-threads' }));
    await waitFor(() => expect(eyebrow(slot)).toBe('Last 30 days with sub-threads at API prices'));
    expect(within(body).getByRole('radio', { name: 'With sub-threads' }).getAttribute('aria-checked')).toBe('true');
    expect(asked).toEqual([false, true]);
  } finally { slot.lifecycle.unmount(); }
});

test('a period that fails keeps the shown figures, says so, and retries', async () => {
  let fail = true;
  const slot = await usagePage(async days => {
    if (days === 90 && fail) throw new Error('Database busy');
    return summary(days);
  });
  try {
    await waitFor(() => expect(eyebrow(slot)).toBe('Last 30 days at API prices'));
    act(() => setPeriod(90));
    const alert = await slot.findByRole('alert');
    expect(alert.textContent).toContain('The last 90 days could not load: Database busy. Showing the last 30 days.');
    expect(eyebrow(slot)).toBe('Last 30 days at API prices');
    fail = false;
    fireEvent.click(slot.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(eyebrow(slot)).toBe('Last 90 days at API prices'));
    expect(slot.queryByRole('alert')).toBeNull();
  } finally { slot.lifecycle.unmount(); }
});

test('a first load that fails offers a retry that sends one request while it runs', async () => {
  let calls = 0;
  const retry = deferred<SummaryView>();
  const slot = await usagePage(() => { calls += 1; return calls === 1 ? Promise.reject(new Error('Database busy')) : retry.promise; });
  try {
    const button = await slot.findByRole('button', { name: 'Retry' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(calls).toBe(2);
    expect(button.textContent).toBe('Retrying…');
    await act(async () => retry.resolve(summary(30)));
    await waitFor(() => expect(eyebrow(slot)).toBe('Last 30 days at API prices'));
  } finally { slot.lifecycle.unmount(); }
});

test('after a failed period, picking another says it is loading rather than repeating the old failure', async () => {
  const seven = deferred<SummaryView>();
  const slot = await usagePage(async days => {
    if (days === 90) throw new Error('Database busy.');
    return days === 7 ? seven.promise : summary(days);
  });
  try {
    await waitFor(() => expect(eyebrow(slot)).toBe('Last 30 days at API prices'));
    act(() => setPeriod(90));
    expect((await slot.findByRole('alert')).textContent).toContain('The last 90 days could not load: Database busy. Showing the last 30 days.');
    act(() => setPeriod(7));
    expect(slot.queryByRole('alert')).toBeNull();
    expect(slot.getByRole('status').textContent).toBe('Loading 7 days…');
    expect(slot.container.querySelector('.cost-column')?.getAttribute('aria-busy')).toBe('true');
    await act(async () => seven.resolve(summary(7)));
    expect(eyebrow(slot)).toBe('Last 7 days at API prices');
    expect(slot.queryByRole('status')).toBeNull();
  } finally { slot.lifecycle.unmount(); }
});

test('insights follow the period on screen, not one that failed', async () => {
  const asked: number[] = [];
  const slot = await usagePage(async days => {
    if (days === 90) throw new Error('Database busy');
    return summary(days);
  }, { insights: ({ days }) => { asked.push(days); return { points: [] }; } });
  try {
    await waitFor(() => expect(eyebrow(slot)).toBe('Last 30 days at API prices'));
    act(() => setPeriod(90));
    await slot.findByRole('alert');
    fireEvent.click(slot.getByRole('tab', { name: 'Insights' }));
    await slot.findByText('No BB threads used a model in this period.');
    expect(asked).toEqual([30]);
  } finally { slot.lifecycle.unmount(); }
});

test('retry keeps keyboard focus while it runs and after it fails again', async () => {
  const again = deferred<SummaryView>();
  let calls = 0;
  const slot = await usagePage(() => { calls += 1; return calls === 1 ? Promise.reject(new Error('Database busy')) : again.promise; });
  try {
    const button = await slot.findByRole('button', { name: 'Retry' });
    act(() => button.focus());
    fireEvent.click(button);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(button);
    await act(async () => again.reject(new Error('Database busy')));
    await waitFor(() => expect(button.textContent).toBe('Retry'));
    expect(document.activeElement).toBe(button);
    expect(slot.getByRole('alert').textContent).toContain('The last 30 days could not load: Database busy.');
  } finally { slot.lifecycle.unmount(); }
});

test('insights that fail say so instead of reporting no threads', async () => {
  const slot = await usagePage(async days => summary(days), { insights: () => { throw new Error('Database busy'); } });
  try {
    fireEvent.click(await slot.findByRole('tab', { name: 'Insights' }));
    expect((await slot.findByRole('alert')).textContent).toContain('Insights could not load.');
    expect(slot.queryByText('No BB threads used a model in this period.')).toBeNull();
  } finally { slot.lifecycle.unmount(); }
});

test('the daily chart is one tab stop, and arrow keys move between days', async () => {
  const slot = await usagePage(async days => summary(days));
  try {
    await waitFor(() => expect(slot.container.querySelectorAll('.cost-columns > li')).toHaveLength(30));
    const columns = Array.from(slot.container.querySelectorAll<HTMLElement>('.cost-columns > li'));
    expect(columns.filter(column => column.tabIndex === 0)).toEqual([columns[29]]);
    act(() => columns[29]!.focus());
    fireEvent.keyDown(columns[29]!, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(columns[28]);
    fireEvent.keyDown(columns[28]!, { key: 'Home' });
    expect(document.activeElement).toBe(columns[0]);
    expect(columns.filter(column => column.tabIndex === 0)).toEqual([columns[0]]);
  } finally { slot.lifecycle.unmount(); }
});

test('the chip reads "no price" for a thread whose models have no list price', async () => {
  const app = await loadPluginApp(() => import('./app.tsx'));
  const view: ThreadView = { ...emptyCost(), unpricedTokens: 5000, requests: 4, models: [], pricesAt: null, title: null };
  const slot = renderSlot<ThreadHeaderChipProps, typeof rpcContract>(app.threadHeaderActions[0]!,
    { threadId: 'thread-test', projectId: 'project-test', isCompactViewport: false }, { rpc: { thread: () => view, summary: unused, insights: unused, series: unused, progress: unused } });
  try {
    const chip = await slot.findByRole('button');
    expect(chip.textContent).toContain('no price');
    expect(chip.getAttribute('title')).toMatch(/^No list price · 4 requests\n/);
  } finally { slot.lifecycle.unmount(); }
});

test('the chart tooltip stays on the focused day when a new period replaces the columns', async () => {
  const ninety = deferred<SummaryView>();
  const slot = await usagePage(days => days === 90 ? ninety.promise : Promise.resolve(summary(days)));
  try {
    await waitFor(() => expect(slot.container.querySelectorAll('.cost-columns > li')).toHaveLength(30));
    const last = slot.container.querySelector<HTMLElement>('.cost-columns > li:last-child')!;
    act(() => last.focus());
    const tip = () => slot.container.querySelector('.cost-tooltip strong')?.textContent;
    const before = tip();
    act(() => setPeriod(90));
    // Both periods end on the same day, so the focused last day becomes column 90 of 90.
    const longer = summary(90);
    await act(async () => ninety.resolve({ ...longer, days: longer.days.map((value, index) => ({ ...value, day: day(index - 60) })), lastDay: day(29) }));
    const columns = Array.from(slot.container.querySelectorAll('.cost-columns > li'));
    expect(columns).toHaveLength(90);
    expect(tip()).toBe(before);
    expect(columns.findIndex(column => column.hasAttribute('data-active'))).toBe(89);
  } finally { slot.lifecycle.unmount(); }
});

test('a retry that fails again says so, and a retry that succeeds leaves focus in the page', async () => {
  let calls = 0;
  const slot = await usagePage(async days => {
    calls += 1;
    if (calls <= 3) throw new Error('Database busy');
    return summary(days);
  });
  try {
    const button = await slot.findByRole('button', { name: 'Retry' });
    act(() => button.focus());
    fireEvent.click(button);
    await waitFor(() => expect(slot.getByRole('alert').textContent).toContain('Still failing after 1 retry.'));
    fireEvent.click(button);
    await waitFor(() => expect(slot.getByRole('alert').textContent).toContain('Still failing after 2 retries.'));
    fireEvent.click(button);
    await waitFor(() => expect(eyebrow(slot)).toBe('Last 30 days at API prices'));
    await waitFor(() => expect(document.activeElement).toBe(slot.container.querySelector('.cost-column')));
  } finally { slot.lifecycle.unmount(); }
});

test('a thread card retry that succeeds moves focus to the card', async () => {
  let fail = true;
  const view: ThreadView = { ...emptyCost(), usd: 4.2, requests: 3, models: [], pricesAt: null, title: 'Plan the seed catalogue' };
  const app = await loadPluginApp(() => import('./app.tsx'));
  const slot = renderSlot<PluginNavPanelProps, typeof rpcContract>(app.navPanels[0]!, { subPath: 'thread/thread-test' } as PluginNavPanelProps, {
    rpc: { summary: ({ days }) => summary(days), progress: () => idle, insights: () => ({ points: [] }), series: () => ({ points: [], requests: 0, growth: null, tokenGrowth: null }),
      thread: () => { if (fail) throw new Error('Database busy'); return view; } },
  });
  try {
    const card = await waitFor(() => { const found = slot.container.querySelector<HTMLElement>('.cost-focus [role="alert"]'); expect(found).not.toBeNull(); return found!; });
    const button = within(card).getByRole('button', { name: 'Retry' });
    act(() => button.focus());
    fail = false;
    fireEvent.click(button);
    await slot.findByText('Plan the seed catalogue');
    await waitFor(() => expect(document.activeElement).toBe(slot.container.querySelector('.cost-focus')));
  } finally { slot.lifecycle.unmount(); }
});

test('a retry that a realtime refresh supersedes does not report a failure', async () => {
  const replies: ReturnType<typeof deferred<SummaryView>>[] = [];
  const slot = await usagePage(() => { const reply = deferred<SummaryView>(); replies.push(reply); return reply.promise; });
  try {
    await act(async () => replies[0]!.reject(new Error('Database busy')));
    const button = await slot.findByRole('button', { name: 'Retry' });
    fireEvent.click(button);
    await slot.emitRealtime('usage-changed', {});
    await act(async () => replies[1]!.reject(new Error('Database busy')));
    expect(slot.getByRole('alert').textContent).not.toContain('Still failing');
    await act(async () => replies[2]!.resolve(summary(30)));
    await waitFor(() => expect(eyebrow(slot)).toBe('Last 30 days at API prices'));
  } finally { slot.lifecycle.unmount(); }
});

test('two clicks in one task send one retry', async () => {
  let calls = 0;
  const slot = await usagePage(() => { calls += 1; return calls === 1 ? Promise.reject(new Error('Database busy')) : new Promise<SummaryView>(() => {}); });
  try {
    const button = await slot.findByRole('button', { name: 'Retry' });
    act(() => { button.click(); button.click(); });
    expect(calls).toBe(2);
  } finally { slot.lifecycle.unmount(); }
});

test('the retry focus home stops taking focus once focus leaves it', async () => {
  let calls = 0;
  const slot = await usagePage(async days => { calls += 1; if (calls === 1) throw new Error('Database busy'); return summary(days); });
  try {
    const button = await slot.findByRole('button', { name: 'Retry' });
    act(() => button.focus());
    fireEvent.click(button);
    const column = slot.container.querySelector<HTMLElement>('.cost-column')!;
    await waitFor(() => expect(document.activeElement).toBe(column));
    act(() => column.blur());
    expect(column.hasAttribute('tabindex')).toBe(false);
  } finally { slot.lifecycle.unmount(); }
});

test('a focused chart day that a period drops does not bring its tooltip back later', async () => {
  const slot = await usagePage(async days => summary(days));
  try {
    await waitFor(() => expect(slot.container.querySelectorAll('.cost-columns > li')).toHaveLength(30));
    // Fixture periods start on the same day, so the 7-day columns lack the 30th day.
    act(() => slot.container.querySelector<HTMLElement>('.cost-columns > li:last-child')!.focus());
    expect(slot.container.querySelector('.cost-tooltip')).not.toBeNull();
    act(() => setPeriod(7));
    await waitFor(() => expect(slot.container.querySelectorAll('.cost-columns > li')).toHaveLength(7));
    act(() => setPeriod(30));
    await waitFor(() => expect(slot.container.querySelectorAll('.cost-columns > li')).toHaveLength(30));
    expect(slot.container.querySelector('.cost-tooltip')).toBeNull();
  } finally { slot.lifecycle.unmount(); }
});

test('the chip keeps its estimate when a refresh fails, and an older reply never replaces a newer one', async () => {
  const app = await loadPluginApp(() => import('./app.tsx'));
  const view = (usd: number): ThreadView => ({ ...emptyCost(), usd, requests: 4, models: [], pricesAt: null, title: null });
  const replies: ReturnType<typeof deferred<ThreadView>>[] = [];
  const slot = renderSlot<ThreadHeaderChipProps, typeof rpcContract>(app.threadHeaderActions[0]!,
    { threadId: 'thread-test', projectId: 'project-test', isCompactViewport: false },
    { rpc: { thread: () => { const reply = deferred<ThreadView>(); replies.push(reply); return reply.promise; }, summary: unused, insights: unused, series: unused, progress: unused } });
  try {
    await waitFor(() => expect(replies).toHaveLength(1));
    await act(async () => replies[0]!.resolve(view(4.2)));
    expect((await slot.findByRole('button')).textContent).toContain('$4.20');
    await slot.emitRealtime('usage-changed', {});
    await act(async () => replies[1]!.reject(new Error('Database busy')));
    expect(slot.getByRole('button').textContent).toContain('$4.20');
    await slot.emitRealtime('usage-changed', {});
    await slot.emitRealtime('usage-changed', {});
    await act(async () => replies[3]!.resolve(view(6.5)));
    await act(async () => replies[2]!.resolve(view(5.1)));
    expect(slot.getByRole('button').textContent).toContain('$6.50');
  } finally { slot.lifecycle.unmount(); }
});

test('switching between cost and tokens updates summary, chart, tables and insights without re-fetching', async () => {
  let summaryCalls = 0;
  let insightCalls = 0;
  const view: SummaryView = {
    total: {
      usd: 12.5, requests: 100, unpricedTokens: 4_000_000, lastAt: 1000,
      parts: { input: 2, cacheRead: 3, cacheWrite: 1.5, output: 6, other: 0 },
      tokens: { input: 500_000, cacheRead: 9_000_000, cacheWrite: 500_000, output: 200_000 },
    },
    byProvider: { 'claude-code': 12.5 },
    tokensByProvider: { 'claude-code': 6_200_000, antigravity: 4_000_000 },
    days: [{
      day: day(0), usd: 12.5, byProvider: { 'claude-code': 12.5 },
      tokens: 10_200_000, tokensByProvider: { 'claude-code': 6_200_000, antigravity: 4_000_000 },
    }],
    models: [
      {
        provider: 'claude-code', model: 'claude-opus-5-5', priced: true, usd: 12.5, requests: 60, unpricedTokens: 0, lastAt: 1000,
        parts: { input: 2, cacheRead: 3, cacheWrite: 1.5, output: 6, other: 0 },
        tokens: { input: 200_000, cacheRead: 5_500_000, cacheWrite: 300_000, output: 200_000 },
      },
      {
        provider: 'antigravity', model: 'gemini-internal', priced: false, usd: 0, requests: 40, unpricedTokens: 4_000_000, lastAt: 1000,
        parts: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, other: 0 },
        tokens: { input: 300_000, cacheRead: 3_500_000, cacheWrite: 200_000, output: 0 },
      },
    ],
    threads: [
      {
        threadId: 'thr-priced', cwd: null, providers: ['claude-code'], usd: 12.5, requests: 60, unpricedTokens: 0, lastAt: 1000,
        parts: { input: 2, cacheRead: 3, cacheWrite: 1.5, output: 6, other: 0 },
        tokens: { input: 200_000, cacheRead: 1_500_000, cacheWrite: 300_000, output: 200_000 },
      },
      {
        threadId: 'thr-unpriced', cwd: null, providers: ['antigravity'], usd: 0, requests: 40, unpricedTokens: 8_000_000, lastAt: 1000,
        parts: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, other: 0 },
        tokens: { input: 300_000, cacheRead: 7_500_000, cacheWrite: 200_000, output: 0 },
      },
    ],
    threadInfo: {
      'thr-priced': { title: 'Priced thread', projectName: 'Alpha', provider: 'claude-code' },
      'thr-unpriced': { title: 'Unpriced thread', projectName: 'Beta', provider: 'antigravity' },
    },
    threadCount: 2,
    projects: [],
    plans: [],
    pricesAt: null,
    firstDay: day(0),
    lastDay: day(0),
    monthUsd: 12.5,
    monthTokens: 10_200_000,
    monthUnpricedTokens: 4_000_000,
    firstAt: 1,
  };
  const slot = await usagePage(async () => { summaryCalls += 1; return view; }, {
    insights: () => {
      insightCalls += 1;
      return {
        points: [
          { threadId: 'thr-priced', title: 'Priced thread', provider: 'claude-code', usd: 12.5, tokens: 2_200_000, requests: 60, turns: 4, peakContext: 80_000, subThreads: 0 },
          { threadId: 'thr-unpriced', title: 'Unpriced thread', provider: 'antigravity', usd: 0, tokens: 8_000_000, requests: 40, turns: 3, peakContext: 90_000, subThreads: 0 },
        ],
      };
    },
  });
  try {
    await waitFor(() => expect(eyebrow(slot)).toBe('Last 30 days at API prices'));
    expect(slot.container.querySelector('.cost-hero > strong')?.textContent).toBe('$12.50');
    expect(slot.container.querySelector('.cost-summary .cost-tiles')).toBeNull();
    expect(slot.container.querySelector('.cost-split')).toBeNull();
    expect(slot.container.querySelector('.cost-summary-line')?.textContent).toBe('$12.50 a day · 100 requests · 10.2M tokens');
    expect(slot.container.querySelector('.cost-summary-plan')?.textContent).toContain('This month $12.50');
    expect(slot.container.querySelector('.cost-unpriced')?.textContent).toBe('Excludes 1 unpriced model · 39% of tokens · gemini-internal');
    expect(slot.container.querySelector('.cost-legend')?.textContent).toContain('Claude Code 100%');
    expect(slot.container.querySelector('tbody .bbp-meter[data-size="sm"]')).not.toBeNull();
    const firstRowCost = () => slot.container.querySelector('tbody tr .cost-title')?.textContent;
    expect(firstRowCost()).toBe('Priced thread');

    const measure = slot.getByRole('radiogroup', { name: 'Measure' });
    fireEvent.click(within(measure).getByRole('radio', { name: 'Tokens' }));

    expect(eyebrow(slot)).toBe('Last 30 days');
    expect(slot.container.querySelector('.cost-hero > strong')?.textContent).toBe('10.2M');
    expect(slot.container.querySelector('.cost-summary-line')?.textContent).toBe('10.2M a day · 100 requests · 90% prompt cached · 1.2M non-cached');
    expect(slot.container.querySelector('.cost-unpriced')).toBeNull();
    expect(slot.container.querySelector('.cost-legend')?.textContent).toContain('Claude Code 61%');
    expect(slot.container.querySelector('.cost-legend')?.textContent).toContain('Antigravity 39%');
    expect(slot.container.querySelector('.cost-columns > li')?.getAttribute('aria-label')).toContain('10.2M');
    // Unpriced thread with more tokens moves to the top in token mode.
    expect(firstRowCost()).toBe('Unpriced thread');
    expect(summaryCalls).toBe(1);

    fireEvent.click(slot.getByRole('tab', { name: 'Models' }));
    expect(slot.container.textContent).toContain('Where the tokens go');
    expect(slot.container.textContent).not.toContain('Not in the price file');

    fireEvent.click(slot.getByRole('tab', { name: 'Insights' }));
    await waitFor(() => expect(slot.container.textContent).toContain('How thread tokens spread'));
    expect(slot.container.querySelectorAll('.cost-dot')).toHaveLength(2);
    expect(insightCalls).toBe(1);

    // Flipping back to cost stays instant without new RPC calls and drops the $0 thread from the log scatter.
    fireEvent.click(within(measure).getByRole('radio', { name: 'Cost' }));
    expect(slot.container.textContent).toContain('How thread costs spread');
    expect(slot.container.querySelectorAll('.cost-dot')).toHaveLength(1);
    expect(summaryCalls).toBe(1);
    expect(insightCalls).toBe(1);
  } finally { slot.lifecycle.unmount(); }
});

test('the thread header chip stays on cost when the Usage page switches to tokens', async () => {
  act(() => setUnit('tokens'));
  const app = await loadPluginApp(() => import('./app.tsx'));
  const view: ThreadView = {
    ...emptyCost(), usd: 4.2, requests: 3,
    tokens: { input: 1000, cacheRead: 900_000, cacheWrite: 0, output: 5000 },
    models: [], pricesAt: null, title: null,
  };
  const slot = renderSlot<ThreadHeaderChipProps, typeof rpcContract>(app.threadHeaderActions[0]!,
    { threadId: 'thread-test', projectId: 'project-test', isCompactViewport: false },
    { rpc: { thread: () => view, summary: unused, insights: unused, series: unused, progress: unused } });
  try {
    expect((await slot.findByRole('button')).textContent).toContain('$4.20');
  } finally { slot.lifecycle.unmount(); }
});

test('the focused thread card and growth sparkline switch to tokens', async () => {
  act(() => setUnit('tokens'));
  const view: ThreadView = {
    usd: 4.2, requests: 20, unpricedTokens: 0, lastAt: 1000,
    parts: { input: 0.5, cacheRead: 1.5, cacheWrite: 0.2, output: 2.0, other: 0 },
    tokens: { input: 100_000, cacheRead: 4_500_000, cacheWrite: 200_000, output: 200_000 },
    models: [{
      provider: 'claude-code', model: 'claude-opus-5-5', priced: true, usd: 4.2, requests: 20, unpricedTokens: 0, lastAt: 1000,
      parts: { input: 0.5, cacheRead: 1.5, cacheWrite: 0.2, output: 2.0, other: 0 },
      tokens: { input: 100_000, cacheRead: 4_500_000, cacheWrite: 200_000, output: 200_000 },
    }],
    pricesAt: null, title: 'Refactor ledger',
  };
  const app = await loadPluginApp(() => import('./app.tsx'));
  const slot = renderSlot<PluginNavPanelProps, typeof rpcContract>(app.navPanels[0]!, { subPath: 'thread/thread-test' } as PluginNavPanelProps, {
    rpc: {
      summary: ({ days }) => summary(days), progress: () => idle, insights: () => ({ points: [] }), thread: () => view,
      series: () => ({
        requests: 20, growth: 1.8, tokenGrowth: 2.4,
        points: [{ index: 1, usd: 0.1, tokens: 100_000 }, { index: 20, usd: 0.3, tokens: 400_000 }],
      }),
    },
  });
  try {
    await slot.findByText('Refactor ledger');
    const card = slot.container.querySelector('.cost-focus')!;
    const caption = await waitFor(() => {
      const el = card.querySelector('.cost-growth figcaption');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(card.querySelector('.cost-focus-head strong')?.textContent).toBe('5.0M');
    expect(card.querySelector('.cost-focus-head')?.textContent).toContain('opus-5-5');
    expect(card.querySelector('.cost-focus-head')?.textContent).toContain('20 requests');
    expect(card.querySelector('.cost-focus-models')).toBeNull();
    expect(card.textContent).toContain('Cache read 4.5M');
    expect(caption.firstElementChild?.textContent).toBe('The last tenth used 2.4× the first');
    expect(caption.textContent).toContain('Tokens per request');
    expect(caption.textContent).not.toContain('across 20 requests');
    expect(card.querySelector('.cost-growth-axis')).toBeNull();
    expect(card.textContent).not.toContain('Request 1');
    expect(card.querySelector('.cost-growth-max')?.textContent).toBe('Peak 400k');
  } finally { slot.lifecycle.unmount(); }
});

test('summary shows plan comparison, hides unpriced at zero, and puts provider percentages in the chart caption', async () => {
  const base = summary(30);
  const rich: SummaryView = {
    ...base,
    total: {
      ...base.total,
      usd: 486.42,
      requests: 1420,
      unpricedTokens: 0,
      tokens: { input: 6_200_000, output: 1_900_000, cacheRead: 88_400_000, cacheWrite: 5_100_000 },
    },
    byProvider: { 'claude-code': 312.4, codex: 121.8, antigravity: 52.22 },
    plans: [{ name: 'Claude Max', usd: 200 }, { name: 'ChatGPT Plus', usd: 20 }],
    monthUsd: 486.42,
    monthTokens: 101_600_000,
    pricesAt: Date.now() - 3_600_000,
  };
  const slot = await usagePage(async () => rich);
  try {
    await waitFor(() => expect(slot.container.querySelector('.cost-hero > strong')?.textContent).toBe('$486.42'));
    expect(slot.container.querySelector('.cost-summary-line')?.textContent).toBe('$16.21 a day · 1,420 requests · 101.6M tokens');
    expect(slot.container.querySelector('.cost-summary-plan')?.textContent).toBe('This month $486.42 · 2.2× your $220 of plans');
    expect(slot.container.querySelector('.cost-unpriced')).toBeNull();
    expect(slot.container.textContent).not.toContain('Unpriced');
    const legend = slot.container.querySelector('.cost-legend')?.textContent ?? '';
    expect(legend).toContain('Claude Code 64%');
    expect(legend).toContain('Codex 25%');
    expect(legend).toContain('Antigravity 11%');
    const footer = slot.container.querySelector('.cost-footer')?.textContent ?? '';
    expect(footer).toContain('LiteLLM prices');
    expect(footer).toContain('History since');
    expect(footer).not.toContain('Subscriptions do not bill');
  } finally { slot.lifecycle.unmount(); }
});

test('focused thread card keeps the model list when two or more models ran', async () => {
  const view: ThreadView = {
    usd: 10, requests: 12, unpricedTokens: 0, lastAt: 1000,
    parts: { input: 2, cacheRead: 3, cacheWrite: 1, output: 4, other: 0 },
    tokens: { input: 100_000, cacheRead: 1_000_000, cacheWrite: 50_000, output: 50_000 },
    models: [
      {
        provider: 'claude-code', model: 'claude-opus-5-6', priced: true, usd: 7, requests: 8, unpricedTokens: 0, lastAt: 1000,
        parts: { input: 1, cacheRead: 2, cacheWrite: 1, output: 3, other: 0 },
        tokens: { input: 70_000, cacheRead: 700_000, cacheWrite: 40_000, output: 40_000 },
      },
      {
        provider: 'codex', model: 'gpt-6.3-astra', priced: true, usd: 3, requests: 4, unpricedTokens: 0, lastAt: 1000,
        parts: { input: 1, cacheRead: 1, cacheWrite: 0, output: 1, other: 0 },
        tokens: { input: 30_000, cacheRead: 300_000, cacheWrite: 10_000, output: 10_000 },
      },
    ],
    pricesAt: null, title: 'Multi-model thread',
  };
  const app = await loadPluginApp(() => import('./app.tsx'));
  const slot = renderSlot<PluginNavPanelProps, typeof rpcContract>(app.navPanels[0]!, { subPath: 'thread/thread-multi' } as PluginNavPanelProps, {
    rpc: {
      summary: ({ days }) => summary(days), progress: () => idle, insights: () => ({ points: [] }), thread: () => view,
      series: () => ({ requests: 12, growth: 1.8, tokenGrowth: 2.0, points: [{ index: 1, usd: 0.5, tokens: 50_000 }, { index: 12, usd: 1.0, tokens: 100_000 }] }),
    },
  });
  try {
    await slot.findByText('Multi-model thread');
    const card = slot.container.querySelector('.cost-focus')!;
    const caption = await waitFor(() => {
      const el = card.querySelector('.cost-growth figcaption');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(card.querySelector('.cost-focus-model')).toBeNull();
    expect(card.querySelectorAll('.cost-focus-models > li')).toHaveLength(2);
    expect(caption.firstElementChild?.textContent).toBe('The last tenth cost 1.8× the first');
    expect(caption.textContent).toContain('Cost per request across 12 requests');
  } finally { slot.lifecycle.unmount(); }
});

test('tooltip clamps inside narrow plots and flips at the midpoint', async () => {
  // 390px phone: card plot width is ~328px, tooltip ~180px. Columns 15..18 of 30 must stay inside [4, 324].
  for (let i = 0; i < 30; i += 1) {
    const fraction = (i + 0.5) / 30;
    const anchor = 48 + (328 - 48) * fraction;
    const left = clampTooltip(anchor, 328, 180, fraction >= 0.5);
    expect(left).toBeGreaterThanOrEqual(4);
    expect(left + 180).toBeLessThanOrEqual(324);
  }
  const slot = await usagePage(async days => summary(days));
  try {
    await waitFor(() => expect(slot.container.querySelectorAll('.cost-columns > li')).toHaveLength(30));
    const columns = slot.container.querySelectorAll<HTMLElement>('.cost-columns > li');
    fireEvent.mouseEnter(columns[15]!);
    const tip = slot.container.querySelector('.cost-tooltip')!;
    expect(tip.getAttribute('role')).toBe('tooltip');
    expect(tip.getAttribute('data-edge')).toBe('end');
    expect(columns[15]!.getAttribute('aria-describedby')).toBe(tip.id);
    fireEvent.mouseEnter(columns[14]!);
    expect(slot.container.querySelector('.cost-tooltip')?.hasAttribute('data-edge')).toBe(false);
  } finally { slot.lifecycle.unmount(); }
});

test('share bars scale to the period total and print the share percentage', async () => {
  const base = summary(30);
  const view: SummaryView = {
    ...base,
    total: { ...base.total, usd: 486.42, requests: 200 },
    threads: [{
      threadId: 'thr-1', cwd: null, providers: ['claude-code'], usd: 42.85, requests: 94, unpricedTokens: 0, lastAt: 1000,
      parts: { input: 4, cacheRead: 18, cacheWrite: 6, output: 14.85, other: 0 },
      tokens: { input: 100_000, cacheRead: 2_000_000, cacheWrite: 100_000, output: 100_000 },
    }],
    threadInfo: { 'thr-1': { title: 'Checkout flow', projectName: 'web', provider: 'claude-code' } },
    threadCount: 1,
    projects: [{
      key: 'web', name: 'web', projectId: 'proj-1', threads: 1, outsideUsd: 0, outsideTokens: 0, providers: ['claude-code'],
      usd: 243.21, requests: 100, unpricedTokens: 0, lastAt: 1000,
      parts: { input: 20, cacheRead: 100, cacheWrite: 30, output: 93.21, other: 0 },
      tokens: { input: 500_000, cacheRead: 10_000_000, cacheWrite: 500_000, output: 500_000 },
    }],
  };
  const slot = await usagePage(async () => view);
  try {
    await slot.findByText('Checkout flow');
    const threadFill = slot.container.querySelector<HTMLElement>('tbody .cost-share > i')!;
    expect(parseFloat(threadFill.style.width)).toBeCloseTo((42.85 / 486.42) * 100, 1);
    expect(slot.container.querySelector('tbody .cost-share-pct')?.textContent).toBe('9%');

    fireEvent.click(slot.getByRole('tab', { name: 'Projects' }));
    const projectFill = slot.container.querySelector<HTMLElement>('tbody .cost-share > i')!;
    expect(parseFloat(projectFill.style.width)).toBeCloseTo(50, 1);
    expect(slot.container.querySelector('tbody .cost-share-pct')?.textContent).toBe('50%');
  } finally { slot.lifecycle.unmount(); }
});

test('daily average divides by recorded history days since firstAt', async () => {
  const base = summary(30);
  // History began 3 days before the last day in the 30-day window (2026-03-28..2026-03-30 => 3 days).
  const firstAt = new Date(2026, 2, 28, 10, 0, 0).getTime();
  const view: SummaryView = { ...base, total: { ...base.total, usd: 30, requests: 10 }, firstAt };
  const slot = await usagePage(async () => view);
  try {
    await waitFor(() => expect(slot.container.querySelector('.cost-hero > strong')?.textContent).toBe('$30.00'));
    expect(slot.container.querySelector('.cost-summary-line')?.textContent).toContain('$10.00 a day');
  } finally { slot.lifecycle.unmount(); }
});

test('focused thread card loads independently of summary, shows no price for unpriced threads, and keeps data on refresh error', async () => {
  const sum = deferred<SummaryView>();
  const thr = deferred<ThreadView>();
  const app = await loadPluginApp(() => import('./app.tsx'));
  let failThread = false;
  let calls = 0;
  const unpricedView: ThreadView = {
    ...emptyCost(), usd: 0, unpricedTokens: 500_000, requests: 4,
    tokens: { input: 100_000, cacheRead: 300_000, cacheWrite: 50_000, output: 50_000 },
    models: [{
      provider: 'antigravity', model: 'gemini-internal', priced: false, usd: 0, unpricedTokens: 500_000, requests: 4, lastAt: 1000,
      parts: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, other: 0 },
      tokens: { input: 100_000, cacheRead: 300_000, cacheWrite: 50_000, output: 50_000 },
    }],
    pricesAt: null, title: 'Internal model thread',
  };
  const slot = renderSlot<PluginNavPanelProps, typeof rpcContract>(app.navPanels[0]!, { subPath: 'thread/thr-u' } as PluginNavPanelProps, {
    rpc: {
      summary: () => sum.promise,
      progress: () => idle,
      insights: () => ({ points: [] }),
      series: () => ({ requests: 4, growth: null, tokenGrowth: null, points: [{ index: 1, usd: 0, tokens: 100_000 }, { index: 4, usd: 0, tokens: 200_000 }] }),
      thread: () => { calls += 1; return calls === 1 ? thr.promise : failThread ? Promise.reject(new Error('offline')) : Promise.resolve(unpricedView); },
    },
  });
  try {
    // Card reserves space while both summary and thread are still loading.
    expect(slot.container.querySelector('.cost-focus-loading')).not.toBeNull();
    // Summary fails, yet the thread card resolves and renders its own headline.
    await act(async () => sum.reject(new Error('Summary offline')));
    await act(async () => thr.resolve(unpricedView));
    await slot.findByText('Internal model thread');
    const card = slot.container.querySelector('.cost-focus')!;
    expect(card.querySelector('.cost-focus-head strong')?.textContent).toBe('no price');
    expect(card.querySelector('.cost-focus-head')?.textContent).not.toContain('$0.00');
    // Unpriced threads must not draw a flat $0 cost sparkline with an invented peak in Cost mode.
    expect(card.querySelector('.cost-growth')).toBeNull();
    // Switching to Tokens shows the real token sparkline and peak.
    act(() => setUnit('tokens'));
    expect(card.querySelector('.cost-growth-max')?.textContent).toBe('Peak 200k');
    act(() => setUnit('cost'));
    expect(card.querySelector('.cost-growth')).toBeNull();
    // Close button carries a tooltip.
    expect(card.querySelector('button[aria-label="Show all usage"]')?.getAttribute('title')).toBe('Show all usage');
    // A failed refresh keeps the loaded thread visible and offers Retry.
    failThread = true;
    await slot.emitRealtime('usage-changed', {});
    await waitFor(() => expect(within(card as HTMLElement).getByRole('alert').textContent).toContain('could not refresh'));
    expect(card.textContent).toContain('Internal model thread');
  } finally { slot.lifecycle.unmount(); }
});

test('backfill progress polls while running and surfaces failures in footer and empty states', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.UTC(2026, 2, 30, 12, 0, 0));
  let step = 0;
  const stages: Progress[] = [
    { ...idle, state: 'running', bytes: 1000, bytesDone: 100, records: 12 },
    { ...idle, state: 'running', bytes: 1000, bytesDone: 600, records: 74 },
    { ...idle, state: 'failed', finishedAt: Date.UTC(2026, 2, 30, 10, 0, 0), error: 'Host unreachable', bytes: 1000, bytesDone: 600, records: 74 },
  ];
  const slot = await usagePage(async days => summary(days), {
    progress: () => stages[Math.min(step++, stages.length - 1)]!,
  });
  try {
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(slot.container.querySelector('.cost-footer')?.textContent).toContain('Backfill 10% · 12 requests');
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(slot.container.querySelector('.cost-footer')?.textContent).toContain('Backfill 60% · 74 requests');
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    const failedEl = slot.container.querySelector('.cost-footer-failed')!;
    expect(failedEl.textContent).toBe('Last backfill failed 2h ago: Host unreachable. Run bb cost backfill to try again.');
    expect(failedEl.getAttribute('role')).toBeNull();
  } finally {
    slot.lifecycle.unmount();
    vi.useRealTimers();
  }

  // Empty state also reports a failed backfill.
  const emptyView: SummaryView = { ...summary(30), firstAt: null };
  const emptySlot = await usagePage(async () => emptyView, {
    progress: () => ({ ...idle, state: 'failed', error: 'Disk full.' }),
  });
  try {
    expect((await emptySlot.findByRole('alert')).textContent).toContain('Last backfill failed: Disk full.');
  } finally { emptySlot.lifecycle.unmount(); }
});

test('scatter dots, radio groups and tabs support keyboard navigation, and models shows an empty state', async () => {
  const slot = await usagePage(async days => ({
    ...summary(days),
    total: { ...summary(days).total, unpricedTokens: 500_000, tokens: { input: 500_000, cacheRead: 0, cacheWrite: 0, output: 0 } },
    models: Array.from({ length: 5 }, (_, i) => ({
      provider: 'antigravity' as const, model: `model-${i + 1}`, priced: false, usd: 0, unpricedTokens: 100_000, requests: 1, lastAt: 1000,
      parts: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, other: 0 },
      tokens: { input: 100_000, cacheRead: 0, cacheWrite: 0, output: 0 },
    })),
  }), {
    insights: () => ({
      points: [
        { threadId: 'thr-long', title: 'Long thread', provider: 'codex', usd: 12, tokens: 2_000_000, requests: 40, turns: 6, peakContext: 120_000, subThreads: 0 },
        { threadId: 'thr-short', title: 'Short thread', provider: 'claude-code', usd: 2, tokens: 300_000, requests: 5, turns: 1, peakContext: 30_000, subThreads: 0 },
      ],
    }),
  });
  try {
    await waitFor(() => expect(eyebrow(slot)).toBe('Last 30 days at API prices'));
    // All 5 unpriced models render inline without truncating behind a title.
    expect(slot.container.querySelector('.cost-unpriced')?.textContent).toContain('model-5');

    // Radio group arrow key switches measure.
    const measure = slot.getByRole('radiogroup', { name: 'Measure' });
    const costRadio = within(measure).getByRole('radio', { name: 'Cost' });
    expect(costRadio.tabIndex).toBe(0);
    expect(within(measure).getByRole('radio', { name: 'Tokens' }).tabIndex).toBe(-1);
    fireEvent.keyDown(measure, { key: 'ArrowRight' });
    expect(within(measure).getByRole('radio', { name: 'Tokens' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.keyDown(measure, { key: 'ArrowLeft' });
    expect(costRadio.getAttribute('aria-checked')).toBe('true');

    // Tablist arrow key moves to Projects and links tabpanel; only the active tab sets aria-controls.
    const tablist = slot.getByRole('tablist', { name: 'Breakdown' });
    expect(slot.getByRole('tab', { name: 'Threads' }).getAttribute('aria-controls')).toBe('cost-panel-threads');
    expect(slot.getByRole('tab', { name: 'Projects' }).getAttribute('aria-controls')).toBeNull();
    // Up/Down must not switch tabs (left to scroll).
    fireEvent.keyDown(tablist, { key: 'ArrowDown' });
    expect(slot.getByRole('tab', { name: 'Threads' }).getAttribute('aria-selected')).toBe('true');
    // Alt+ArrowRight must not switch tabs or measures.
    fireEvent.keyDown(tablist, { key: 'ArrowRight', altKey: true });
    expect(slot.getByRole('tab', { name: 'Threads' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(measure, { key: 'ArrowRight', altKey: true });
    expect(costRadio.getAttribute('aria-checked')).toBe('true');
    fireEvent.keyDown(tablist, { key: 'ArrowRight' });
    expect(slot.getByRole('tab', { name: 'Projects' }).getAttribute('aria-selected')).toBe('true');
    expect(slot.getByRole('tab', { name: 'Projects' }).getAttribute('aria-controls')).toBe('cost-panel-projects');
    expect(slot.getByRole('tab', { name: 'Threads' }).getAttribute('aria-controls')).toBeNull();
    expect(slot.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe('cost-tab-projects');

    // Insights scatter dots are keyboard focusable and navigable left-to-right.
    fireEvent.click(slot.getByRole('tab', { name: 'Insights' }));
    await waitFor(() => expect(slot.container.querySelectorAll('.cost-dot-group')).toHaveLength(2));
    expect(slot.container.textContent).not.toContain('Click a dot');
    const dots = Array.from(slot.container.querySelectorAll<SVGGElement>('.cost-dot-group'));
    const tabStop = dots.find(dot => dot.getAttribute('tabindex') === '0')!;
    expect(tabStop.getAttribute('aria-label')).toContain('Short thread');
    act(() => tabStop.focus());
    expect(slot.container.querySelector('.cost-scatter-tip')?.getAttribute('role')).toBe('tooltip');
    fireEvent.keyDown(tabStop, { key: 'ArrowRight' });
    expect(document.activeElement?.getAttribute('aria-label')).toContain('Long thread');
  } finally { slot.lifecycle.unmount(); }

  // Models tab empty state.
  const emptyModels = await usagePage(async days => summary(days));
  try {
    await waitFor(() => expect(eyebrow(emptyModels)).toBe('Last 30 days at API prices'));
    fireEvent.click(emptyModels.getByRole('tab', { name: 'Models' }));
    expect(emptyModels.getByText('No usage in this period.')).not.toBeNull();
  } finally { emptyModels.lifecycle.unmount(); }
});

test.each([
  ['more unpriced usage than the period', 9_000, 'This month $40.00 (partial pricing)'],
  ['only the unpriced usage the period already names', 5_000, 'This month $40.00'],
  ['less unpriced usage than a period that began last month', 2_000, 'This month $40.00'],
])('a month with %s says so beside its own amount', async (_, monthUnpricedTokens, line) => {
  const base = summary(30);
  const slot = await usagePage(async () => ({
    ...base, monthUsd: 40, monthTokens: 100_000, monthUnpricedTokens,
    total: { ...base.total, unpricedTokens: 5_000, tokens: { input: 50_000, cacheRead: 0, cacheWrite: 0, output: 0 } },
    models: [{ ...emptyCost(), provider: 'antigravity', model: 'model-a', priced: false, unpricedTokens: 5_000, requests: 1, lastAt: 1000 }],
  }));
  const month = () => slot.container.querySelector('.cost-summary-plan')?.textContent;
  try {
    await waitFor(() => expect(month()).toBe(line));
    expect(slot.container.querySelector('.cost-unpriced')?.textContent).toContain('model-a');
    // Tokens mode has no line that names unpriced models, so any exclusion shows.
    act(() => setUnit('tokens'));
    expect(month()).toBe('This month 100k · $40.00 at API prices (partial pricing)');
  } finally { slot.lifecycle.unmount(); }
});

test('all-unpriced summary shows no price and omits daily and plan figures, and unconfigured plans omit the settings prompt', async () => {
  const base = summary(30);
  const unpriced: SummaryView = {
    ...base,
    total: {
      ...emptyCost(), usd: 0, requests: 12, unpricedTokens: 4_000_000,
      tokens: { input: 500_000, cacheRead: 3_000_000, cacheWrite: 200_000, output: 300_000 },
    },
    byProvider: {},
    tokensByProvider: { antigravity: 4_000_000 },
    models: [{
      provider: 'antigravity', model: 'gemini-internal', priced: false, usd: 0, requests: 12, unpricedTokens: 4_000_000, lastAt: 1000,
      parts: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, other: 0 },
      tokens: { input: 500_000, cacheRead: 3_000_000, cacheWrite: 200_000, output: 300_000 },
    }],
    plans: [{ name: 'Claude Max', usd: 200 }],
    monthUsd: 0,
    monthTokens: 4_000_000,
    historyDay: day(27),
  };
  const slot = await usagePage(async () => unpriced);
  try {
    await waitFor(() => expect(slot.container.querySelector('.cost-hero > strong')?.textContent).toBe('no price'));
    expect(slot.container.querySelector('.cost-summary-line')?.textContent).toBe('12 requests · 4.0M tokens');
    expect(slot.container.querySelector('.cost-summary-plan')).toBeNull();
    expect(slot.container.querySelector('.cost-unpriced')?.textContent).toContain('Unpriced 100% of tokens');
    expect(slot.container.textContent).not.toContain('$0.00');
    expect(slot.container.textContent).not.toContain('0.0×');
    // Switching to Tokens shows the real token totals and omits "$0.00 at API prices".
    act(() => setUnit('tokens'));
    expect(slot.container.querySelector('.cost-hero > strong')?.textContent).toBe('4.0M');
    expect(slot.container.querySelector('.cost-summary-plan')?.textContent).toBe('This month 4.0M');
    act(() => setUnit('cost'));
  } finally { slot.lifecycle.unmount(); }

  // Priced period without plans omits the standing settings nag and respects server historyDay.
  const noPlans: SummaryView = {
    ...base,
    total: { ...base.total, usd: 30, requests: 10 },
    plans: [],
    monthUsd: 30,
    monthTokens: 100_000,
    historyDay: day(27),
  };
  const slot2 = await usagePage(async () => noPlans);
  try {
    await waitFor(() => expect(slot2.container.querySelector('.cost-hero > strong')?.textContent).toBe('$30.00'));
    expect(slot2.container.querySelector('.cost-summary-line')?.textContent).toContain('$10.00 a day');
    expect(slot2.container.querySelector('.cost-summary-plan')?.textContent).toBe('This month $30.00');
    expect(slot2.container.textContent).not.toContain('Add plan prices in settings');
  } finally { slot2.lifecycle.unmount(); }
});

test('x-axis spacing avoids label collisions on narrow touch widths and steady growth avoids repeating the measure label', async () => {
  // 360px phone (~298px plot) and 390px phone (~328px plot) widen 30-day labels to 14-day cadence so dates stay well apart.
  expect(xAxisStep(30, 298)).toBe(14);
  expect(xAxisStep(30, 328)).toBe(14);
  expect(xAxisStep(30, 960)).toBe(7);
  expect(xAxisStep(90, 298)).toBe(42);
  expect(xAxisStep(7, 298)).toBe(3);
  const shown360 = Array.from({ length: 30 }, (_, i) => i).filter(i => showXAxisLabel(i, 30, 298));
  expect(shown360).toEqual([0, 14, 29]);

  // Steady growth caption does not repeat "Cost per request".
  const view: ThreadView = {
    usd: 4.2, requests: 20, unpricedTokens: 0, lastAt: 1000,
    parts: { input: 1, cacheRead: 1, cacheWrite: 1, output: 1.2, other: 0 },
    tokens: { input: 100_000, cacheRead: 100_000, cacheWrite: 100_000, output: 100_000 },
    models: [{
      provider: 'claude-code', model: 'claude-opus-5-5', priced: true, usd: 4.2, requests: 20, unpricedTokens: 0, lastAt: 1000,
      parts: { input: 1, cacheRead: 1, cacheWrite: 1, output: 1.2, other: 0 },
      tokens: { input: 100_000, cacheRead: 100_000, cacheWrite: 100_000, output: 100_000 },
    }],
    pricesAt: null, title: 'Steady thread',
  };
  const app = await loadPluginApp(() => import('./app.tsx'));
  const slot = renderSlot<PluginNavPanelProps, typeof rpcContract>(app.navPanels[0]!, { subPath: 'thread/thr-steady' } as PluginNavPanelProps, {
    rpc: {
      summary: ({ days }) => summary(days), progress: () => idle, insights: () => ({ points: [] }), thread: () => view,
      series: () => ({
        requests: 20, growth: 1.02, tokenGrowth: 1.0,
        points: [{ index: 1, usd: 0.2, tokens: 20_000 }, { index: 20, usd: 0.21, tokens: 20_000 }],
      }),
    },
  });
  try {
    await slot.findByText('Steady thread');
    const caption = await waitFor(() => {
      const el = slot.container.querySelector('.cost-growth figcaption');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(caption.textContent).toBe('Steady cost per request');
  } finally { slot.lifecycle.unmount(); }
});

test('insights excludes unpriced threads in Cost mode, drops explanatory prose, and touch taps inspect before opening', async () => {
  const points = [
    { threadId: 'thr-a', title: 'Priced A', provider: 'claude-code' as const, usd: 10, tokens: 1_000_000, requests: 10, turns: 2, peakContext: 50_000, subThreads: 0 },
    { threadId: 'thr-b', title: 'Priced B', provider: 'codex' as const, usd: 20, tokens: 2_000_000, requests: 20, turns: 4, peakContext: 80_000, subThreads: 0 },
    { threadId: 'thr-u', title: 'Unpriced U', provider: 'antigravity' as const, usd: 0, tokens: 5_000_000, requests: 30, turns: 5, peakContext: 90_000, subThreads: 0 },
  ];
  expect(nearestScatterPoint([{ point: points[0]!, x: 100, y: 100 }, { point: points[1]!, x: 112, y: 100 }], 110, 100)?.threadId).toBe('thr-b');
  expect(nearestScatterPoint([{ point: points[0]!, x: 100, y: 100 }], 200, 200, 28)).toBeNull();

  const slot = await usagePage(async days => summary(days), { insights: () => ({ points }) });
  try {
    await waitFor(() => expect(eyebrow(slot)).toBe('Last 30 days at API prices'));
    fireEvent.click(slot.getByRole('tab', { name: 'Insights' }));
    await waitFor(() => expect(slot.container.querySelectorAll('.cost-dot-group')).toHaveLength(2));
    // Median of [10, 20] is $15.00, not $10.00 (which counting unpriced $0 would give).
    const tiles = slot.container.querySelector('.cost-tiles')?.textContent ?? '';
    expect(tiles).toContain('$15.00');
    expect(slot.container.textContent).toContain('1 unpriced thread excluded in Cost mode.');
    // Explanatory prose is removed.
    expect(slot.container.textContent).not.toContain('half cost less');
    expect(slot.container.textContent).not.toContain('1 in 10 cost more');
    expect(slot.container.textContent).not.toContain('Threads per cost range');
    expect(slot.container.textContent).not.toContain('One dot per');
    expect(slot.container.textContent).toContain('Logarithmic axes.');

    // Touch tap selects nearest dot and offers "Open thread" instead of navigating immediately.
    const svg = slot.container.querySelector<SVGSVGElement>('.cost-scatter svg')!;
    const firstCircle = slot.container.querySelector<SVGCircleElement>('.cost-dot')!;
    const cx = Number(firstCircle.getAttribute('cx'));
    const cy = Number(firstCircle.getAttribute('cy'));
    vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue({
      left: 0, top: 0, right: 640, bottom: 300, width: 640, height: 300, x: 0, y: 0, toJSON: () => ({}),
    });
    // jsdom lacks PointerEvent, so attach pointerType onto a MouseEvent carrying real client coordinates.
    const touchDown = Object.assign(new MouseEvent('pointerdown', { bubbles: true, clientX: cx, clientY: cy }), { pointerType: 'touch' });
    fireEvent(svg, touchDown);
    const openBtn = slot.getByRole('button', { name: 'Open thread' });
    expect(openBtn).not.toBeNull();
    // Clicking the dot after touch pointerDown does not immediately navigate.
    fireEvent.click(firstCircle.parentElement!);
    expect(slot.container.querySelector('.cost-tip-open')).not.toBeNull();
  } finally { slot.lifecycle.unmount(); }
});

test('projects table paginates past 25 rows and models table prints non-zero split amounts', async () => {
  const base = summary(30);
  const projects = Array.from({ length: 30 }, (_, i) => ({
    key: `proj-${i}`, name: `project-${i + 1}`, projectId: `p-${i}`, threads: 1, outsideUsd: 0, outsideTokens: 0,
    providers: ['claude-code' as const], usd: 30 - i, requests: 1, unpricedTokens: 0, lastAt: 1000,
    parts: { input: 1, cacheRead: 0, cacheWrite: 0, output: 0, other: 0 },
    tokens: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 0 },
  }));
  const models = [{
    provider: 'claude-code' as const, model: 'claude-opus-5-5', priced: true, usd: 12.5, requests: 10, unpricedTokens: 0, lastAt: 1000,
    parts: { input: 2.5, cacheRead: 6, cacheWrite: 0, output: 4, other: 0 },
    tokens: { input: 100_000, cacheRead: 1_000_000, cacheWrite: 0, output: 50_000 },
  }];
  const slot = await usagePage(async () => ({ ...base, projects, models }));
  try {
    await waitFor(() => expect(eyebrow(slot)).toBe('Last 30 days at API prices'));
    fireEvent.click(slot.getByRole('tab', { name: 'Projects' }));
    expect(slot.container.querySelectorAll('tbody tr')).toHaveLength(25);
    fireEvent.click(slot.getByRole('button', { name: 'Show all 30' }));
    expect(slot.container.querySelectorAll('tbody tr')).toHaveLength(30);
    fireEvent.click(slot.getByRole('button', { name: 'Show top 25' }));
    expect(slot.container.querySelectorAll('tbody tr')).toHaveLength(25);

    fireEvent.click(slot.getByRole('tab', { name: 'Models' }));
    expect(slot.container.querySelector('.cost-mix-values')?.textContent).toBe('Cache read $6.00 · Input $2.50 · Output $4.00');
  } finally { slot.lifecycle.unmount(); }
});

async function costChip(read: Handlers['thread']) {
  const app = await loadPluginApp(() => import('./app.tsx'));
  const action = app.threadHeaderActions[0];
  if (!action) throw new Error('Missing cost action');
  return renderSlot<ThreadHeaderChipProps, typeof rpcContract>(action,
    { threadId: 'thread-sample', projectId: 'project-sample', isCompactViewport: false },
    { rpc: { thread: read, summary: unused, insights: unused, series: unused, progress: unused } });
}

const own = { ...emptyCost(), usd: 1.25, requests: 2, models: [], pricesAt: null, title: null,
  parts: { ...emptyCost().parts, input: 1.25 } };
const children = { ...emptyCost(), usd: 0.004, requests: 1, parts: { ...emptyCost().parts, output: 0.004 }, models: [] };
const openUsage = { method: 'toPluginPanel', path: 'usage', options: { subPath: 'thread/thread-sample' } };

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
});

test.each([own, null])('losing the split closes the breakdown until the next click (%#)', async fallback => {
  const parent = { ...own, subThreads: children };
  let view: ThreadView | null = parent;
  const slot = await costChip(() => view);
  try {
    fireEvent.click(await slot.findByRole('button'));
    await slot.findByRole('dialog');
    view = fallback;
    await slot.emitRealtime('usage-changed', {});
    await waitFor(() => expect(slot.queryByRole('dialog')).toBeNull());
    view = parent;
    await slot.emitRealtime('usage-changed', {});
    await waitFor(() => expect(slot.getByRole('button', { name: /Thread cost/ }).getAttribute('aria-expanded')).toBe('false'));
    expect(slot.queryByRole('dialog')).toBeNull();
  } finally { slot.lifecycle.unmount(); }
});

test('focused Usage explains worker spend without a zero headline and follows the selected measure', async () => {
  const subThreads = { ...children, usd: 2.5, parts: { ...children.parts, output: 2.5 }, tokens: { ...children.tokens, output: 5000 } };
  let view: ThreadView = { ...own, ...emptyCost(), subThreads, title: 'Build sample' };
  const app = await loadPluginApp(() => import('./app.tsx'));
  const slot = renderSlot<PluginNavPanelProps, typeof rpcContract>(app.navPanels[0]!, { subPath: 'thread/thread-sample' } as PluginNavPanelProps, {
    rpc: { summary: ({ days }) => summary(days), progress: () => idle, insights: () => ({ points: [] }), thread: () => view,
      series: () => ({ requests: 0, growth: null, tokenGrowth: null, points: [] }) },
  });
  try {
    await slot.findByText('Build sample');
    const card = slot.container.querySelector('.cost-focus');
    expect(card?.textContent).toContain('No requests in this thread');
    expect(card?.textContent).not.toContain('$0.00');
    expect(card?.textContent).toContain('+ $2.50 in sub-threads');
    act(() => setUnit('tokens'));
    expect(card?.textContent).toContain('+ 5.0k tokens in sub-threads');
    act(() => setUnit('cost'));
    view = { ...own, subThreads: { ...subThreads, unpricedTokens: 700 } };
    await slot.emitRealtime('usage-changed', {});
    await waitFor(() => expect(card?.textContent).toContain('+ $2.50 in sub-threads · 700 unpriced tokens'));
    expect(card?.querySelector('strong')?.textContent).toBe('$1.25');
  } finally { slot.lifecycle.unmount(); }
});

test('the chip totals spend and shares the sub-cent split between hover, accessible name and popover', async () => {
  const slot = await costChip(() => ({ ...own, subThreads: children }));
  try {
    const chip = await slot.findByRole('button');
    const split = '$1.25 this thread · <$0.01 sub-threads';
    expect(chip.title).toContain('$1.25 at API prices · 3 requests\n' + split);
    expect(chip.title).not.toContain('$0.00');
    expect(chip.getAttribute('aria-label')).toContain(split);
    fireEvent.click(chip);
    const dialog = await slot.findByRole('dialog', { name: 'Thread cost' });
    expect(dialog.textContent).toContain(split);
    expect(dialog.textContent).toContain('$1.25 at API prices');
    expect(dialog.textContent).not.toContain('$0.00');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open Usage' }));
    expect(slot.inspection.navigateCalls).toEqual([openUsage]);
    expect(slot.queryByRole('dialog')).toBeNull();
  } finally { slot.lifecycle.unmount(); }
});

test('a parent without requests shows its workers’ spend without a zero share', async () => {
  const slot = await costChip(() => ({ ...own, ...emptyCost(), subThreads: { ...children, usd: 2.5, parts: { ...children.parts, output: 2.5 } } }));
  try {
    const chip = await slot.findByRole('button');
    expect(chip.textContent).toBe('$2.50');
    expect(chip.title).toContain('$2.50 sub-threads');
    expect(chip.title).not.toContain('$0.00');
  } finally { slot.lifecycle.unmount(); }
});

test('threads without descendant spend still open Usage directly and omit empty categories', async () => {
  const slot = await costChip(() => own);
  try {
    const chip = await slot.findByRole('button');
    expect(chip.title).not.toContain('sub-threads');
    expect(chip.title).not.toContain('$0.00');
    fireEvent.click(chip);
    expect(slot.inspection.navigateCalls).toEqual([openUsage]);
  } finally { slot.lifecycle.unmount(); }
});

test('the total includes both shares and hover flags unpriced tokens without treating them as free', async () => {
  const subThreads = { ...children, usd: 2, parts: { ...children.parts, output: 2 }, unpricedTokens: 700 };
  const slot = await costChip(() => ({ ...own, subThreads }));
  try {
    const chip = await slot.findByRole('button');
    expect(chip.textContent).toBe('$3.25');
    expect(chip.title).toContain('$1.25 this thread · $2.00 sub-threads');
    expect(chip.title).toContain('700 tokens without a list price');
  } finally { slot.lifecycle.unmount(); }
});

const minute = 60_000;

test('after a failed refresh the chip and its breakdown say when the estimate last updated, until a refresh succeeds', async () => {
  vi.useFakeTimers({ now: Date.UTC(2026, 2, 30, 12) });
  const view = { ...own, subThreads: children };
  let fail = false;
  const slot = await costChip(() => { if (fail) throw new Error('Database busy'); return view; });
  const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  try {
    await settle();
    const chip = slot.getByRole('button');
    expect(chip.hasAttribute('data-stale')).toBe(false);
    expect(chip.title).not.toContain('updated');
    fireEvent.click(chip);
    await settle(12 * minute);
    fail = true;
    await slot.emitRealtime('usage-changed', {});
    await settle();
    expect(chip.textContent).toBe('$1.25');
    expect(chip.hasAttribute('data-stale')).toBe(true);
    expect(chip.title).toMatch(/^Refresh failed · last updated 12m ago\n\$1\.25 at API prices/);
    expect(chip.getAttribute('aria-label')).toContain('Refresh failed · last updated 12m ago');
    expect(slot.getByRole('dialog').querySelector('.cost-stale')?.textContent).toBe('Refresh failed · last updated 12m ago');
    // A second failure keeps the time of the figures, and the age keeps counting.
    await slot.emitRealtime('usage-changed', {});
    await settle(3 * minute);
    expect(chip.title).toContain('last updated 15m ago');
    fail = false;
    await slot.emitRealtime('usage-changed', {});
    await settle();
    expect(chip.hasAttribute('data-stale')).toBe(false);
    expect(slot.getByRole('dialog').querySelector('.cost-stale')).toBeNull();
  } finally { slot.lifecycle.unmount(); vi.useRealTimers(); }
});

test('the chip drops its out-of-date mark when it moves to another thread', async () => {
  const replies = [() => own, () => { throw new Error('Database busy'); }, () => own];
  let calls = 0;
  const slot = await costChip(() => replies[calls++]!());
  try {
    await slot.findByRole('button');
    await slot.emitRealtime('usage-changed', {});
    await waitFor(() => expect(slot.getByRole('button').hasAttribute('data-stale')).toBe(true));
    const app = await loadPluginApp(() => import('./app.tsx'));
    const Component = app.threadHeaderActions[0]!.component;
    slot.lifecycle.rerender(<Component threadId="thread-other" projectId="project-sample" isCompactViewport={false} />);
    await waitFor(() => expect(calls).toBe(3));
    expect((await slot.findByRole('button')).hasAttribute('data-stale')).toBe(false);
  } finally { slot.lifecycle.unmount(); }
});

test('Usage dates the summary, thread card, growth chart and insights it keeps after a failed refresh', async () => {
  vi.useFakeTimers({ now: Date.UTC(2026, 2, 30, 12) });
  let fail = false;
  const reply = <T,>(value: T) => { if (fail) throw new Error('Database busy'); return value; };
  const app = await loadPluginApp(() => import('./app.tsx'));
  const slot = renderSlot<PluginNavPanelProps, typeof rpcContract>(app.navPanels[0]!, { subPath: 'thread/thread-sample' } as PluginNavPanelProps, {
    rpc: {
      summary: ({ days }) => reply(summary(days)), progress: () => idle, thread: () => reply({ ...own, title: 'Build sample' }),
      series: () => reply({ requests: 2, growth: null, tokenGrowth: null, points: [{ index: 1, usd: 1, tokens: 10 }, { index: 2, usd: 0.25, tokens: 5 }] }),
      insights: () => reply({ points: [
        { threadId: 'thread-sample', title: 'Build sample', provider: 'claude-code', usd: 1.25, tokens: 15, requests: 2, turns: 1, peakContext: 10, subThreads: 0 }] }),
    },
  });
  const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const ages = () => ['.cost-hero', '.cost-focus header', '.cost-growth', '.cost-insights'].map(selector =>
    slot.container.querySelector(`${selector} .cost-stale`)?.textContent ?? null);
  try {
    await settle();
    fireEvent.click(slot.getByRole('tab', { name: 'Insights' }));
    await settle(8 * minute);
    expect(ages()).toEqual([null, null, null, null]);
    fail = true;
    await slot.emitRealtime('usage-changed', {});
    await settle();
    expect(ages()).toEqual(Array(4).fill('Last updated 8m ago'));
    // The age ticks outside the alerts, so they are not announced again each minute.
    for (const alert of slot.getAllByRole('alert')) expect(alert.textContent).not.toContain('updated');
    await settle(2 * minute);
    expect(ages()).toEqual(Array(4).fill('Last updated 10m ago'));
    fail = false;
    await slot.emitRealtime('usage-changed', {});
    await settle();
    expect(ages()).toEqual([null, null, null, null]);
  } finally { slot.lifecycle.unmount(); vi.useRealTimers(); }
});

test('totals name how many models they exclude, and a month with unpriced usage the period lacks says it is partial', async () => {
  const model = (name: string, priced: boolean, used: number) => ({
    ...emptyCost(), provider: 'codex' as const, model: name, priced, requests: 1, usd: priced ? 10 : 0,
    unpricedTokens: priced ? 0 : used, tokens: { input: used, cacheRead: 0, cacheWrite: 0, output: 0 } });
  const base = summary(30);
  const partial: SummaryView = { ...base, monthUsd: 10, monthTokens: 1000, monthUnpricedTokens: 50,
    total: { ...base.total, usd: 10, unpricedTokens: 50, tokens: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 0 } },
    // A model that used no tokens excludes nothing.
    models: [model('sample-large', true, 950), model('sample-beta', false, 30), model('sample-nano', false, 20), model('sample-idle', false, 0)] };
  let view = partial;
  const slot = await usagePage(async () => view);
  const text = (selector: string) => slot.container.querySelector(selector)?.textContent;
  try {
    await waitFor(() => expect(text('.cost-unpriced')).toBe('Excludes 2 unpriced models · 5% of tokens · sample-beta, sample-nano'));
    expect(text('.cost-summary-plan')).toBe('This month $10.00');
    act(() => setUnit('tokens'));
    expect(text('.cost-unpriced')).toBeUndefined();
    expect(text('.cost-summary-plan')).toBe('This month 1.0k · $10.00 at API prices (partial pricing)');
    act(() => setUnit('cost'));
    view = { ...partial, total: { ...partial.total, unpricedTokens: 0 }, models: partial.models.slice(0, 1) };
    await slot.emitRealtime('usage-changed', {});
    await waitFor(() => expect(text('.cost-unpriced')).toBeUndefined());
    expect(text('.cost-summary-plan')).toBe('This month $10.00 (partial pricing)');
  } finally { slot.lifecycle.unmount(); }
});
