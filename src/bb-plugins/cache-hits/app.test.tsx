// @vitest-environment jsdom
import { afterEach, beforeAll, test, expect, vi } from 'vitest';
import { act, fireEvent } from '@testing-library/react';
import { loadPluginApp, renderSlot } from '@get-bb/plugin-sdk/testing/app';
import type { PluginThreadHeaderActionProps } from '@get-bb/plugin-sdk';
import type { CacheReading, rpcContract } from './contracts.ts';
import { initialState, observe, bbSample, type CacheState } from './src/cache.ts';

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
});
afterEach(() => { vi.useRealTimers(); });

const props = { threadId: 'thread-test', projectId: 'project-test', isCompactViewport: false };
const hour = 3_600_000;

/** A reply from the server: fresh unless the test says otherwise. */
type Reply = CacheState & Partial<Pick<CacheReading, 'stale' | 'updatedAt'>> | null;
const reading = (reply: Reply): CacheReading | null => reply && { stale: false, updatedAt: reply.last?.at ?? 0, ...reply };

async function render(read: (input: { threadId: string }) => Reply | Promise<Reply>, overrides: Partial<PluginThreadHeaderActionProps> = {}) {
  const app = await loadPluginApp(() => import('./app.tsx'));
  const registration = app.threadHeaderActions[0];
  if (!registration) throw new Error('Missing cache action.');
  return renderSlot<PluginThreadHeaderActionProps, typeof rpcContract>(registration, { ...props, ...overrides },
    { rpc: { thread: input => { const reply = read(input); return reply instanceof Promise ? reply.then(reading) : reading(reply); },
      invalidate: () => { throw new Error('The chip must not invalidate.'); } } });
}

test('Codex: shows the last request hit rate without a countdown, miss count, or fake zero writes', async () => {
  const state: CacheState = { ...initialState(), last: { at: 2, prompt: 100000, read: 92000, write: 0, ttlMs: null, model: null },
    prompt: 200000, read: 190000, misses: 2, missedTokens: 140000, lastMiss: { at: 2, tokens: 90000, idleMs: 420000, cause: 'idle' } };
  const slot = await render(() => state);
  try {
    const chip = await slot.findByRole('button');
    expect(chip.textContent).toBe('92%');
    expect(chip.getAttribute('title')).toBe('Last request: 92% cached (read 92k of 100k)\nThread: 95% cached\n2 misses, ~140k re-sent; last ~90k, unexplained, after 7m idle');
  } finally { slot.lifecycle.unmount(); }
});

test('Claude: counts down the cache lifetime in whole minutes', async () => {
  const at = Date.now() - 60_000;
  const slot = await render(() => ({ ...initialState(), ttlMs: hour, prompt: 182593, read: 180933,
    last: { at, prompt: 182593, read: 180933, write: 1658, ttlMs: hour, model: null } }));
  try {
    const chip = await slot.findByRole('button');
    expect(chip.textContent).toMatch(/^5[89]m$/);
    expect(chip.getAttribute('title')).toMatch(/^Cache expires in ~5[89]:\d\d \(1h lifetime\)\n/);
  } finally { slot.lifecycle.unmount(); }
});

test('Claude: shows cold and the rebuild size once the lifetime has passed', async () => {
  const at = Date.now() - 2 * hour;
  const slot = await render(() => ({ ...initialState(), ttlMs: hour, prompt: 182593, read: 180933,
    last: { at, prompt: 182593, read: 180933, write: 1658, ttlMs: hour, model: null } }));
  try {
    const chip = await slot.findByRole('button');
    expect(chip.textContent).toBe('cold');
    expect(chip.getAttribute('title')).toMatch(/^Cache expired ~1h 0m ago; the next request rebuilds ~183k\n/);
  } finally { slot.lifecycle.unmount(); }
});

test('Claude: an account switch shows cold at once and names the switch as the miss cause', async () => {
  const at = Date.now() - 60_000;
  const slot = await render(() => ({ ...initialState(), ttlMs: hour, prompt: 400000, read: 300000, misses: 1, missedTokens: 200000,
    last: { at, prompt: 182593, read: 180933, write: 1658, ttlMs: hour, model: null }, invalidatedAt: Date.now() - 1000,
    lastMiss: { at: at - hour, tokens: 200000, idleMs: 5000, cause: 'account' } }));
  try {
    const chip = await slot.findByRole('button');
    expect(chip.textContent).toBe('cold');
    expect(chip.getAttribute('title')).toMatch(/^Claude account switched; the next request rebuilds ~183k\n/);
    expect(chip.getAttribute('title')).toMatch(/last ~200k, account switched$/);
  } finally { slot.lifecycle.unmount(); }
});

test('renders nothing before the thread reports usage', async () => {
  const slot = await render(() => initialState());
  try {
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(slot.queryByRole('button')).toBe(null);
  } finally { slot.lifecycle.unmount(); }
});

