// @vitest-environment jsdom
import { beforeAll, expect, test, vi } from 'vitest';
import { act, fireEvent, waitFor } from '@testing-library/react';
import { makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { renderSlot } from '@get-bb/plugin-sdk/testing/app';
import type { PluginRpcTestHandlers } from '@get-bb/plugin-sdk/testing/app';
import { toast } from 'sonner';
import { useComposer } from '@get-bb/plugin-sdk/app';
import type { ComposerSelection, PluginComposerApi } from '@get-bb/plugin-sdk/app';
import { Switcher } from './switcher.tsx';
import type { HistoryConflict, rpcContract } from '../../contracts.ts';
import type { Favourite } from '../../src/models/contract.ts';
import { openUsage } from '../usage/overlay-store.ts';

vi.mock('../usage/overlay-store.ts', async importOriginal => ({ ...await importOriginal<object>(), openUsage: vi.fn() }));

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
});
let closed = 0;
let current: PluginComposerApi | null = null;
function TestSwitcher() {
  const composer = useComposer();
  current = composer;
  return <Switcher composer={composer} onClose={() => { closed++; composer.focus(); }} />;
}

const sol: Favourite = { id: 'a', slot: 1, name: '', providerId: 'codex', model: 'sol', reasoningLevel: 'high' };
const opus: Favourite = { id: 'b', slot: 2, name: '', providerId: 'claude-code', model: 'opus', reasoningLevel: 'low' };
const profiles = [
  { id: 'summit', label: 'Summit', configDir: '/p/summit', key: 'S' },
  { id: 'trove', label: 'Trove', configDir: '/p/trove', key: 'T' },
];
const levels = ['low', 'medium', 'high'].map(reasoningEffort => ({ reasoningEffort, description: '' }));
const catalogue: Record<string, { name: string; models: string[] }> = {
  codex: { name: 'Codex', models: ['sol', 'luna'] },
  'claude-code': { name: 'Claude Code', models: ['opus', 'haiku'] },
  'acp-antigravity': { name: 'Antigravity', models: ['argon'] },
  'acp-antigravity-profile-secondary': { name: 'Antigravity · Secondary', models: ['argon'] },
};

type Options = { selection?: Partial<ComposerSelection>; running?: boolean; favourites?: Favourite[]; single?: boolean; currentId?: string; connectors?: Record<string, boolean>;
  unsupported?: boolean; handoff?: boolean; newThread?: boolean; daybreak?: boolean; ultrafast?: boolean; chooseResult?: Promise<never>; conflict?: HistoryConflict;
  // A provider listed in `slow` answers only once `gate` settles; `failures` sets a provider's model-load error code.
  slow?: string[]; gate?: Promise<void>; failures?: Record<string, string>; environmentId?: string };
