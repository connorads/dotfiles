// @vitest-environment jsdom
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent } from '@testing-library/react';
import { createFakeSdk } from '@get-bb/plugin-sdk/testing';
import { renderSlot } from '@get-bb/plugin-sdk/testing/app';
import type { Recording, rpcContract, Timeline } from '../contracts';
import type { NativeReport, RawIndexResult } from '../native-contract';
import { ConnectedContextPanel } from './connected-panel';
import { openPanels } from './panel-tab';
import { TraceChip } from './trace-chip';

beforeAll(() => {
  // jsdom has no modal dialogs.
  if (!('showModal' in HTMLDialogElement.prototype)) Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { value(this: HTMLDialogElement) { this.open = true; }, configurable: true });
  if (!('close' in HTMLDialogElement.prototype)) Object.defineProperty(HTMLDialogElement.prototype, 'close', { value(this: HTMLDialogElement) { this.open = false; }, configurable: true });
});
afterEach(cleanup);
const threadId = 'thread-demo';
const report: NativeReport = { kind: 'available', provider: 'codex', scope: 'last-request', capturedAt: '2026-01-01T12:00:00Z', providerSessionId: 'session-demo', requestId: 'request-demo', method: 'Synthetic', totalTokens: 900, notes: [],
  categories: [{ id: 'shell', bucket: 'shell', label: 'Shell', kind: 'used', tokens: 900, entries: [{ id: 'input[0]', label: 'exec_command result 0', tokens: 900, rawIndex: 0 }] }] };

const measuredAt = Date.parse('2026-01-01T12:01:00Z');
const step = (prompt: number) => ({ index: 1, at: measuredAt, prompt, added: prompt, cacheRead: null, model: null, boundary: null, bucket: null });
function setup(providerId = 'codex') {
  const recording: Recording = { enabled: true, writer: 'stopped' };
  const state = { used: 1000, output: 0, latest: 'thread/contextWindowUsage/updated', recording, contexts: 0, offline: false, session: 'session-demo' as string | null, nativeFails: false, requestId: 'request-demo',
    timeline: (): Timeline | Promise<Timeline> => ({ steps: [step(state.used - state.output)], source: 'events', error: null }) };
  const usage = () => ({ type: 'thread/tokenUsage/updated', createdAt: measuredAt, data: { providerThreadId: state.session, tokenUsage: { last: { totalTokens: state.used, inputTokens: state.used - state.output, cachedInputTokens: 0, outputTokens: state.output } } } });
  const identity = () => state.session ? { type: 'thread/identity', data: { providerThreadId: state.session } } : { type: 'thread/context/cleared', data: {} };
  const listeners = new Set<() => void>();
  const { sdk } = createFakeSdk({ pluginId: 'context-inspector', overrides: {
    threads: {
      get: () => { if (state.offline) throw new Error('offline'); return { id: threadId, environmentId: 'environment-demo', providerId }; },
      context: () => { state.contexts++; return { usage: { usedTokens: state.used, modelContextWindow: 10_000, estimated: false } }; },
      defaultExecutionOptions: () => null,
      events: { list: ({ types }) => types?.[0] === 'thread/identity' ? [identity()] : types?.[0] === 'thread/tokenUsage/updated' ? [usage()] : [{ type: state.latest, data: {} }] },
    },
    environments: { get: () => ({ hostId: 'host-demo' }) },
  } });
  const options: NonNullable<Parameters<typeof renderSlot<{ threadId: string }, typeof rpcContract>>[2]> = {
    rpc: {
      owner: () => ({ kind: 'unavailable', reason: '' }), purge: () => ({ purged: true }), tracing: ({ enabled }) => ({ enabled }),
      native: () => { if (state.nativeFails) throw new Error('Synthetic failure'); return ({ providerId, tracingEnabled: true, report: providerId === 'codex' && state.session === report.providerSessionId ? report : { kind: 'unavailable', reason: 'None.' } }); },
      timeline: () => state.timeline(),
      recording: () => state.recording, exportSnapshot: () => ({ path: '/synthetic/export', files: [], hasRequest: false }),
      rawIndex: (): RawIndexResult => ({ kind: 'available', requestId: state.requestId, providerSessionId: 'session-demo', capturedAt: report.capturedAt, totalTokens: 900,
        parts: [{ index: 0, slot: 'messages', path: 'input[0]', bucket: 'shell', title: `Part of ${state.requestId}`, excerpt: null, tokens: 900, offset: 0, chars: 9, side: null, failed: false }] }),
      rawPart: ({ requestId }) => ({ kind: 'available', requestId, index: 0, sections: [{ kind: 'text', text: 'synthetic', chars: 9 }] }),
    },
    sdk: {
      subscribe: ({ callback }) => { const fire = () => { Reflect.apply(callback, undefined, []); }; listeners.add(fire); return () => { listeners.delete(fire); }; },
      threads: { get: args => sdk.threads.get(args), context: args => sdk.threads.context(args), defaultExecutionOptions: args => sdk.threads.defaultExecutionOptions(args), events: { list: args => sdk.threads.events.list(args) } },
      environments: { get: args => sdk.environments.get(args) },
    },
  };
  const change = (times = 1) => act(async () => { for (let count = 0; count < times; count++) for (const listener of listeners) listener(); await new Promise(resolve => setTimeout(resolve, 600)); });
  return { state, options, change, listeners };
}
const panel = (options: ReturnType<typeof setup>['options']) => renderSlot({ component: ConnectedContextPanel }, { threadId }, options);