test('Claude: a click opens the countdown, rebuild cost, per-request chart and recent misses', async () => {
  const at = Date.now() - 60_000;
  const history = [
    { at: at - 3 * hour, prompt: 90000, read: 0, write: 90000, miss: null, afterReset: false },
    { at: at - 2 * hour, prompt: 120000, read: 0, write: 120000, miss: { tokens: 90000, idleMs: hour + 300_000, cause: 'expired' as const }, afterReset: false },
    { at, prompt: 182593, read: 180933, write: 1658, miss: null, afterReset: false },
  ];
  const slot = await render(() => ({ ...initialState(), ttlMs: hour, prompt: 392593, read: 180933, misses: 1, missedTokens: 90000,
    last: { at, prompt: 182593, read: 180933, write: 1658, ttlMs: hour, model: null }, history,
    lastMiss: { at: at - 2 * hour, tokens: 90000, idleMs: hour + 300_000, cause: 'expired' } }));
  try {
    const chip = await slot.findByRole('button');
    expect(chip.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(chip);
    const dialog = await slot.findByRole('dialog', { name: 'Prompt cache' });
    expect(chip.getAttribute('aria-expanded')).toBe('true');
    expect(dialog.querySelector('.ch-headline')?.textContent).toMatch(/^5[89]:\d\dleft of 1h/);
    expect(dialog.querySelector('.ch-note')?.textContent).toBe('If it goes cold, ~183k tokens rewrite at 2× input.');
    expect(dialog.querySelector('.ch-summary')?.textContent).toBe('46% cached across the thread · 1 miss, ~90k re-sent');
    expect(dialog.querySelectorAll('.ch-bars > li')).toHaveLength(3);
    expect(dialog.querySelectorAll('.ch-bars > li[data-selected]')).toHaveLength(0);
    // Miss bar splits re-sent prefix (90k) from extra fresh writes (30k), and tiny 2-token uncached tail stays out of the legend.
    const missBar = dialog.querySelector<HTMLElement>('.ch-bars > li[data-miss="expired"]')!;
    expect(missBar.getAttribute('title')).toMatch(/miss: ~90k re-sent, expired after 1h 5m idle$/);
    expect(missBar.querySelector<HTMLElement>('[data-part="miss"]')?.style.height).toBe(`${(90000 / 182593) * 100}%`);
    expect(missBar.querySelector<HTMLElement>('[data-part="write"]')?.style.height).toBe(`${(30000 / 182593) * 100}%`);
    expect(dialog.querySelector('.ch-legend')?.textContent).toBe('cachedwrittenre-sent');
    expect(dialog.querySelector('.ch-misses li')?.textContent).toMatch(/~90kexpired after 1h 5m idle$/);
    const picker = slot.getByRole('combobox', { name: 'Request details' });
    expect(picker.querySelectorAll('option')).toHaveLength(3);
    expect(picker.querySelectorAll('option')[2]?.textContent).toMatch(/^Latest · /);
    expect(picker.querySelectorAll('option')[1]?.textContent).toMatch(/^1 earlier · /);
    expect(picker.querySelectorAll('option')[0]?.textContent).toMatch(/^2 earlier · /);
    expect(slot.getByRole('status').textContent).toBe('99% cached · 183k prompt · read 181k · wrote 1.7k');
    fireEvent.change(picker, { target: { value: '1' } });
    expect(dialog.querySelectorAll('.ch-bars > li[data-selected]')).toHaveLength(1);
    expect(slot.getByRole('status').textContent).toBe('0% cached · 120k prompt · read 0 · wrote 120k · miss: ~90k re-sent, expired after 1h 5m idle');
    fireEvent.change(picker, { target: { value: '0' } });
    expect(slot.getByRole('status').textContent).toBe('0% cached · 90k prompt · read 0 · wrote 90k');
    expect(slot.getByRole('status').textContent).not.toContain('miss:');
    fireEvent.change(picker, { target: { value: '2' } });
    expect(dialog.querySelectorAll('.ch-bars > li[data-selected]')).toHaveLength(0);
    fireEvent.click(chip);
    expect(slot.queryByRole('dialog')).toBe(null);
  } finally { slot.lifecycle.unmount(); }
});

function claudeState(at: number, extra: Partial<CacheState> = {}): CacheState {
  return { ...initialState(), ttlMs: hour, prompt: 182593, read: 180933,
    last: { at, prompt: 182593, read: 180933, write: 1658, ttlMs: hour, model: null },
    history: [{ at, prompt: 182593, read: 180933, write: 1658, miss: null, afterReset: false }], ...extra };
}
const tick = () => new Promise(resolve => setTimeout(resolve, 20));

test('a late reply for the previous thread never shows on the thread the pane switched to', async () => {
  const at = Date.now() - 60_000;
  const codex: CacheState = { ...initialState(), prompt: 100000, read: 65000,
    last: { at, prompt: 100000, read: 65000, write: 0, ttlMs: null, model: null } };
  let release: (state: CacheState) => void = () => {};
  let calls = 0;
  const slot = await render(input => input.threadId === 'thread-other' ? codex
    : calls++ === 0 ? claudeState(at) : new Promise<CacheState>(resolve => { release = resolve; }));
  try {
    expect((await slot.findByRole('button')).textContent).toMatch(/^5[89]m$/);
    await slot.emitRealtime('cache-changed', { threadId: 'thread-test' });
    const app = await loadPluginApp(() => import('./app.tsx'));
    const Component = app.threadHeaderActions[0]!.component;
    slot.lifecycle.rerender(<Component {...props} threadId="thread-other" />);
    await tick();
    expect(slot.getByRole('button').textContent).toBe('65%');
    await act(async () => { release(claudeState(at)); await tick(); });
    expect(slot.getByRole('button').textContent).toBe('65%');
  } finally { slot.lifecycle.unmount(); }
});

test('a failed refresh keeps the chip, the open popover and the chosen request', async () => {
  const at = Date.now() - 60_000;
  const history = [
    { at: at - hour, prompt: 90000, read: 0, write: 90000, miss: null, afterReset: false },
    { at, prompt: 182593, read: 180933, write: 1658, miss: null, afterReset: false },
  ];
  let calls = 0;
  const slot = await render(() => { if (calls++ === 0) return claudeState(at, { history }); throw new Error('Sync store unavailable'); });
  try {
    fireEvent.click(await slot.findByRole('button'));
    const picker = await slot.findByRole('combobox', { name: 'Request details' });
    fireEvent.change(picker, { target: { value: '0' } });
    await slot.emitRealtime('cache-changed', { threadId: 'thread-test' });
    await tick();
    expect(slot.getByRole('button', { name: /^Prompt cache/ }).textContent).toMatch(/^5[89]m$/);
    expect(slot.getByRole('dialog', { name: 'Prompt cache' })).toBeTruthy();
    expect(slot.getByRole('status').textContent).toContain('90k prompt');
  } finally { slot.lifecycle.unmount(); }
});

test('after compaction hides an open popover, the next request brings back the chip with the popover closed', async () => {
  const at = Date.now() - 60_000;
  const states = [claudeState(at), { ...claudeState(at), last: null }, claudeState(at + 30_000)];
  let calls = 0;
  const slot = await render(() => states[Math.min(calls++, states.length - 1)]!);
  try {
    fireEvent.click(await slot.findByRole('button'));
    await slot.findByRole('dialog', { name: 'Prompt cache' });
    await slot.emitRealtime('cache-changed', { threadId: 'thread-test' });
    await tick();
    expect(slot.queryByRole('button')).toBe(null);
    await slot.emitRealtime('cache-changed', { threadId: 'thread-test' });
    await tick();
    expect(slot.getByRole('button').getAttribute('aria-expanded')).toBe('false');
    expect(slot.queryByRole('dialog')).toBe(null);
  } finally { slot.lifecycle.unmount(); }
});

test('Codex: a miss bar draws its re-sent tokens in red, though Codex reports no writes', async () => {
  const at = Date.now() - 60_000;
  const slot = await render(() => ({ ...initialState(), prompt: 220000, read: 130000, misses: 1, missedTokens: 40000,
    last: { at, prompt: 120000, read: 60000, write: 0, ttlMs: null, model: null },
    lastMiss: { at, tokens: 40000, idleMs: 600_000, cause: 'idle' },
    history: [
      { at: at - 600_000, prompt: 100000, read: 70000, write: 0, miss: null, afterReset: false },
      { at, prompt: 120000, read: 60000, write: 0, miss: { tokens: 40000, idleMs: 600_000, cause: 'idle' }, afterReset: false },
    ] }));
  try {
    fireEvent.click(await slot.findByRole('button'));
    const bar = (await slot.findByRole('dialog')).querySelector<HTMLElement>('.ch-bars > li[data-miss]')!;
    const height = (part: string) => bar.querySelector<HTMLElement>(`[data-part="${part}"]`)!.style.height;
    expect([height('miss'), height('rest'), height('read')]).toEqual([`${(40000 / 120000) * 100}%`, `${(20000 / 120000) * 100}%`, `${(60000 / 120000) * 100}%`]);
  } finally { slot.lifecycle.unmount(); }
});

test('a failed refresh is tried again, so the chip catches up with the request that triggered it', async () => {
  const at = Date.now() - 60_000;
  let calls = 0;
  const slot = await render(() => {
    calls++;
    if (calls === 1) return claudeState(at);
    if (calls === 2) throw new Error('Sync store unavailable');
    return claudeState(at, { invalidatedAt: Date.now() - 1000 });
  });
  try {
    expect((await slot.findByRole('button')).textContent).toMatch(/^5[89]m$/);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await slot.emitRealtime('cache-changed', { threadId: 'thread-test' });
    await act(async () => { await Promise.resolve(); });
    expect(calls).toBe(2);
    expect(slot.getByRole('button').textContent).toMatch(/^5[89]m$/);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(calls).toBe(3);
    expect(slot.getByRole('button').textContent).toBe('cold');
  } finally { slot.lifecycle.unmount(); }
});

test('a failed first load is tried again, so one transient failure does not hide the chip', async () => {
  const at = Date.now() - 60_000;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let calls = 0;
  const slot = await render(() => { if (calls++ === 0) throw new Error('Sync store unavailable'); return claudeState(at); });
  try {
    await act(async () => { await Promise.resolve(); });
    expect(slot.queryByRole('button')).toBe(null);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(calls).toBe(2);
    expect(slot.getByRole('button').textContent).toMatch(/^5[89]m$/);
  } finally { slot.lifecycle.unmount(); }
});

test('Request details keeps the chosen request when a refresh at the history cap drops the oldest one', async () => {
  const at = Date.now() - 60_000;
  const entry = (minutesAgo: number, prompt: number) => ({ at: at - minutesAgo * 60_000, prompt, read: prompt - 1000, write: 1000, miss: null, afterReset: false });
  const before = [entry(30, 50000), entry(20, 60000), entry(10, 70000)];
  const after = [...before.slice(1), entry(0, 80000)];
  let calls = 0;
  const slot = await render(() => claudeState(at, { history: calls++ === 0 ? before : after }));
  try {
    fireEvent.click(await slot.findByRole('button'));
    fireEvent.change(await slot.findByRole('combobox', { name: 'Request details' }), { target: { value: '1' } });
    expect(slot.getByRole('status').textContent).toContain('60k prompt');
    await slot.emitRealtime('cache-changed', { threadId: 'thread-test' });
    await tick();
    expect(slot.getByRole('status').textContent).toContain('60k prompt');
    expect(slot.getByRole('combobox', { name: 'Request details' })).toHaveProperty('value', '0');
    expect(slot.getByRole('dialog').querySelectorAll('.ch-bars > li[data-selected]')).toHaveLength(1);
    expect(slot.getByRole('dialog').querySelector('.ch-bars > li')?.hasAttribute('data-selected')).toBe(true);
  } finally { slot.lifecycle.unmount(); }
});

test('Codex: the chart legend names uncached input and leaves out writes Codex never reports', async () => {
  const at = Date.now() - 60_000;
  const slot = await render(() => ({ ...initialState(), prompt: 220000, read: 130000,
    last: { at, prompt: 120000, read: 60000, write: 0, ttlMs: null, model: null },
    history: [
      { at: at - 600_000, prompt: 100000, read: 70000, write: 0, miss: null, afterReset: false },
      { at, prompt: 120000, read: 60000, write: 0, miss: { tokens: 40000, idleMs: 600_000, cause: 'idle' }, afterReset: false },
    ] }));
  try {
    fireEvent.click(await slot.findByRole('button'));
    expect((await slot.findByRole('dialog')).querySelector('.ch-legend')?.textContent).toBe('cachedre-sentuncached');
  } finally { slot.lifecycle.unmount(); }
});

test('a refresh in flight at unmount is not tried again after unmount', async () => {
  const at = Date.now() - 60_000;
  let fail: (error: Error) => void = () => {};
  let calls = 0;
  const slot = await render(() => calls++ === 0 ? claudeState(at) : new Promise<CacheState>((_, reject) => { fail = reject; }));
  expect((await slot.findByRole('button')).textContent).toMatch(/^5[89]m$/);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await slot.emitRealtime('cache-changed', { threadId: 'thread-test' });
  slot.lifecycle.unmount();
  fail(new Error('Sync store unavailable'));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(calls).toBe(2);
});

test('when a newer refresh fails, a slower earlier refresh that succeeds still updates the chip', async () => {
  const at = Date.now() - 60_000;
  let release: (state: CacheState) => void = () => {};
  let calls = 0;
  const slot = await render(() => {
    calls++;
    if (calls === 1) return claudeState(at);
    if (calls === 2) return new Promise<CacheState>(resolve => { release = resolve; });
    throw new Error('Sync store unavailable');
  });
  try {
    expect((await slot.findByRole('button')).textContent).toMatch(/^5[89]m$/);
    await slot.emitRealtime('cache-changed', { threadId: 'thread-test' });
    await slot.emitRealtime('cache-changed', { threadId: 'thread-test' });
    await act(async () => { release(claudeState(at, { invalidatedAt: Date.now() - 1000 })); await tick(); });
    expect(slot.getByRole('button').textContent).toBe('cold');
  } finally { slot.lifecycle.unmount(); }
});

test('Claude: time left never reads above the lifetime when the last request is stamped ahead of this clock', async () => {
  const slot = await render(() => claudeState(Date.now() + 5_000));
  try {
    const chip = await slot.findByRole('button');
    expect(chip.getAttribute('title')).toMatch(/^Cache expires in ~1:00:00 \(1h lifetime\)\n/);
    fireEvent.click(chip);
    expect((await slot.findByRole('dialog')).querySelector('.ch-headline strong')?.textContent).toBe('1:00:00');
  } finally { slot.lifecycle.unmount(); }
});

test('the chip name starts with the time it shows, so voice control can target it', async () => {
  const slot = await render(() => claudeState(Date.now() - 2 * hour));
  try {
    expect(await slot.findByRole('button', { name: /^Prompt cache cold\. Cache expired/ })).toBeTruthy();
  } finally { slot.lifecycle.unmount(); }
});

test('while the newest refresh has failed, the chip and popover say the figures are out of date, until a retry succeeds', async () => {
  const at = Date.now() - 60_000;
  let calls = 0;
  const slot = await render(() => {
    calls++;
    if (calls === 1) return claudeState(at);
    if (calls === 2) throw new Error('Sync store unavailable');
    return claudeState(at, { invalidatedAt: Date.now() - 1000 });
  });
  try {
    const chip = await slot.findByRole('button');
    expect(chip.hasAttribute('data-stale')).toBe(false);
    fireEvent.click(chip);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await slot.emitRealtime('cache-changed', { threadId: 'thread-test' });
    await act(async () => { await Promise.resolve(); });
    expect(chip.hasAttribute('data-stale')).toBe(true);
    expect(chip.getAttribute('title')).toMatch(/^Not updated since .+: the last refresh failed\n/);
    expect(chip.getAttribute('aria-label')).toMatch(/^Prompt cache 5[89]m\. Not updated since/);
    expect(slot.getByRole('dialog').querySelector('.ch-stale-note')?.textContent).toMatch(/^Not updated since .+: the last refresh failed$/);
    expect(slot.getByRole('alert').textContent).toMatch(/^Not updated since .+: the last refresh failed$/);
    expect(slot.getByRole('dialog').querySelector('.ch-status')?.hasAttribute('data-stale')).toBe(true);
    expect(slot.getByRole('dialog').querySelector('[role="meter"]')?.hasAttribute('data-stale')).toBe(true);
    expect(slot.getByRole('dialog').querySelector('.ch-headline')?.textContent).toContain('left of 1h');
    expect(slot.getByRole('dialog').querySelector('.ch-note')?.textContent).toBe('If it goes cold, ~183k tokens rewrite at 2× input.');
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(chip.textContent).toBe('cold');
    expect(chip.hasAttribute('data-stale')).toBe(false);
    expect(slot.getByRole('dialog').querySelector('.ch-stale-note')).toBe(null);
    expect(slot.getByRole('dialog').querySelector('.ch-status')?.hasAttribute('data-stale')).toBe(false);
    expect(slot.getByRole('dialog').querySelector('[role="meter"]')?.getAttribute('aria-valuetext')).toBe('Cold');
  } finally { slot.lifecycle.unmount(); }
});

test('on one thread, an older refresh that resolves after a newer one never replaces it', async () => {
  const at = Date.now() - 60_000;
  let release: (state: CacheState) => void = () => {};
  let calls = 0;
  const slot = await render(() => {
    calls++;
    if (calls === 1) return claudeState(at);
    if (calls === 2) return new Promise<CacheState>(resolve => { release = resolve; });
    return claudeState(at, { invalidatedAt: Date.now() - 1000 });
  });
  try {
    expect((await slot.findByRole('button')).textContent).toMatch(/^5[89]m$/);
    await slot.emitRealtime('cache-changed', { threadId: 'thread-test' });
    await slot.emitRealtime('cache-changed', { threadId: 'thread-test' });
    await tick();
    expect(slot.getByRole('button').textContent).toBe('cold');
    await act(async () => { release(claudeState(at)); await tick(); });
    expect(slot.getByRole('button').textContent).toBe('cold');
  } finally { slot.lifecycle.unmount(); }
});

test('a failing refresh is tried again after 2, 4, 8 and 16 seconds, then waits for the next request', async () => {
  const at = Date.now() - 60_000;
  let calls = 0;
  const slot = await render(() => { if (calls++ === 0) return claudeState(at); throw new Error('Sync store unavailable'); });
  try {
    await slot.findByRole('button');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await slot.emitRealtime('cache-changed', { threadId: 'thread-test' });
    await act(async () => { await Promise.resolve(); });
    const seen: number[] = [];
    for (const wait of [1_999, 1, 4_000, 8_000, 16_000, 60_000]) {
      await act(async () => { await vi.advanceTimersByTimeAsync(wait); });
      seen.push(calls);
    }
    expect(seen).toEqual([2, 3, 4, 5, 6, 6]);
  } finally { slot.lifecycle.unmount(); }
});

test('Claude: the chip value and meter never read above the lifetime when the last request is stamped well ahead of this clock', async () => {
  const slot = await render(() => claudeState(Date.now() + 90_000));
  try {
    const chip = await slot.findByRole('button');
    expect(chip.textContent).toBe('60m');
    fireEvent.click(chip);
    expect((await slot.findByRole('dialog')).querySelector('[role="meter"]')?.getAttribute('aria-valuenow')).toBe('100');
  } finally { slot.lifecycle.unmount(); }
});

test('opening the popover on stale figures loads them again, after the retries have run out', async () => {
  const at = Date.now() - 60_000;
  let calls = 0;
  let healthy = false;
  const slot = await render(() => {
    calls++;
    if (calls === 1) return claudeState(at);
    if (!healthy) throw new Error('Sync store unavailable');
    return claudeState(at, { invalidatedAt: Date.now() - 1000 });
  });
  try {
    const chip = await slot.findByRole('button');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await slot.emitRealtime('cache-changed', { threadId: 'thread-test' });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(calls).toBe(6);
    expect(chip.hasAttribute('data-stale')).toBe(true);
    healthy = true;
    fireEvent.click(chip);
    await act(async () => { await Promise.resolve(); });
    expect(calls).toBe(7);
    expect(chip.hasAttribute('data-stale')).toBe(false);
    expect(slot.getByRole('dialog').querySelector('.ch-headline strong')?.textContent).toBe('Cold');
    fireEvent.click(chip);
    fireEvent.click(chip);
    await act(async () => { await Promise.resolve(); });
    expect(calls).toBe(7);
  } finally { slot.lifecycle.unmount(); }
});

test('figures that arrive while the newest refresh is still pending are not called out of date', async () => {
  const at = Date.now() - 60_000;
  let retried: (state: CacheState) => void = () => {};
  let calls = 0;
  const slot = await render(() => {
    calls++;
    if (calls === 1) return claudeState(at);
    if (calls === 2) throw new Error('Sync store unavailable');
    if (calls === 3) return new Promise<CacheState>(resolve => { retried = resolve; });
    return new Promise<CacheState>(() => {});
  });
  try {
    const chip = await slot.findByRole('button');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await slot.emitRealtime('cache-changed', { threadId: 'thread-test' });
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(calls).toBe(3);
    expect(chip.hasAttribute('data-stale')).toBe(true);
    await slot.emitRealtime('cache-changed', { threadId: 'thread-test' });
    await act(async () => { retried(claudeState(at, { invalidatedAt: Date.now() - 1000 })); await Promise.resolve(); await Promise.resolve(); });
    expect(chip.textContent).toBe('cold');
    expect(chip.hasAttribute('data-stale')).toBe(false);
  } finally { slot.lifecycle.unmount(); }
});

test('popover summary omits the miss count when there are no misses', async () => {
  const slot = await render(() => claudeState(Date.now() - 60_000));
  try {
    fireEvent.click(await slot.findByRole('button'));
    const dialog = await slot.findByRole('dialog', { name: 'Prompt cache' });
    expect(dialog.querySelector('.ch-summary')?.textContent).toBe('99% cached across the thread');
  } finally { slot.lifecycle.unmount(); }
});

test('clicking a chart bar selects that request and clicking the latest clears the outline', async () => {
  const at = Date.now() - 60_000;
  const history = [
    { at: at - 2 * hour, prompt: 90000, read: 0, write: 90000, miss: null, afterReset: false },
    { at, prompt: 182593, read: 180933, write: 1658, miss: null, afterReset: false },
  ];
  const slot = await render(() => claudeState(at, { history }));
  try {
    fireEvent.click(await slot.findByRole('button'));
    const dialog = await slot.findByRole('dialog', { name: 'Prompt cache' });
    const bars = dialog.querySelectorAll<HTMLElement>('.ch-bars > li');
    expect(dialog.querySelectorAll('.ch-bars > li[data-selected]')).toHaveLength(0);
    fireEvent.click(bars[0]!);
    expect(bars[0]!.hasAttribute('data-selected')).toBe(true);
    expect(slot.getByRole('status').textContent).toBe('0% cached · 90k prompt · read 0 · wrote 90k');
    fireEvent.click(bars[1]!);
    expect(dialog.querySelectorAll('.ch-bars > li[data-selected]')).toHaveLength(0);
    expect(slot.getByRole('status').textContent).toBe('99% cached · 183k prompt · read 181k · wrote 1.7k');
  } finally { slot.lifecycle.unmount(); }
});

test('chip tone keeps critical values visible in collapsed headers while leaving healthy and cold chips neutral', async () => {
  const now = Date.now();
  const warmLow = await render(() => claudeState(now - 55 * 60_000));
  try {
    expect((await warmLow.findByRole('button')).getAttribute('data-tone')).toBe('danger');
  } finally { warmLow.lifecycle.unmount(); }

  const warmWarn = await render(() => claudeState(now - 40 * 60_000));
  try {
    expect((await warmWarn.findByRole('button')).getAttribute('data-tone')).toBe('warn');
  } finally { warmWarn.lifecycle.unmount(); }

  const warmOk = await render(() => claudeState(now - 5 * 60_000));
  try {
    expect((await warmOk.findByRole('button')).getAttribute('data-tone')).toBe(null);
  } finally { warmOk.lifecycle.unmount(); }

  const cold = await render(() => claudeState(now - 2 * hour));
  try {
    expect((await cold.findByRole('button')).getAttribute('data-tone')).toBe(null);
  } finally { cold.lifecycle.unmount(); }

  const codexLow = await render(() => ({ ...initialState(), prompt: 100000, read: 40000,
    last: { at: now - 60_000, prompt: 100000, read: 40000, write: 0, ttlMs: null, model: null } }));
  try {
    expect((await codexLow.findByRole('button')).getAttribute('data-tone')).toBe('danger');
  } finally { codexLow.lifecycle.unmount(); }
});

test('popover for a provider with no lifetime shows hit rate without explanatory prose and omits zero writes', async () => {
  const at = Date.now() - 60_000;
  const slot = await render(() => ({ ...initialState(), prompt: 100000, read: 92000,
    last: { at, prompt: 100000, read: 92000, write: 0, ttlMs: null, model: null }, history: [] }));
  try {
    fireEvent.click(await slot.findByRole('button'));
    const dialog = await slot.findByRole('dialog', { name: 'Prompt cache' });
    expect(dialog.querySelector('.ch-headline')?.textContent).toBe('92%of the last request came from cache');
    expect(dialog.querySelector('.ch-note')).toBe(null);
    expect(dialog.querySelector('[role="meter"]')).toBe(null);
    expect(dialog.querySelector('.ch-empty')?.textContent).toBe('The chart fills in as this thread sends requests.');
  } finally { slot.lifecycle.unmount(); }
});

test('single-request thread hides the chart and picker until a second request arrives', async () => {
  const slot = await render(() => claudeState(Date.now() - 60_000));
  try {
    fireEvent.click(await slot.findByRole('button'));
    const dialog = await slot.findByRole('dialog', { name: 'Prompt cache' });
    expect(dialog.querySelector('.ch-chart')).toBe(null);
    expect(slot.queryByRole('combobox', { name: 'Request details' })).toBe(null);
  } finally { slot.lifecycle.unmount(); }
});

test('compaction shows in the legend and request readout, and popover opens with focus on the scrollable panel', async () => {
  const at = Date.now() - 60_000;
  const history = [
    { at: at - 120_000, prompt: 120000, read: 100000, write: 20000, miss: null, afterReset: false },
    { at, prompt: 45000, read: 0, write: 45000, miss: null, afterReset: true },
  ];
  const slot = await render(() => claudeState(at, { history }));
  try {
    const chip = await slot.findByRole('button');
    fireEvent.click(chip);
    const dialog = await slot.findByRole('dialog', { name: 'Prompt cache' });
    const panel = dialog.querySelector<HTMLElement>('.ch-panel')!;
    expect(panel.tabIndex).toBe(0);
    expect(document.activeElement).toBe(panel);
    expect(dialog.querySelector('.ch-legend')?.textContent).toContain('compaction');
    expect(slot.getByRole('status').textContent).toContain('after compaction');
    fireEvent.click(chip);
    expect(document.activeElement).toBe(chip);
  } finally { slot.lifecycle.unmount(); }
});

test('stale cold popover alerts, keeps the 0% meter empty, and uses normal non-repetitive copy', async () => {
  const at = Date.now() - 2 * hour;
  let calls = 0;
  const slot = await render(() => {
    if (calls++ === 0) return claudeState(at);
    throw new Error('Sync store unavailable');
  });
  try {
    fireEvent.click(await slot.findByRole('button'));
    await slot.emitRealtime('cache-changed', { threadId: 'thread-test' });
    await tick();
    const dialog = slot.getByRole('dialog', { name: 'Prompt cache' });
    expect(dialog.querySelector('.ch-headline')?.textContent).toBe('Coldexpired ~1h 0m ago');
    expect(dialog.querySelector('.ch-note')?.textContent).toBe('The next request rewrites ~183k tokens at 2× input.');
    const meter = dialog.querySelector<HTMLElement>('[role="meter"]')!;
    expect(meter.hasAttribute('data-stale')).toBe(true);
    expect(meter.hasAttribute('data-empty')).toBe(false);
    expect(meter.querySelector<HTMLElement>('i')?.style.width).toBe('0%');
    expect(meter.getAttribute('aria-valuetext')).toBe('Cold');
  } finally { slot.lifecycle.unmount(); }
});

test('compact viewports omit healthy, warn and cold values but keep critical values visible', async () => {
  const now = Date.now();
  const warmOk = await render(() => claudeState(now - 5 * 60_000), { isCompactViewport: true });
  try {
    expect((await warmOk.findByRole('button')).textContent).toBe('');
  } finally { warmOk.lifecycle.unmount(); }

  const warmWarn = await render(() => claudeState(now - 40 * 60_000), { isCompactViewport: true });
  try {
    expect((await warmWarn.findByRole('button')).textContent).toBe('');
  } finally { warmWarn.lifecycle.unmount(); }

  const cold = await render(() => claudeState(now - 2 * hour), { isCompactViewport: true });
  try {
    expect((await cold.findByRole('button')).textContent).toBe('');
  } finally { cold.lifecycle.unmount(); }

  const warmDanger = await render(() => claudeState(now - 55 * 60_000), { isCompactViewport: true });
  try {
    expect((await warmDanger.findByRole('button')).textContent).toMatch(/^[45]m$/);
  } finally { warmDanger.lifecycle.unmount(); }

  const codexDanger = await render(() => ({ ...initialState(), prompt: 100000, read: 40000,
    last: { at: now - 60_000, prompt: 100000, read: 40000, write: 0, ttlMs: null, model: null } }), { isCompactViewport: true });
  try {
    expect((await codexDanger.findByRole('button')).textContent).toBe('40%');
  } finally { codexDanger.lifecycle.unmount(); }
});

test('Codex request readout omits wrote 0 when the provider does not report writes', async () => {
  const at = Date.now() - 60_000;
  const slot = await render(() => ({ ...initialState(), prompt: 220000, read: 130000,
    last: { at, prompt: 120000, read: 60000, write: 0, ttlMs: null, model: null },
    history: [
      { at: at - 600_000, prompt: 100000, read: 70000, write: 0, miss: null, afterReset: false },
      { at, prompt: 120000, read: 60000, write: 0, miss: null, afterReset: false },
    ] }));
  try {
    fireEvent.click(await slot.findByRole('button'));
    await slot.findByRole('dialog');
    expect(slot.getByRole('status').textContent).toBe('50% cached · 120k prompt · read 60k');
  } finally { slot.lifecycle.unmount(); }
});

test('Claude legend omits uncached for sub-3px slivers and shows it once a slice is visible', async () => {
  const at = Date.now() - 60_000;
  // 2k uncached out of 113k is ~1.27 px on a 72 px chart: omitted from bars and legend.
  const tiny = await render(() => claudeState(at, { history: [
    { at: at - 120_000, prompt: 113000, read: 101000, write: 10000, miss: null, afterReset: false },
    { at, prompt: 113000, read: 101000, write: 10000, miss: null, afterReset: false },
  ] }));
  try {
    fireEvent.click(await tiny.findByRole('button'));
    const dialog = await tiny.findByRole('dialog');
    expect(dialog.querySelector('.ch-legend')?.textContent).toBe('cachedwritten');
    expect(dialog.querySelector('[data-part="rest"]')).toBe(null);
  } finally { tiny.lifecycle.unmount(); }

  // 10k uncached out of 100k is 7.2 px: drawn on the bar and listed in the legend.
  const visible = await render(() => claudeState(at, { history: [
    { at: at - 120_000, prompt: 100000, read: 80000, write: 10000, miss: null, afterReset: false },
    { at, prompt: 100000, read: 80000, write: 10000, miss: null, afterReset: false },
  ] }));
  try {
    fireEvent.click(await visible.findByRole('button'));
    const dialog = await visible.findByRole('dialog');
    expect(dialog.querySelector('.ch-legend')?.textContent).toBe('cachedwrittenuncached');
    expect(dialog.querySelectorAll('.ch-bars [data-part="rest"]')).toHaveLength(2);
  } finally { visible.lifecycle.unmount(); }
});

test('chip accessible name uses the coarse countdown instead of mutating every second', async () => {
  vi.useFakeTimers({ now: 1_700_000_000_000 });
  const slot = await render(() => claudeState(Date.now() - 10 * 60_000 - 10_000));
  try {
    await act(async () => { await Promise.resolve(); });
    const chip = slot.getByRole('button');
    const before = chip.getAttribute('aria-label');
    expect(before).toMatch(/^Prompt cache 49m\. Cache expires in about 49m \(1h lifetime\)/);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(chip.getAttribute('aria-label')).toBe(before);
    expect(chip.getAttribute('title')).toMatch(/^Cache expires in ~49:49 \(1h lifetime\)/);
  } finally { slot.lifecycle.unmount(); }
});

test('cold timer slows from 1 second to 60 seconds once expired for over a minute', async () => {
  vi.useFakeTimers({ now: 1_700_000_000_000 });
  const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
  // Expired 59 seconds ago: starts on 1s timer, then switches to 60s once 60s past expiry.
  const slot = await render(() => claudeState(Date.now() - hour - 59_000));
  try {
    await act(async () => { await Promise.resolve(); });
    expect(setIntervalSpy.mock.calls.some(([, ms]) => ms === 1000)).toBe(true);
    expect(setIntervalSpy.mock.calls.some(([, ms]) => ms === 60_000)).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(setIntervalSpy.mock.calls.some(([, ms]) => ms === 60_000)).toBe(true);
  } finally {
    setIntervalSpy.mockRestore();
    slot.lifecycle.unmount();
  }
});

test('Codex opens on a neutral cold start, then warns on a second zero-read request', async () => {
  const usage = (at: number) => bbSample('codex', { inputTokens: 8000, cachedInputTokens: 0 }, at);
  let state = observe(initialState(), { kind: 'usage', sample: usage(1) });
  const slot = await render(() => state);
  try {
    const chip = await slot.findByRole('button');
    expect(chip.textContent).toBe('cold start');
    expect(chip.title).toContain('cold start · 0% cached');
    expect(chip.getAttribute('data-tone')).toBeNull();
    expect(chip.querySelector('[data-tone="danger"]')).toBeNull();
    expect(chip.getAttribute('aria-label')?.match(/cold start/g)).toHaveLength(1);
    expect(chip.querySelector('.bbp-chip-dot.ch-neutral')).not.toBeNull();
    fireEvent.click(chip);
    const dialog = await slot.findByRole('dialog');
    expect(dialog.textContent).toContain('cold start · 0% cached');
    expect(dialog.textContent).not.toContain('miss');
    expect(dialog.querySelector('[data-level="danger"]')).toBeNull();
    state = observe(state, { kind: 'usage', sample: usage(2) });
    await slot.emitRealtime('cache-changed', props);
    await slot.findByRole('region', { name: 'Recent misses' });
    expect(chip.getAttribute('data-tone')).toBe('danger');
    expect(dialog.textContent).not.toContain('cold start');
  } finally { slot.lifecycle.unmount(); }
});

test('a Claude cold start keeps its write countdown and yields to expiry', async () => {
  const at = Date.now() - 60_000;
  const first = (time: number) => observe(initialState(), { kind: 'usage',
    sample: { at: time, prompt: 8000, read: 0, write: 8000, ttlMs: hour, model: 'sample' } });
  let state = first(at);
  const slot = await render(() => state);
  try {
    const chip = await slot.findByRole('button');
    expect(chip.title).toContain('cold start · 0% cached');
    expect(chip.getAttribute('data-tone')).toBeNull();
    fireEvent.click(chip);
    const dialog = await slot.findByRole('dialog');
    expect(dialog.textContent).toContain('cold start · 0% cached');
    expect(slot.getByRole('meter').getAttribute('aria-valuenow')).toBe('98');
    state = first(at - hour);
    await slot.emitRealtime('cache-changed', props);
    await slot.findByText('Cold');
    expect(chip.title).not.toContain('cold start');
    expect(dialog.textContent).not.toContain('cold start');
  } finally { slot.lifecycle.unmount(); }
});

test('a first Claude write with 10% left keeps its critical countdown visible in a compact header', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const state = observe(initialState(), { kind: 'usage',
    sample: { at: Date.now() - 270_000, prompt: 8000, read: 0, write: 8000, ttlMs: 300_000, model: 'sample' } });
  const slot = await render(() => state, { isCompactViewport: true });
  try {
    const chip = await slot.findByRole('button');
    expect(chip.getAttribute('data-tone')).toBe('danger');
    expect(chip.textContent).toBe('0:30');
    expect(chip.title).toContain('cold start · 0% cached');
    fireEvent.click(chip);
    expect((await slot.findByRole('dialog')).textContent).toContain('cold start · 0% cached');
    expect(slot.getByRole('meter').getAttribute('data-tone')).toBe('danger');
  } finally { slot.lifecycle.unmount(); }
});