// Each render reads models from its own environment unless a test shares one, so remembered catalogues stay per test.
let environments = 0;
function render(options: Options = {}) {
  const environmentId = options.environmentId ?? `env-${++environments}`;
  const selection = { providerId: 'claude-code', model: 'opus', reasoningLevel: 'low', environment: { type: 'host' as const, hostId: 'h', workspace: { type: 'personal' as const } }, ...options.selection };
  let saved = options.favourites ?? [sol, opus];
  let currentId = options.currentId ?? 'summit';
  let pendingId: string | null = null;
  let daybreak = options.daybreak ?? false;
  const connectors = options.connectors ?? {};
  const tiers = [{ id: 'fast', label: 'Fast' }, ...(options.ultrafast ? [{ id: 'ultrafast', label: 'Ultrafast' }] : [])];
  const slot = renderSlot<Record<string, never>, typeof rpcContract>({ component: TestSwitcher }, {}, {
    composer: { text: 'Keep this draft', isRunning: options.running, selection,
      scope: options.newThread ? { kind: 'new-thread', projectId: null } : { kind: 'thread', threadId: 'thread-test', projectId: 'project-test', environmentId } },
    rpc: ({
      'favourites.list': () => saved,
      'favourites.add': input => { saved = [...saved, { ...input, id: 'new', slot: 3 }]; return saved; },
      'favourites.remove': input => { saved = saved.filter(f => f.id !== input.id); return saved; },
      'favourites.remember': input => { saved = saved.map(f => {
        if (f.id !== input.id) return f;
        const next = { ...f };
        if (input.reasoningLevel === null) delete next.reasoningLevel;
        else if (input.reasoningLevel) next.reasoningLevel = input.reasoningLevel;
        if (input.serviceTier === null) delete next.serviceTier;
        else if (input.serviceTier) next.serviceTier = input.serviceTier;
        return next;
      }); return saved; },
      'favourites.move': input => {
        const sorted = [...saved].sort((a, b) => a.slot - b.slot);
        const index = sorted.findIndex(f => f.id === input.id);
        const target = index + (input.direction === 'up' ? -1 : 1);
        if (index !== -1 && target >= 0 && target < sorted.length) {
          const a = sorted[index]!, b = sorted[target]!;
          sorted[index] = { ...a, slot: b.slot };
          sorted[target] = { ...b, slot: a.slot };
          saved = sorted.sort((x, y) => x.slot - y.slot);
        }
        return saved;
      },
      antigravityAccounts: () => [
        { id: 'acp-antigravity', label: 'Default', configDir: null, key: 'D' },
        { id: 'acp-antigravity-profile-secondary', label: 'Secondary', configDir: null, key: 'S' },
      ],
      antigravityQuota: () => ({ status: 'ok', observedAt: 0, windows: [], message: null }),
      accounts: () => options.unsupported ? { supported: false, target: 'thread', profiles: [], currentId: 'default', pendingId: null }
        : { supported: true, target: options.handoff ? 'next' : 'thread', profiles: options.single ? profiles.slice(0, 1) : profiles, currentId, pendingId },
      choose: input => {
        if (options.chooseResult) return options.chooseResult;
        if (options.conflict && !input.replace) return { currentId, conflict: options.conflict };
        if (options.running) pendingId = input.profileId === currentId ? null : input.profileId;
        else currentId = input.profileId;
        return { currentId, conflict: null };
      },
      'connectors.get': () => ({ enabled: false, launch: 'pending', mode: 'account', accounts: connectors, profileId: 'summit', restartPending: false }),
      usage: input => ({ status: 'ok', message: null, observedAt: 0, windows: [{ id: 'five_hour', label: 'Five hours', usedPercent: input.profileId === 'trove' ? 92 : 30, resetsAt: null, cost: null }] }),
      nextThreadQuota: () => ({ status: 'ok', message: null, observedAt: 0, windows: [] }),
    } as Partial<PluginRpcTestHandlers<typeof rpcContract>> as PluginRpcTestHandlers<typeof rpcContract>),
    sdk: {
      threads: {
        get: async () => makeThreadResponse({ id: 'thread-test', environmentId, providerId: selection.providerId }),
        timeline: async () => ({ sessionOptions: selection.providerId === 'codex'
          ? [{ id: 'daybreak', label: 'Daybreak', type: 'boolean', value: daybreak, pendingValue: null, category: null, description: null }] : [] }),
        update: async (input: { sessionOptions?: { daybreak?: boolean } }) => {
          if (typeof input.sessionOptions?.daybreak === 'boolean') daybreak = input.sessionOptions.daybreak;
          return makeThreadResponse({ id: 'thread-test' });
        },
      },
      environments: { get: async () => ({ hostId: 'h' }) },
      system: { executionOptions: async ({ providerId = selection.providerId }: { providerId?: string }) => {
        if (options.slow?.includes(providerId)) await options.gate;
        const failure = options.failures?.[providerId];
        return {
        providers: Object.entries(catalogue).map(([id, value]) => ({ id, available: true, displayName: value.name,
          capabilities: { supportsServiceTier: id === 'codex' } })),
        models: (catalogue[providerId]?.models ?? []).map(model => ({ model, id: model, displayName: model[0]!.toUpperCase() + model.slice(1),
          defaultReasoningEffort: 'medium', supportedReasoningEfforts: levels, ...(providerId === 'codex' ? { supportedServiceTiers: tiers, sessionOptions: [{ id: 'daybreak', label: 'Daybreak', type: 'boolean', value: false }] } : {}) })),
        ...(failure ? { models: [] } : {}),
        modelLoadError: failure ? { code: failure, detail: `${failure} detail`, providerId } : null,
      }; } },
    } as never,
  });
  return slot;
}
const calls = (slot: ReturnType<typeof render>, method: string) => slot.inspection.rpcCalls.filter(call => call.method === method).map(call => call.input);
const dialog = (slot: ReturnType<typeof render>) => slot.getByRole('dialog', { name: 'Switch model' });

test('favourites list in slot order with the current one checked, and a digit applies a favourite without sending', async () => {
  const slot = render();
  try {
    await slot.findByRole('button', { name: '2. Opus' });
    expect(slot.getByRole('button', { name: '2. Opus' }).getAttribute('aria-current')).toBe('true');
    fireEvent.keyDown(dialog(slot), { key: '1' });
    await waitFor(() => expect(slot.inspection.composer.selection?.model).toBe('sol'));
    expect(slot.inspection.composer.selection?.reasoningLevel).toBe('high');
    expect(slot.inspection.composer.submits).toEqual([]);
    expect(slot.inspection.composer.text).toBe('Keep this draft');
  } finally { slot.lifecycle.unmount(); }
});

test('an account letter switches the Claude account and the account row shows each letter', async () => {
  const slot = render();
  try {
    const trove = await slot.findByRole('button', { name: 'Trove' });
    expect(trove.getAttribute('aria-keyshortcuts')).toBe('T');
    fireEvent.keyDown(dialog(slot), { key: 't' });
    await waitFor(() => expect(calls(slot, 'choose')).toEqual([{ threadId: 'thread-test', profileId: 'trove', replace: false }]));
    await waitFor(() => expect(slot.getByRole('button', { name: 'Trove' }).getAttribute('aria-pressed')).toBe('true'));
  } finally { slot.lifecycle.unmount(); }
});