it('attributes a Codex prompt from its trace and keeps the remainder apart', async () => {
  const { options } = setup();
  const slot = panel(options);
  expect(await slot.findByText('1k / 10k')).toBeTruthy();
  expect(await slot.findByRole('region', { name: 'Reconciliation' })).toBeTruthy();
  expect(slot.getByRole('region', { name: 'Session' }).textContent).toContain('Shell');
});
it('coalesces a burst of changes into one read and shows the new count', async () => {
  const { options, state, change } = setup('acp-demo');
  const slot = panel(options);
  await slot.findByText('1k / 10k');
  const before = state.contexts;
  state.used = 2500;
  await change(20);
  expect(slot.getByText('2.5k / 10k')).toBeTruthy();
  expect(state.contexts - before).toBe(1);
});
it('drops the count after a compaction until the next request', async () => {
  const { options, state, change } = setup('acp-demo');
  const slot = panel(options);
  await slot.findByText('1k / 10k');
  state.latest = 'thread/compacted';
  await change();
  expect(slot.getByLabelText('Not measured')).toBeTruthy();
  state.latest = 'thread/contextWindowUsage/updated';
  state.used = 300;
  await change();
  expect(slot.getByText('300 / 10k')).toBeTruthy();
});
it('counts as the open panel for its thread and stops listening when it closes', async () => {
  const { options, listeners } = setup('acp-demo');
  const slot = panel(options);
  await slot.findByText('1k / 10k');
  expect([openPanels.has(threadId), listeners.size]).toEqual([true, 1]);
  slot.unmount();
  expect([openPanels.has(threadId), listeners.size]).toEqual([false, 0]);
});
it('offers a retry when the thread cannot be read', async () => {
  const { options, state } = setup();
  state.offline = true;
  const slot = panel(options);
  const retry = await slot.findByRole('button', { name: 'Try again' });
  state.offline = false;
  fireEvent.click(retry);
  expect(await slot.findByText('1k / 10k')).toBeTruthy();
});

it('shows the Trace rec chip only while recording is on or still running', async () => {
  const { options, state } = setup();
  const slot = renderSlot({ component: TraceChip }, { threadId, projectId: 'project-demo', isCompactViewport: false }, options);
  expect(await slot.findByRole('button', { name: /^Trace recording\. Codex will record/ })).toBeTruthy();
  state.recording = { enabled: false, writer: 'writing' };
  await slot.emitRealtime('recording-changed', { threadId });
  expect(await slot.findByRole('button', { name: /records until it stops/ })).toBeTruthy();
  state.recording = { enabled: false, writer: 'stopped' };
  await slot.emitRealtime('recording-changed', { threadId: 'thread-other' });
  expect(slot.getByRole('button')).toBeTruthy();
  await slot.emitRealtime('recording-changed', { threadId });
  await vi.waitFor(() => expect(slot.queryByRole('button')).toBeNull());
});
it('keeps the warning while nothing shows that the writer stopped, and checks again by itself', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const { options, state } = setup();
    state.recording = { enabled: false, writer: 'unknown' };
    const slot = renderSlot({ component: TraceChip }, { threadId, projectId: 'project-demo', isCompactViewport: false }, options);
    expect(await slot.findByRole('button', { name: /may still record/ })).toBeTruthy();
    state.recording = { enabled: false, writer: 'writing' };
    await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
    expect(slot.getByRole('button', { name: /records until it stops/ })).toBeTruthy();
    state.recording = { enabled: false, writer: 'stopped' };
    await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
    expect(slot.queryByRole('button')).toBeNull();
  } finally { vi.useRealTimers(); }
});