test('one long turn distinguishes the request streak from the stable turn count', async () => {
  let state = initialState();
  for (let at = 0; at < 40; at++) {
    state = observe(state, { kind: 'usage', turnId: 'single',
      sample: bbSample('codex', { inputTokens: 10000, cachedInputTokens: at ? 9900 : 0 }, at) });
  }
  const slot = await render(() => state);
  try {
    fireEvent.click(await slot.findByRole('button'));
    expect((await slot.findByRole('figure')).textContent).toContain('Hit streak 39 requests · Longest stable prefix 1 turn');
  } finally { slot.lifecycle.unmount(); }
});

test('the chart summarises prefix reuse and counts causes beyond the four recent misses', async () => {
  let state = initialState();
  for (const [index, read] of [0, 9900, 9800, 0, 0, 0, 0, 0, 9700].entries()) {
    if (index === 3) state = observe(state, { kind: 'signal', signal: 'tools' });
    state = observe(state, { kind: 'usage', turnId: String(index),
      sample: { at: index, read, write: 0, prompt: 10000, model: null, ttlMs: null } });
  }
  const slot = await render(() => state);
  try {
    fireEvent.click(await slot.findByRole('button'));
    const chart = await slot.findByRole('figure');
    expect(chart.textContent).toContain('Hit streak 1 request · Longest stable prefix 3 turns');
    expect(chart.textContent).toContain('4 unexplained');
    expect(chart.textContent).toContain('1 tools, skills or MCP changed');
    const recent = slot.getByRole('region', { name: 'Recent misses' });
    expect(recent.querySelectorAll('li')).toHaveLength(4);
    expect(recent.textContent).toContain('unexplained, after 0s idle');
  } finally { slot.lifecycle.unmount(); }
});