test('a handoff to Claude chooses the new thread\'s account and reads its quota like a new-thread draft', async () => {
  const slot = render({ handoff: true });
  try {
    fireEvent.click(await slot.findByRole('button', { name: 'Trove' }));
    await waitFor(() => expect(calls(slot, 'choose')).toEqual([{ threadId: 'thread-test', profileId: 'trove', replace: false }]));
    await waitFor(() => expect(slot.getByRole('button', { name: 'Trove' }).getAttribute('aria-pressed')).toBe('true'));
    expect(calls(slot, 'nextThreadQuota').length).toBeGreaterThan(0);
    expect(calls(slot, 'usage')).toEqual([]);
  } finally { slot.lifecycle.unmount(); }
});

test('mid-turn the chosen account is marked for the next turn', async () => {
  const slot = render({ running: true });
  try {
    await slot.findByRole('button', { name: 'Trove' });
    fireEvent.keyDown(dialog(slot), { key: 'T' });
    await slot.findByRole('button', { name: 'Trove, next turn' });
  } finally { slot.lifecycle.unmount(); }
});

test('the account row is hidden for a model without accounts and for a single account', async () => {
  const codex = render({ selection: { providerId: 'codex', model: 'sol', reasoningLevel: 'high' } });
  try {
    await codex.findByRole('button', { name: '1. Sol' });
    expect(codex.queryByRole('group', { name: 'Claude account' })).toBeNull();
    expect(calls(codex, 'accounts')).toEqual([]);
  } finally { codex.lifecycle.unmount(); }
  const single = render({ single: true });
  try {
    await single.findByRole('button', { name: '2. Opus' });
    await waitFor(() => expect(calls(single, 'accounts')).toHaveLength(1));
    expect(single.queryByRole('group', { name: 'Claude account' })).toBeNull();
  } finally { single.lifecycle.unmount(); }
});

test('the picker shows account quota without native connector controls', async () => {
  const slot = render({ connectors: { trove: true } });
  try {
    await waitFor(() => expect(slot.container.querySelector('[data-account="trove"]')?.closest('.sw-ring')?.getAttribute('data-tone')).toBe('critical'));
    expect(slot.getByRole('button', { name: 'Trove' })).toBeTruthy();
    expect(slot.queryByTitle('Connectors on')).toBeNull();
    expect(slot.queryByRole('switch', { name: /connectors/i })).toBeNull();
  } finally { slot.lifecycle.unmount(); }
});

test('left and right change effort and the current favourite remembers it', async () => {
  const slot = render();
  try {
    await slot.findByRole('button', { name: '2. Opus' });
    fireEvent.keyDown(dialog(slot), { key: 'ArrowRight' });
    await waitFor(() => expect(slot.inspection.composer.selection?.reasoningLevel).toBe('medium'));
    await waitFor(() => expect(calls(slot, 'favourites.remember')).toEqual([{ id: 'b', reasoningLevel: 'medium' }]));
  } finally { slot.lifecycle.unmount(); }
});

test('a current model that is not a favourite leads the list and Cmd+S keeps it with its effort', async () => {
  const slot = render({ selection: { providerId: 'claude-code', model: 'haiku', reasoningLevel: 'high' } });
  try {
    await slot.findByRole('button', { name: 'Keep Haiku as a favourite' });
    fireEvent.keyDown(dialog(slot), { key: 's', metaKey: true });
    await waitFor(() => expect(calls(slot, 'favourites.add')).toEqual([{ name: '', providerId: 'claude-code', model: 'haiku', reasoningLevel: 'high' }]));
    await slot.findByRole('button', { name: '3. Haiku' });
  } finally { slot.lifecycle.unmount(); }
});

test('slash opens search across providers; Enter uses the highlighted model and Escape returns', async () => {
  const slot = render();
  try {
    await slot.findByRole('button', { name: '2. Opus' });
    fireEvent.keyDown(dialog(slot), { key: '/' });
    const input = await slot.findByRole('combobox', { name: 'Search models' });
    fireEvent.change(input, { target: { value: 'lun' } });
    await slot.findByRole('button', { name: 'Luna' });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(slot.inspection.composer.selection?.model).toBe('luna'));
    await slot.findByRole('button', { name: 'Luna' });
    fireEvent.keyDown(dialog(slot), { key: '/' });
    fireEvent.keyDown(await slot.findByRole('combobox', { name: 'Search models' }), { key: 'Escape' });
    await slot.findByRole('button', { name: 'All models' });
  } finally { slot.lifecycle.unmount(); }
});