it('measures a Codex prompt without the response that the window also holds', async () => {
  const { options, state } = setup();
  Object.assign(state, { used: 1200, output: 200 });
  const slot = panel(options);
  expect(await slot.findByText('1.2k / 10k')).toBeTruthy();
  expect((await slot.findByRole('region', { name: 'Reconciliation' })).querySelector('header')?.textContent).toBe('Reconciliation100');
  expect(slot.getByText(/Measured prompt 1,000 tokens/)).toBeTruthy();
});
it('never lets a slow first read replace a newer one', async () => {
  const { options, state, change } = setup('acp-demo');
  let finish: (value: Timeline) => void = () => {};
  const first = new Promise<Timeline>(resolve => { finish = resolve; });
  const now = state.timeline;
  state.timeline = () => first;
  const slot = panel(options);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  Object.assign(state, { used: 2000, timeline: now });
  await change();
  await act(async () => { finish({ steps: [step(1000)], source: 'events', error: null }); await new Promise(resolve => setTimeout(resolve, 20)); });
  expect(slot.getByText('2k / 10k')).toBeTruthy();
  expect(slot.queryByText('1k / 10k')).toBeNull();
});
it('drops the report, the pin and the Raw reader of a cleared session', async () => {
  const { options, state, change } = setup();
  const slot = panel(options);
  fireEvent.click(await slot.findByRole('button', { name: /^Shell.*900/, expanded: false }));
  fireEvent.click(slot.getByRole('button', { name: /Open raw text/ }));
  expect(await slot.findByRole('dialog', { name: 'Raw context' })).toBeTruthy();
  Object.assign(state, { session: null, latest: 'thread/context/cleared' });
  await change();
  expect(slot.queryByRole('dialog')).toBeNull();
  expect(slot.queryByText('Shell')).toBeNull();
  Object.assign(state, { session: 'session-next', latest: 'thread/contextWindowUsage/updated', used: 300 });
  await change();
  expect(slot.getByText('300 / 10k')).toBeTruthy();
  expect(slot.queryByRole('region', { name: 'Session' })).toBeNull();
});
it('opens a listed part only in the request it was listed from', async () => {
  const { options, state } = setup();
  const slot = panel(options);
  fireEvent.click(await slot.findByRole('button', { name: /^Shell.*900/, expanded: false }));
  state.requestId = 'request-next';
  fireEvent.click(slot.getByRole('button', { name: /Open raw text/ }));
  expect(await slot.findByText(/belongs to an earlier request/)).toBeTruthy();
  expect(slot.queryByText('Part of request-next')).toBeNull();
  const reads = slot.rpcCalls.filter(call => call.method === 'native').length;
  fireEvent.click(slot.getByRole('button', { name: 'Show the latest request' }));
  expect((await slot.findAllByText('Part of request-next')).length).toBeGreaterThan(0);
  expect(slot.rpcCalls.filter(call => call.method === 'native')).toHaveLength(reads + 1);
});
it('shows one report in the ledger and in the diagnostics, also after a failed read', async () => {
  const { options, state } = setup();
  const slot = panel(options);
  await slot.findByRole('region', { name: 'Session' });
  state.nativeFails = true;
  fireEvent.click(slot.getByText('Read latest request'));
  expect(await slot.findByText(/Native context read failed\. The report below is from the last good read/)).toBeTruthy();
  expect(slot.getByRole('region', { name: 'Session' }).textContent).toContain('Shell');
  expect(slot.getByRole('region', { name: 'Used material estimates' }).textContent).toContain('Shell');
});
it('says that the history failed instead of showing none, and keeps it through a retry', async () => {
  const { options, state, change } = setup('acp-demo');
  const now = state.timeline;
  state.timeline = () => Promise.reject(new Error('Synthetic timeout'));
  const slot = panel(options);
  const history = await slot.findByRole('region', { name: 'Requests over time' });
  expect(history.textContent).toContain('The request history could not be read.');
  state.timeline = now;
  fireEvent.click(slot.getByRole('button', { name: 'Try again' }));
  expect(await slot.findByRole('listbox', { name: /Tokens added over 1 request/ })).toBeTruthy();
  expect(slot.queryByText(/could not be read/)).toBeNull();
  state.timeline = () => Promise.reject(new Error('Synthetic timeout'));
  await change();
  expect(slot.getByText(/could not be read/)).toBeTruthy();
  expect(slot.getByRole('listbox', { name: /Tokens added over 1 request/ })).toBeTruthy();
});