test('a single recorded Codex prompt from before history tracking still starts neutrally', async () => {
  const last = bbSample('codex', { inputTokens: 4096, cachedInputTokens: 0 }, 1);
  const slot = await render(() => ({ ...initialState(), last, prompt: last.prompt }));
  try {
    const chip = await slot.findByRole('button');
    expect(chip.title).toContain('cold start · 0% cached');
    expect(chip.getAttribute('data-tone')).toBeNull();
  } finally { slot.lifecycle.unmount(); }
});

test('a reading the server could not sync shows as stale with its own age, though it loaded fine', async () => {
  const now = Date.now();
  let synced = false;
  const slot = await render(() => synced ? claudeState(now - 60_000)
    : { ...claudeState(now - 13 * 60_000), stale: true, updatedAt: now - 12 * 60_000 });
  try {
    const chip = await slot.findByRole('button');
    expect(chip.hasAttribute('data-stale')).toBe(true);
    expect(chip.textContent).toMatch(/^4[67]m$/);
    expect(chip.title).toMatch(/^Not updated since .+ · 12m ago: the last refresh failed\n/);
    fireEvent.click(chip);
    const dialog = await slot.findByRole('dialog', { name: 'Prompt cache' });
    expect(slot.getByRole('alert').textContent).toMatch(/ · 12m ago: the last refresh failed$/);
    expect(dialog.querySelector('.ch-status')?.hasAttribute('data-stale')).toBe(true);
    synced = true;
    await slot.emitRealtime('cache-changed', { threadId: 'thread-test' });
    await tick();
    expect(chip.hasAttribute('data-stale')).toBe(false);
    expect(slot.queryByRole('alert')).toBe(null);
  } finally { slot.lifecycle.unmount(); }
});