test('using a favourite refreshes the catalogue once', async () => {
  const slot = render({ favourites: [sol, opus, { ...opus, id: 'h', slot: 3, model: 'haiku' }] });
  try {
    await slot.findByRole('button', { name: '2. Opus' });
    await waitFor(() => expect(dialog(slot).getAttribute('aria-busy')).toBe('false'));
    for (const [key, model] of [['ArrowDown', 'haiku'], ['ArrowDown', 'sol'], ['2', 'opus']] as const) {
      const before = calls(slot, 'favourites.list').length;
      fireEvent.keyDown(dialog(slot), { key });
      await waitFor(() => expect(slot.inspection.composer.selection?.model).toBe(model));
      await waitFor(() => expect(dialog(slot).getAttribute('aria-busy')).toBe('false'));
      expect(calls(slot, 'favourites.list')).toHaveLength(before + 1);
    }
  } finally { slot.lifecycle.unmount(); }
});

test('a model change made elsewhere refreshes the open switcher', async () => {
  const slot = render();
  try {
    await slot.findByRole('button', { name: '2. Opus' });
    await waitFor(() => expect(dialog(slot).getAttribute('aria-busy')).toBe('false'));
    await act(async () => { await current?.setSelection({ providerId: 'claude-code', model: 'haiku' }); });
    await slot.findByRole('button', { name: 'Keep Haiku as a favourite' });
    await waitFor(() => expect(calls(slot, 'favourites.list')).toHaveLength(2));
  } finally { slot.lifecycle.unmount(); }
});

test('Cmd+S in search stars the highlighted model', async () => {
  const slot = render();
  try {
    await slot.findByRole('button', { name: '2. Opus' });
    fireEvent.keyDown(dialog(slot), { key: '/' });
    const input = await slot.findByRole('combobox', { name: 'Search models' });
    fireEvent.change(input, { target: { value: 'haiku' } });
    await slot.findByRole('button', { name: 'Haiku' });
    fireEvent.keyDown(input, { key: 's', ctrlKey: true });
    await waitFor(() => expect(calls(slot, 'favourites.add')).toEqual([{ name: '', providerId: 'claude-code', model: 'haiku' }]));
  } finally { slot.lifecycle.unmount(); }
});

test('Fast shows only for a model with a fast tier and is remembered by its favourite', async () => {
  const slot = render({ selection: { providerId: 'codex', model: 'sol', reasoningLevel: 'high' } });
  try {
    const fast = await slot.findByRole('button', { name: 'Fast' });
    fireEvent.click(fast);
    await waitFor(() => expect(slot.inspection.composer.selection?.serviceTier).toBe('fast'));
    await waitFor(() => expect(calls(slot, 'favourites.remember')).toEqual([{ id: 'a', serviceTier: 'fast' }]));
  } finally { slot.lifecycle.unmount(); }
  const claude = render();
  try {
    await claude.findByRole('button', { name: '2. Opus' });
    expect(claude.queryByRole('button', { name: 'Fast' })).toBeNull();
  } finally { claude.lifecycle.unmount(); }
});

test('a model with multiple speed tiers can select Ultrafast, Fast and Default', async () => {
  const slot = render({ selection: { providerId: 'codex', model: 'sol', reasoningLevel: 'high' }, ultrafast: true });
  try {
    const defaultTier = await slot.findByRole('button', { name: 'Default', pressed: true });
    const fast = slot.getByRole('button', { name: 'Fast', pressed: false });
    const ultrafast = slot.getByRole('button', { name: 'Ultrafast', pressed: false });
    for (const [button, tier, saved] of [[ultrafast, 'ultrafast', 'ultrafast'], [fast, 'fast', 'fast'], [defaultTier, 'default', null]] as const) {
      fireEvent.click(button);
      await waitFor(() => expect(calls(slot, 'favourites.remember').at(-1)).toEqual({ id: 'a', serviceTier: saved }));
      await waitFor(() => expect(dialog(slot).getAttribute('aria-busy')).toBe('false'));
      expect(slot.inspection.composer.selection?.serviceTier).toBe(tier);
      expect(button.getAttribute('aria-pressed')).toBe('true');
    }
    expect(slot.inspection.composer.selection?.reasoningLevel).toBe('high');
  } finally { slot.lifecycle.unmount(); }
});

test('Escape and Enter close the switcher', async () => {
  const slot = render();
  try {
    await slot.findByRole('button', { name: '2. Opus' });
    const before = closed;
    fireEvent.keyDown(dialog(slot), { key: 'Escape' });
    fireEvent.keyDown(dialog(slot), { key: 'Enter' });
    expect(closed - before).toBe(2);
  } finally { slot.lifecycle.unmount(); }
});

test('Escape and a backdrop click still close the switcher while an account switch hangs', async () => {
  // One change runs per composer across switchers, so the hung change ends before the next test.
  let release = () => {};
  const slot = render({ chooseResult: new Promise<never>((_resolve, reject) => { release = () => reject(new Error('Released')); }) });
  const shown = vi.spyOn(toast, 'error').mockImplementation(() => '');
  try {
    fireEvent.click(await slot.findByRole('button', { name: 'Trove' }));
    await waitFor(() => expect(calls(slot, 'choose')).toHaveLength(1));
    const before = closed;
    fireEvent.keyDown(dialog(slot), { key: 'Escape' });
    fireEvent.click(dialog(slot), { clientX: -1, clientY: -1 });
    expect(closed - before).toBe(2);
  } finally {
    slot.lifecycle.unmount(); release();
    await waitFor(() => expect(shown).toHaveBeenCalledWith('Released'));
    shown.mockRestore();
  }
});

test('Enter on a focused button presses it instead of closing the switcher', async () => {
  const slot = render();
  try {
    const trove = await slot.findByRole('button', { name: 'Trove' });
    const before = closed;
    expect(fireEvent.keyDown(trove, { key: 'Enter' })).toBe(true);
    fireEvent.keyDown(dialog(slot), { key: '/' });
    const input = await slot.findByRole('combobox', { name: 'Search models' });
    fireEvent.change(input, { target: { value: 'haiku' } });
    const star = await slot.findByRole('button', { name: 'Favourite Haiku' });
    expect(fireEvent.keyDown(star, { key: 'Enter' })).toBe(true);
    expect(closed - before).toBe(0);
    expect(slot.inspection.composer.selection?.model).toBe('opus');
    expect(input.getAttribute('aria-activedescendant')).toBe(slot.getByRole('button', { name: 'Haiku' }).id);
  } finally { slot.lifecycle.unmount(); }
});

test('a conflicting copy on the target account is shown before anything is replaced', async () => {
  const conflict: HistoryConflict = { profileId: 'trove', label: 'Trove',
    source: { prompts: 42, modifiedAt: '2026-11-13T11:44:00.000Z', lastPrompt: 'Ship the config' },
    target: { prompts: 1, modifiedAt: '2026-10-15T09:55:00.000Z', lastPrompt: 'Reply with only: OK' } };
  const slot = render({ conflict });
  try {
    fireEvent.click(await slot.findByRole('button', { name: 'Trove' }));
    const notice = await slot.findByRole('alertdialog', { name: 'Trove has a different copy of this conversation' });
    expect(notice.textContent).toContain('This thread: 42 prompts');
    expect(notice.textContent).toContain('Trove: 1 prompt,');
    expect(notice.textContent).toContain('Reply with only: OK');
    expect(calls(slot, 'choose')).toEqual([{ threadId: 'thread-test', profileId: 'trove', replace: false }]);
    fireEvent.click(slot.getByRole('button', { name: 'Cancel' }));
    expect(slot.queryByRole('alertdialog')).toBeNull();
    fireEvent.click(slot.getByRole('button', { name: 'Trove' }));
    fireEvent.click(await slot.findByRole('button', { name: 'Replace Trove copy' }));
    await waitFor(() => expect(calls(slot, 'choose').at(-1)).toEqual({ threadId: 'thread-test', profileId: 'trove', replace: true }));
    await waitFor(() => expect(slot.getByRole('button', { name: 'Trove' }).getAttribute('aria-pressed')).toBe('true'));
    expect(slot.queryByRole('alertdialog')).toBeNull();
  } finally { slot.lifecycle.unmount(); }
});

test('an account switch that fails after the switcher closed shows the failure as a toast', async () => {
  let fail = (_cause: Error) => {};
  const slot = render({ chooseResult: new Promise<never>((_resolve, reject) => { fail = reject; }) });
  const shown = vi.spyOn(toast, 'error').mockImplementation(() => '');
  try {
    fireEvent.click(await slot.findByRole('button', { name: 'Trove' }));
    await waitFor(() => expect(calls(slot, 'choose')).toHaveLength(1));
    slot.lifecycle.unmount();
    fail(new Error('Trove is signed out'));
    await waitFor(() => expect(shown).toHaveBeenCalledWith('Trove is signed out'));
  } finally { shown.mockRestore(); }
});

test('a dimmed favourite says why when pressed', async () => {
  const unknown: Favourite = { id: 'c', slot: 3, name: '', providerId: 'pi', model: 'pi-model' };
  const slot = render({ favourites: [sol, opus, unknown] });
  try {
    fireEvent.click(await slot.findByRole('button', { name: '3. pi-model' }));
    expect((await slot.findByRole('alert')).textContent).toBe('Provider unavailable on this machine');
    fireEvent.keyDown(dialog(slot), { key: '3' });
    expect(slot.getByRole('alert').textContent).toBe('Provider unavailable on this machine');
  } finally { slot.lifecycle.unmount(); }
});

test('a Claude thread without a machine says when accounts become available', async () => {
  const slot = render({ unsupported: true });
  try {
    await slot.findByText(/Account choice opens after the first message/);
    expect(calls(slot, 'choose')).toEqual([]);
  } finally { slot.lifecycle.unmount(); }
});