test('the age of a stale reading keeps counting for a provider with no cache countdown', async () => {
  vi.useFakeTimers({ now: 1_700_000_000_000 });
  const now = Date.now();
  const slot = await render(() => ({ ...initialState(), prompt: 100000, read: 92000, stale: true, updatedAt: now - 5 * 60_000,
    last: { at: now - 5 * 60_000, prompt: 100000, read: 92000, write: 0, ttlMs: null, model: null } }));
  try {
    await act(async () => { await Promise.resolve(); });
    const chip = slot.getByRole('button');
    expect(chip.title).toContain(' · 5m ago: ');
    const name = chip.getAttribute('aria-label');
    expect(name).toMatch(/Not updated since [^·]+: the last refresh failed/);
    await act(async () => { await vi.advanceTimersByTimeAsync(2 * 60_000); });
    expect(chip.title).toContain(' · 7m ago: ');
    expect(chip.getAttribute('aria-label')).toBe(name);
  } finally { slot.lifecycle.unmount(); }
});

test('the popover labels the expiry countdown and clock time as estimates', async () => {
  const slot = await render(() => claudeState(Date.now() - 60_000));
  try {
    fireEvent.click(await slot.findByRole('button'));
    const dialog = await slot.findByRole('dialog', { name: 'Prompt cache' });
    expect(dialog.querySelector('.ch-headline')?.textContent).toMatch(/left of 1h \(est\.\) · cold at ~\d/);
    expect(slot.getByRole('meter').getAttribute('aria-valuetext')).toMatch(/^about 5[89]:\d\d left of 1h$/);
  } finally { slot.lifecycle.unmount(); }
});