test('a Daybreak choice is its own favourite beside the standard model', async () => {
  const slot = render({ selection: { providerId: 'codex', model: 'sol', reasoningLevel: 'high' }, daybreak: true });
  try {
    await slot.findByRole('button', { name: 'Keep Sol · Daybreak as a favourite' });
    expect(slot.getByRole('button', { name: 'Sol · Daybreak' })).toBeTruthy();
    fireEvent.keyDown(dialog(slot), { key: 's', metaKey: true });
    await waitFor(() => expect(calls(slot, 'favourites.add')).toEqual([{ name: '', providerId: 'codex', model: 'sol', daybreak: true, reasoningLevel: 'high' }]));
    await slot.findByRole('button', { name: '3. Sol · Daybreak' });
    expect(slot.getByRole('button', { name: '1. Sol' })).toBeTruthy();
    fireEvent.keyDown(dialog(slot), { key: '1' });
    await waitFor(() => expect(slot.getByRole('button', { name: '1. Sol' }).getAttribute('aria-current')).toBe('true'));
    fireEvent.keyDown(dialog(slot), { key: '3' });
    await waitFor(() => expect(slot.getByRole('button', { name: '3. Sol · Daybreak' }).getAttribute('aria-current')).toBe('true'));
  } finally { slot.lifecycle.unmount(); }
});

test('search lists Daybreak variants that can be starred directly', async () => {
  const slot = render({ selection: { providerId: 'codex', model: 'sol', reasoningLevel: 'high' } });
  try {
    await slot.findByRole('button', { name: '1. Sol' });
    fireEvent.keyDown(dialog(slot), { key: '/' });
    const input = await slot.findByRole('combobox', { name: 'Search models' });
    fireEvent.change(input, { target: { value: 'luna daybreak' } });
    fireEvent.change(input, { target: { value: 'daybreak' } });
    fireEvent.click(await slot.findByRole('button', { name: 'Favourite Luna · Daybreak' }));
    await waitFor(() => expect(calls(slot, 'favourites.add')).toEqual([{ name: '', providerId: 'codex', model: 'luna', daybreak: true }]));
  } finally { slot.lifecycle.unmount(); }
});

test('a press on an effort segment sets that effort and auto resets the favourite to default', async () => {
  const slot = render();
  try {
    const effort = await slot.findByRole('group', { name: 'Effort' });
    expect(Array.from(effort.querySelectorAll('button'), button => button).map(button => [button.textContent, button.getAttribute('aria-pressed')]))
      .toEqual([['auto', 'false'], ['low', 'true'], ['medium', 'false'], ['high', 'false']]);
    fireEvent.click(slot.getByRole('button', { name: 'high' }));
    await waitFor(() => expect(slot.inspection.composer.selection?.reasoningLevel).toBe('high'));
    await waitFor(() => expect(calls(slot, 'favourites.remember')).toEqual([{ id: 'b', reasoningLevel: 'high' }]));
    fireEvent.click(slot.getByRole('button', { name: 'auto' }));
    await waitFor(() => expect(slot.inspection.composer.selection?.reasoningLevel).toBe('medium'));
    await waitFor(() => expect(calls(slot, 'favourites.remember')).toEqual([
      { id: 'b', reasoningLevel: 'high' },
      { id: 'b', reasoningLevel: null },
    ]));
    await waitFor(() => expect(slot.getByRole('button', { name: 'auto' }).getAttribute('aria-pressed')).toBe('true'));
  } finally { slot.lifecycle.unmount(); }
});

test('Alt+Up and Alt+Down reorder the current favourite', async () => {
  const slot = render();
  try {
    await slot.findByRole('button', { name: '2. Opus' });
    fireEvent.keyDown(dialog(slot), { key: 'ArrowUp', altKey: true });
    await waitFor(() => expect(calls(slot, 'favourites.move')).toEqual([{ id: 'b', direction: 'up' }]));
    await slot.findByRole('button', { name: '1. Opus' });
    fireEvent.keyDown(dialog(slot), { key: 'ArrowDown', altKey: true });
    await waitFor(() => expect(calls(slot, 'favourites.move')).toEqual([
      { id: 'b', direction: 'up' },
      { id: 'b', direction: 'down' },
    ]));
    await slot.findByRole('button', { name: '2. Opus' });
  } finally { slot.lifecycle.unmount(); }
});

test('pressing the current row closes the switcher without re-applying its favourite', async () => {
  const slot = render({ selection: { reasoningLevel: 'high' } });
  try {
    const before = closed;
    fireEvent.click(await slot.findByRole('button', { name: '2. Opus' }));
    expect(closed - before).toBe(1);
    expect(slot.inspection.composer.selection?.reasoningLevel).toBe('high');
    expect(calls(slot, 'favourites.list')).toHaveLength(1);
  } finally { slot.lifecycle.unmount(); }
});

test('Keep adds the current model as a favourite and its star removes it again', async () => {
  const slot = render({ selection: { providerId: 'claude-code', model: 'haiku', reasoningLevel: 'high' } });
  try {
    fireEvent.click(await slot.findByRole('button', { name: 'Keep Haiku as a favourite' }));
    await waitFor(() => expect(calls(slot, 'favourites.add')).toEqual([{ name: '', providerId: 'claude-code', model: 'haiku', reasoningLevel: 'high' }]));
    fireEvent.click(await slot.findByRole('button', { name: 'Unfavourite Haiku' }));
    await waitFor(() => expect(calls(slot, 'favourites.remove')).toEqual([{ id: 'new' }]));
    await slot.findByRole('button', { name: 'Keep Haiku as a favourite' });
    fireEvent.click(slot.getByRole('button', { name: 'Unfavourite Sol' }));
    await waitFor(() => expect(slot.queryByRole('button', { name: '1. Sol' })).toBeNull());
  } finally { slot.lifecycle.unmount(); }
});

test('Add model opens search only while there are no favourites, and Back returns', async () => {
  const slot = render({ favourites: [] });
  try {
    fireEvent.click(await slot.findByRole('button', { name: 'Add model…' }));
    await slot.findByRole('combobox', { name: 'Search models' });
    fireEvent.click(slot.getByRole('button', { name: 'Back to favourites' }));
    await slot.findByRole('button', { name: 'Add model…' });
    expect(slot.queryByRole('combobox', { name: 'Search models' })).toBeNull();
  } finally { slot.lifecycle.unmount(); }
  const saved = render();
  try {
    await saved.findByRole('button', { name: '2. Opus' });
    expect(saved.queryByRole('button', { name: 'Add model…' })).toBeNull();
    expect(saved.getByRole('button', { name: 'All models' })).toBeTruthy();
  } finally { saved.lifecycle.unmount(); }
});

test('the selected row leaves its effort to the strip above and still describes it', async () => {
  const slot = render();
  try {
    const selected = await slot.findByRole('button', { name: '2. Opus' });
    expect(selected.closest('li')?.querySelector('.sw-dots')).toBeNull();
    expect(selected.closest('li')?.textContent).not.toContain('✓');
    expect(document.getElementById(selected.getAttribute('aria-describedby') ?? '')?.textContent).toBe('Effort low');
    expect(slot.getByRole('button', { name: '1. Sol' }).closest('li')?.querySelector('.sw-dots')).not.toBeNull();
  } finally { slot.lifecycle.unmount(); }
});

test('a favourite names the saved speed that picking it would apply', async () => {
  const slot = render({ favourites: [{ ...sol, serviceTier: 'fast' }, opus, { ...sol, id: 'l', slot: 3, model: 'luna', serviceTier: 'retired' }] });
  try {
    const row = await slot.findByRole('button', { name: '1. Sol' });
    const label = row.closest('li')?.querySelector('.sw-tier');
    expect(label?.textContent).toBe('Fast');
    expect(row.getAttribute('aria-describedby')?.split(' ')).toContain(label?.id);
    expect(slot.getByRole('button', { name: '3. Luna' }).closest('li')?.querySelector('.sw-tier')).toBeNull();
  } finally { slot.lifecycle.unmount(); }
});

test('each account prints its tightest window under its name', async () => {
  const slot = render();
  try {
    const trove = await slot.findByRole('button', { name: 'Trove' });
    await waitFor(() => expect(trove.querySelector('.sw-account-quota')?.textContent).toBe('5h 92%'));
    expect(slot.getByRole('button', { name: 'Summit' }).querySelector('.sw-account-quota')?.textContent).toBe('5h 30%');
  } finally { slot.lifecycle.unmount(); }
});

test('the Daybreak toggle keeps the chosen effort', async () => {
  const slot = render({ selection: { providerId: 'codex', model: 'sol', reasoningLevel: 'low' } });
  try {
    fireEvent.click(await slot.findByRole('button', { name: 'Daybreak' }));
    await waitFor(() => expect(slot.getByRole('button', { name: 'Daybreak' }).getAttribute('aria-pressed')).toBe('true'));
    expect(slot.inspection.composer.selection?.reasoningLevel).toBe('low');
  } finally { slot.lifecycle.unmount(); }
});


test('Antigravity account selection changes the provider and preserves the draft without sending', async () => {
  const slot = render({ selection: { providerId: 'acp-antigravity', model: 'argon' } });
  try {
    fireEvent.click(await slot.findByRole('button', { name: 'Secondary' }));
    await waitFor(() => expect(slot.inspection.composer.selection?.providerId).toBe('acp-antigravity-profile-secondary'));
    expect(slot.inspection.composer.selection?.model).toBe('argon');
    expect(slot.inspection.composer.submits).toEqual([]);
    expect(slot.inspection.composer.text).toBe('Keep this draft');
    expect(calls(slot, 'choose')).toEqual([]);
  } finally { slot.lifecycle.unmount(); }
});

test('Antigravity refuses to change accounts during a running turn', async () => {
  const slot = render({ selection: { providerId: 'acp-antigravity', model: 'argon' }, running: true });
  try {
    fireEvent.click(await slot.findByRole('button', { name: 'Secondary' }));
    await slot.findByText('Finish or stop the turn before changing Antigravity accounts.');
    expect(slot.inspection.composer.selection?.providerId).toBe('acp-antigravity');
    expect(slot.inspection.composer.submits).toEqual([]);
  } finally { slot.lifecycle.unmount(); }
});

test('a thread bound to a removed Claude account shows a notice and keeps the remaining account chip selectable', async () => {
  const slot = render({ single: true, currentId: 'retired' });
  try {
    await slot.findByText(/Account “retired” was removed on this machine/);
    fireEvent.click(await slot.findByRole('button', { name: 'Summit' }));
    await waitFor(() => expect(calls(slot, 'choose')).toEqual([{ threadId: 'thread-test', profileId: 'summit', replace: false }]));
  } finally { slot.lifecycle.unmount(); }
});

const agy: Favourite = { id: 'g', slot: 3, name: '', providerId: 'acp-antigravity', model: 'argon' };
function deferred() {
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  return { gate, release };
}

test('favourites show while a slow current provider is still loading its models', async () => {
  const { gate, release } = deferred();
  const slot = render({ favourites: [sol, opus, agy], selection: { providerId: 'acp-antigravity', model: 'argon' }, slow: ['acp-antigravity'], gate });
  try {
    await slot.findByRole('button', { name: '1. Sol' });
    const row = slot.getByRole('button', { name: '3. argon' }).closest('li');
    expect(row?.getAttribute('aria-busy')).toBe('true');
    expect(row?.hasAttribute('data-unavailable')).toBe(false);
    release();
    await slot.findByRole('button', { name: '3. Argon' });
  } finally { release(); slot.lifecycle.unmount(); }
});

test('search says models are loading instead of reporting no match', async () => {
  const { gate, release } = deferred();
  const slot = render({ slow: ['acp-antigravity', 'acp-antigravity-profile-secondary'], gate });
  try {
    await slot.findByRole('button', { name: '2. Opus' });
    fireEvent.keyDown(dialog(slot), { key: '/' });
    const input = await slot.findByRole('combobox', { name: 'Search models' });
    fireEvent.change(input, { target: { value: 'argon' } });
    await slot.findByText('Loading models…');
    expect(slot.queryByText(/No models match/)).toBeNull();
    release();
    expect(await slot.findAllByRole('button', { name: 'Argon' })).toHaveLength(2);
    fireEvent.change(input, { target: { value: 'zzz' } });
    await slot.findByText('No models match “zzz”.');
  } finally { release(); slot.lifecycle.unmount(); }
});

test('the search highlight stays on its model when a slower provider lists models above it', async () => {
  const { gate, release } = deferred();
  const slot = render({ slow: ['codex'], gate });
  try {
    await slot.findByRole('button', { name: '2. Opus' });
    fireEvent.keyDown(dialog(slot), { key: '/' });
    const input = await slot.findByRole('combobox', { name: 'Search models' });
    await slot.findByRole('button', { name: 'Haiku' });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    release();
    await slot.findByRole('button', { name: 'Luna' });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(slot.inspection.composer.selection?.model).toBe('haiku'));
  } finally { release(); slot.lifecycle.unmount(); }
});

test('an Antigravity sign-in failure says so and offers Sign in and Retry', async () => {
  const failures: Record<string, string> = { 'acp-antigravity': 'auth_required' };
  const slot = render({ favourites: [sol, opus, agy], failures });
  try {
    await slot.findByText('Antigravity says it’s signed out. Sign in, or retry if your connection dropped.');
    expect(slot.getByRole('button', { name: '3. argon' }).closest('li')?.hasAttribute('data-unavailable')).toBe(true);
    const before = closed;
    fireEvent.click(slot.getByRole('button', { name: 'Sign in to Antigravity' }));
    expect(openUsage).toHaveBeenCalled();
    expect(closed).toBe(before + 1);
    delete failures['acp-antigravity'];
    fireEvent.click(slot.getByRole('button', { name: 'Retry Antigravity' }));
    await slot.findByRole('button', { name: '3. Argon' });
    expect(slot.queryByText(/signed out/)).toBeNull();
  } finally { slot.lifecycle.unmount(); }
});

test('a provider that stops answering keeps the models it listed earlier and says so', async () => {
  const first = render({ favourites: [sol, opus, agy], environmentId: 'env-stale' });
  try { await first.findByRole('button', { name: '3. Argon' }); } finally { first.lifecycle.unmount(); }
  const slot = render({ favourites: [sol, opus, agy], environmentId: 'env-stale', failures: { 'acp-antigravity': 'timeout' } });
  try {
    await slot.findByText('Antigravity didn’t respond in time. Showing the models it listed earlier.');
    expect(slot.getByRole('button', { name: '3. Argon' }).closest('li')?.hasAttribute('data-unavailable')).toBe(false);
  } finally { slot.lifecycle.unmount(); }
});

test('reopening the switcher shows remembered models at once while they refresh', async () => {
  const first = render({ favourites: [sol, opus, agy], environmentId: 'env-remembered' });
  try { await first.findByRole('button', { name: '3. Argon' }); } finally { first.lifecycle.unmount(); }
  const { gate, release } = deferred();
  const slot = render({ favourites: [sol, opus, agy], environmentId: 'env-remembered', slow: ['acp-antigravity'], gate });
  try {
    const row = (await slot.findByRole('button', { name: '3. Argon' })).closest('li');
    expect(row?.hasAttribute('aria-busy')).toBe(false);
  } finally { release(); slot.lifecycle.unmount(); }
});
