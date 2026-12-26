// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, it } from 'vitest';
import { loadPluginApp, renderSlot } from '@get-bb/plugin-sdk/testing/app';
import type { PluginCommandRegistration } from '@get-bb/plugin-sdk/app';
import type { ThreadHeaderChip } from '@bb-plugins/chip/header';
import { CHANGED, type ChoiceOutcome, type StateView, type ThreadView } from './contracts.ts';
import { splitMiddle } from './middle-ellipsis.tsx';
import { formatRemaining, resetStore } from './store.ts';

const app = await loadPluginApp(() => import('./app.tsx'));
// SAFETY: the collector includes commands and threadHeaderActions at runtime.
const commands = (app as unknown as { commandPaletteActions: PluginCommandRegistration[] }).commandPaletteActions;
const command = commands.find(row => row.id === 'choose')!;
const signInCommand = commands.find(row => row.id === 'sign-in')!;
const headerChip = (app as unknown as { threadHeaderActions: ThreadHeaderChip[] }).threadHeaderActions
  .find(row => row.id === 'chip')!;

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
});
// Module store outlives a render, so reset it after every test.
afterEach(() => {
  act(() => { resetStore(); });
  cleanup();
});

const state: StateView = {
  profiles: [
    { name: 'acme-dev', region: 'eu-west-1', status: 'ok' },
    { name: 'acme-prod/ReadOnly', region: null, status: 'sign-in' },
  ],
  error: null,
};

function handlers(initialState: StateView = state) {
  let currentState: StateView = structuredClone(initialState);
  let thread: ThreadView = { choice: { profile: null, region: null }, region: null, lastFetch: null };
  return {
    rpc: {
      state: () => currentState,
      thread: () => thread,
      setChoice: (input: unknown): ChoiceOutcome => {
        const { choice } = input as { choice: ThreadView['choice'] };
        const profile = currentState.profiles.find(p => p.name === choice.profile);
        thread = { ...thread, choice, region: choice.region ?? profile?.region ?? null };
        if (!profile) return { status: 'ok' };
        if (profile.status === 'sign-in') return { status: 'sign-in', message: 'Sign in needed.' };
        if (profile.status === 'signing-in') return { status: 'signing-in' };
        return { status: 'ok' };
      },
      signIn: () => ({ ok: true as const }),
    },
    current: () => thread.choice,
    setState: (next: StateView) => { currentState = next; },
  };
}

it('registers Alt+W in the palette', () => {
  expect(command.defaultShortcut).toMatchObject({ key: 'w', alt: true });
});

it('filters, then picks a profile with Enter', async () => {
  const h = handlers();
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: h.rpc });
  act(() => { void command.run({ threadId: 't1' } as never); });
  const dialog = await overlay.findByRole('dialog', { name: 'AWS profile' });
  await overlay.findByRole('option', { name: /acme-dev/ });
  fireEvent.change(overlay.getByLabelText('Filter profiles'), { target: { value: 'dev' } });
  expect(overlay.queryByRole('option', { name: /Off/ })).toBeNull();
  fireEvent.keyDown(overlay.getByLabelText('Filter profiles'), { key: 'Enter' });
  await waitFor(() => expect(h.current()).toEqual({ profile: 'acme-dev', region: null }));
  await waitFor(() => expect(dialog.isConnected).toBe(false));
});

it('sends a region override and offers sign-in for an expired profile', async () => {
  const h = handlers();
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: h.rpc });
  act(() => { void command.run({ threadId: 't2' } as never); });
  await overlay.findByRole('option', { name: /acme-prod/ });
  fireEvent.change(overlay.getByLabelText('Region override'), { target: { value: 'us-east-1' } });
  fireEvent.click(overlay.getByRole('option', { name: /acme-prod/ }));
  await waitFor(() => expect(h.current()).toEqual({ profile: 'acme-prod/ReadOnly', region: 'us-east-1' }));
  fireEvent.click(await overlay.findByRole('button', { name: 'Sign in with Granted' }));
  await waitFor(() => expect(overlay.rpcCalls.find(c => c.method === 'signIn')?.input).toEqual({ profile: 'acme-prod/ReadOnly' }));
  act(() => { void command.run({ threadId: 't2' } as never); });
});

it('rejects a malformed region before calling the server', async () => {
  const h = handlers();
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: h.rpc });
  act(() => { void command.run({ threadId: 't3' } as never); });
  await overlay.findByRole('option', { name: /acme-dev/ });
  fireEvent.change(overlay.getByLabelText('Region override'), { target: { value: 'ireland' } });
  fireEvent.click(overlay.getByRole('option', { name: /acme-dev/ }));
  expect(await overlay.findByRole('alert')).toHaveProperty('textContent', 'ireland is not an AWS region name.');
  expect(overlay.rpcCalls.some(c => c.method === 'setChoice')).toBe(false);
  act(() => { void command.run({ threadId: 't3' } as never); });
});

it('shows a failed load with a retry instead of loading forever', async () => {
  const h = handlers();
  let fail = true;
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: { ...h.rpc, state: () => { if (fail) throw new Error('offline'); return state; } } });
  act(() => { void command.run({ threadId: 't4' } as never); });
  expect((await overlay.findByRole('alert')).textContent).toContain('Could not load AWS profiles: offline');
  fail = false;
  fireEvent.click(overlay.getByRole('button', { name: 'Retry' }));
  await overlay.findByRole('option', { name: /acme-dev/ });
  expect(overlay.queryByRole('alert')).toBeNull();
  act(() => { void command.run({ threadId: 't4' } as never); });
});

it('shows a failed sign-in request as an alert', async () => {
  const h = handlers();
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: { ...h.rpc, signIn: () => { throw new Error('host unreachable'); } } });
  act(() => { void command.run({ threadId: 't5' } as never); });
  fireEvent.click(await overlay.findByRole('option', { name: /acme-prod/ }));
  fireEvent.click(await overlay.findByRole('button', { name: 'Sign in with Granted' }));
  expect((await overlay.findByRole('alert')).textContent).toBe('Could not start the sign-in: host unreachable');
  act(() => { void command.run({ threadId: 't5' } as never); });
});

it('saves one profile choice at a time while keeping Off usable to cancel a mis-pick', async () => {
  const h = handlers();
  let finishDev = () => {};
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      ...h.rpc,
      setChoice: (input: unknown) => {
        const { choice } = input as { choice: ThreadView['choice'] };
        if (choice.profile === null) return h.rpc.setChoice(input);
        return new Promise(resolve => { finishDev = () => resolve(h.rpc.setChoice(input)); });
      },
    },
  });
  act(() => { void command.run({ threadId: 't6' } as never); });
  fireEvent.click(await overlay.findByRole('option', { name: /acme-dev/ }));
  await waitFor(() => expect(overlay.getByRole('option', { name: /acme-prod/ })).toHaveProperty('disabled', true));
  expect(overlay.getByRole('option', { name: /Off/ })).toHaveProperty('disabled', false);
  fireEvent.click(overlay.getByRole('option', { name: /acme-prod/ }));
  fireEvent.keyDown(overlay.getByLabelText('Filter profiles'), { key: 'Enter' });
  expect(overlay.rpcCalls.filter(c => c.method === 'setChoice')).toHaveLength(1);
  // Clicking Off while acme-dev is checking succeeds immediately and drops the late acme-dev completion.
  fireEvent.click(overlay.getByRole('option', { name: /Off/ }));
  await waitFor(() => expect(h.current()).toEqual({ profile: null, region: null }));
  await waitFor(() => expect(overlay.queryByRole('dialog')).toBeNull());
  await act(async () => finishDev());
  expect(overlay.rpcCalls.filter(c => c.method === 'setChoice')).toHaveLength(2);
});

it('opens on the current choice, so Enter keeps it', async () => {
  const h = handlers();
  h.rpc.setChoice({ choice: { profile: 'acme-dev', region: null } });
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: h.rpc });
  act(() => { void command.run({ threadId: 't7' } as never); });
  await overlay.findByRole('option', { name: /acme-dev/ });
  fireEvent.keyDown(overlay.getByLabelText('Filter profiles'), { key: 'Enter' });
  await waitFor(() => expect(overlay.rpcCalls.find(c => c.method === 'setChoice')?.input)
    .toEqual({ threadId: 't7', choice: { profile: 'acme-dev', region: null } }));
});

it('picks the highlighted row with Enter after a mouse pick, as focus stays in the filter', async () => {
  const h = handlers();
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: h.rpc });
  act(() => { void command.run({ threadId: 't8' } as never); });
  const filter = overlay.getByLabelText('Filter profiles');
  const prod = await overlay.findByRole('option', { name: /acme-prod/ });
  // A tap or a quick click reaches the row in one pointer event.
  fireEvent.mouseMove(prod, { clientX: 10, clientY: 10 });
  expect(fireEvent.mouseDown(prod)).toBe(false);
  fireEvent.click(prod);
  await overlay.findByRole('button', { name: 'Sign in with Granted' });
  fireEvent.keyDown(filter, { key: 'ArrowUp' });
  const active = overlay.getByRole('option', { selected: true });
  expect(filter.getAttribute('aria-activedescendant')).toBe(active.id);
  expect(active.textContent).toContain('acme-dev');
  fireEvent.keyDown(filter, { key: 'Enter' });
  await waitFor(() => expect(h.current()).toEqual({ profile: 'acme-dev', region: null }));
});

it('does not close a reopened picker when an earlier save ends', async () => {
  const h = handlers();
  let finish = () => {};
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: { ...h.rpc, setChoice: (input: unknown) => new Promise(resolve => { finish = () => resolve(h.rpc.setChoice(input)); }) },
  });
  act(() => { void command.run({ threadId: 't9' } as never); });
  fireEvent.click(await overlay.findByRole('option', { name: /acme-dev/ }));
  act(() => { void command.run({ threadId: 't9' } as never); });
  expect(overlay.queryByRole('dialog')).toBeNull();
  act(() => { void command.run({ threadId: 't9' } as never); });
  const reopened = await overlay.findByRole('dialog', { name: 'AWS profile' });
  await act(async () => finish());
  await waitFor(() => expect(h.current()).toEqual({ profile: 'acme-dev', region: null }));
  expect(reopened.isConnected).toBe(true);
  act(() => { void command.run({ threadId: 't9' } as never); });
});

it('chooses Off despite a malformed region, and clears the region error on edit', async () => {
  const h = handlers();
  h.rpc.setChoice({ choice: { profile: 'acme-dev', region: null } });
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: h.rpc });
  act(() => { void command.run({ threadId: 't10' } as never); });
  const dev = await overlay.findByRole('option', { name: /acme-dev/ });
  const region = overlay.getByLabelText('Region override');
  fireEvent.change(region, { target: { value: 'ireland' } });
  fireEvent.click(dev);
  expect((await overlay.findByRole('alert')).textContent).toBe('ireland is not an AWS region name.');
  expect(region.getAttribute('aria-invalid')).toBe('true');
  fireEvent.change(region, { target: { value: 'irelan' } });
  expect(overlay.queryByRole('alert')).toBeNull();
  fireEvent.click(overlay.getByRole('option', { name: /Off/ }));
  await waitFor(() => expect(h.current()).toEqual({ profile: null, region: null }));
});

it('keeps Off and a retry when the AWS config cannot be read', async () => {
  const h = handlers();
  let error: string | null = 'Could not read ~/.aws/config: EACCES';
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: { ...h.rpc, state: () => error ? { profiles: [], error } : state },
  });
  act(() => { void command.run({ threadId: 't11' } as never); });
  expect((await overlay.findByRole('alert')).textContent).toContain('EACCES');
  expect(overlay.getByRole('option', { name: /Off/ })).toBeTruthy();
  error = null;
  fireEvent.click(overlay.getByRole('button', { name: 'Retry' }));
  await overlay.findByRole('option', { name: /acme-dev/ });
  expect(overlay.queryByRole('alert')).toBeNull();
  act(() => { void command.run({ threadId: 't11' } as never); });
});

it('says so when a retry fails again', async () => {
  const h = handlers();
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: { ...h.rpc, state: () => { throw new Error('offline'); } } });
  act(() => { void command.run({ threadId: 't12' } as never); });
  expect((await overlay.findByRole('alert')).textContent).toBe('Could not load AWS profiles: offline');
  fireEvent.click(overlay.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(overlay.getByRole('alert').textContent).toBe('Still could not load AWS profiles: offline'));
  act(() => { void command.run({ threadId: 't12' } as never); });
});

it('returns the highlight to the current choice when the filter is cleared', async () => {
  const h = handlers();
  h.rpc.setChoice({ choice: { profile: 'acme-prod/ReadOnly', region: null } });
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: h.rpc });
  act(() => { void command.run({ threadId: 't13' } as never); });
  await overlay.findByRole('option', { name: /acme-prod/ });
  const filter = overlay.getByLabelText('Filter profiles');
  fireEvent.change(filter, { target: { value: 'a' } });
  fireEvent.change(filter, { target: { value: '' } });
  expect(overlay.getByRole('option', { selected: true }).textContent).toContain('acme-prod/ReadOnly');
  act(() => { void command.run({ threadId: 't13' } as never); });
});

it('does not load for a closed picker when its sign-in ends, so another thread keeps its own choice', async () => {
  const threads: Record<string, ThreadView> = {
    t14: { choice: { profile: 'acme-prod/ReadOnly', region: null }, region: null, lastFetch: null },
    t15: { choice: { profile: 'acme-dev', region: null }, region: 'eu-west-1', lastFetch: null },
  };
  let finish = () => {};
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      ...handlers().rpc,
      thread: (input: unknown) => threads[(input as { threadId: string }).threadId]!,
      signIn: () => new Promise(resolve => { finish = () => resolve({ ok: true }); }),
    },
  });
  act(() => { void command.run({ threadId: 't14' } as never); });
  fireEvent.click(await overlay.findByRole('button', { name: 'Sign in with Granted' }));
  act(() => { void command.run({ threadId: 't14' } as never); });
  act(() => { void command.run({ threadId: 't15' } as never); });
  await overlay.findByRole('option', { selected: true, name: /acme-dev/ });
  await act(async () => finish());
  const threadCalls = () => overlay.rpcCalls.filter(c => c.method === 'thread').map(c => (c.input as { threadId: string }).threadId);
  expect(threadCalls()).toEqual(['t14', 't15']);
  fireEvent.keyDown(overlay.getByLabelText('Filter profiles'), { key: 'Enter' });
  await waitFor(() => expect(overlay.rpcCalls.find(c => c.method === 'setChoice')?.input)
    .toEqual({ threadId: 't15', choice: { profile: 'acme-dev', region: null } }));
});

it('drops a load still running at close, so Enter on reopen keeps the current choice', async () => {
  const h = handlers();
  h.rpc.setChoice({ choice: { profile: 'acme-dev', region: null } });
  let release = () => {};
  let first = true;
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      ...h.rpc,
      thread: () => {
        if (!first) return h.rpc.thread();
        first = false;
        return new Promise(resolve => { release = () => resolve(h.rpc.thread()); });
      },
    },
  });
  act(() => { void command.run({ threadId: 't16' } as never); });
  await overlay.findByRole('dialog', { name: 'AWS profile' });
  act(() => { void command.run({ threadId: 't16' } as never); });
  await act(async () => release());
  act(() => { void command.run({ threadId: 't16' } as never); });
  await overlay.findByRole('option', { selected: true, name: /acme-dev/ });
  fireEvent.keyDown(overlay.getByLabelText('Filter profiles'), { key: 'Enter' });
  await waitFor(() => expect(h.current()).toEqual({ profile: 'acme-dev', region: null }));
});

it('keeps focus in the filter after a click on Sign in, so Enter picks the highlighted row', async () => {
  const h = handlers();
  h.rpc.setChoice({ choice: { profile: 'acme-prod/ReadOnly', region: null } });
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: h.rpc });
  act(() => { void command.run({ threadId: 't17' } as never); });
  const signIn = await overlay.findByRole('button', { name: 'Sign in with Granted' });
  expect(fireEvent.mouseDown(signIn)).toBe(false);
  fireEvent.click(signIn);
  await waitFor(() => expect(overlay.rpcCalls.filter(c => c.method === 'signIn')).toHaveLength(1));
  const filter = overlay.getByLabelText('Filter profiles');
  fireEvent.keyDown(filter, { key: 'ArrowUp' });
  fireEvent.keyDown(filter, { key: 'Enter', isComposing: true });
  expect(overlay.rpcCalls.some(c => c.method === 'setChoice' && (c.input as { choice: { profile: string } }).choice.profile === 'acme-dev')).toBe(false);
  fireEvent.keyDown(filter, { key: 'Enter' });
  await waitFor(() => expect(h.current()).toEqual({ profile: 'acme-dev', region: null }));
  expect(overlay.rpcCalls.filter(c => c.method === 'signIn')).toHaveLength(1);
});

it('shows when credentials were last used only for the current profile', async () => {
  const h = handlers();
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      ...h.rpc,
      thread: () => ({ choice: { profile: 'acme-dev', region: null }, region: 'eu-west-1', lastFetch: { profile: 'acme-prod/ReadOnly', at: Date.now() - 5 * 60_000 } }),
    },
  });
  act(() => { void command.run({ threadId: 't18' } as never); });
  const dialog = await overlay.findByRole('dialog', { name: 'AWS profile' });
  await waitFor(() => expect(dialog.querySelector('[aria-current="true"]')?.textContent).toContain('acme-dev'));
  expect(dialog.querySelector('[aria-current="true"]')?.textContent).toContain('eu-west-1');
  expect(dialog.querySelector('[aria-current="true"]')?.textContent).not.toContain('used');
  act(() => { void command.run({ threadId: 't18' } as never); });
});

it('moves the highlight only when the pointer moves, not when the list moves under a still pointer', async () => {
  const h = handlers();
  h.rpc.setChoice({ choice: { profile: 'acme-dev', region: null } });
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: h.rpc });
  act(() => { void command.run({ threadId: 't19' } as never); });
  const prod = await overlay.findByRole('option', { name: /acme-prod/ });
  fireEvent.mouseEnter(prod);
  fireEvent.mouseMove(prod, { clientX: 40, clientY: 80 });
  fireEvent.mouseMove(prod, { clientX: 40, clientY: 80 });
  expect(overlay.getByRole('option', { selected: true }).textContent).toContain('acme-dev');
  fireEvent.mouseMove(prod, { clientX: 41, clientY: 80 });
  expect(overlay.getByRole('option', { selected: true }).textContent).toContain('acme-prod');
  act(() => { void command.run({ threadId: 't19' } as never); });
});

it('keeps a region typed while the profiles load', async () => {
  const h = handlers();
  h.rpc.setChoice({ choice: { profile: 'acme-dev', region: 'eu-central-1' } });
  let release = () => {};
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: { ...h.rpc, thread: () => new Promise(resolve => { release = () => resolve(h.rpc.thread()); }) },
  });
  act(() => { void command.run({ threadId: 't20' } as never); });
  await overlay.findByRole('dialog', { name: 'AWS profile' });
  const region = overlay.getByLabelText('Region override') as HTMLInputElement;
  fireEvent.change(region, { target: { value: 'us-west-2' } });
  await act(async () => release());
  await overlay.findByRole('option', { name: /acme-dev/ });
  expect(region.value).toBe('us-west-2');
  fireEvent.keyDown(overlay.getByLabelText('Filter profiles'), { key: 'Enter' });
  await waitFor(() => expect(h.current()).toEqual({ profile: 'acme-dev', region: 'us-west-2' }));
});

it('unlocks the rows after a failed save, so a second pick can succeed', async () => {
  const h = handlers();
  let fail = true;
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: { ...h.rpc, setChoice: (input: unknown) => { if (fail) throw new Error('offline'); return h.rpc.setChoice(input); } },
  });
  act(() => { void command.run({ threadId: 't21' } as never); });
  const dialog = await overlay.findByRole('dialog', { name: 'AWS profile' });
  fireEvent.click(await overlay.findByRole('option', { name: /acme-dev/ }));
  expect((await overlay.findByRole('alert')).textContent).toBe('Could not save the choice: offline');
  const dev = overlay.getByRole('option', { name: /acme-dev/ });
  expect(dev).toHaveProperty('disabled', false);
  expect(overlay.getByRole('listbox').getAttribute('aria-busy')).toBeNull();
  fail = false;
  fireEvent.click(dev);
  await waitFor(() => expect(h.current()).toEqual({ profile: 'acme-dev', region: null }));
  await waitFor(() => expect(dialog.isConnected).toBe(false));
});

it('sends one sign-in and one retry however often they are pressed', async () => {
  const h = handlers();
  h.rpc.setChoice({ choice: { profile: 'acme-prod/ReadOnly', region: null } });
  let finishSignIn = () => {};
  let failState = false;
  let releaseState = () => {};
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      ...h.rpc,
      state: () => failState ? new Promise((_, reject) => { releaseState = () => reject(new Error('offline')); }) : state,
      signIn: () => new Promise(resolve => { finishSignIn = () => resolve({ ok: true }); }),
    },
  });
  act(() => { void command.run({ threadId: 't22' } as never); });
  const signIn = await overlay.findByRole('button', { name: 'Sign in with Granted' });
  fireEvent.click(signIn);
  fireEvent.click(signIn);
  fireEvent.keyDown(signIn, { key: 'Enter' });
  fireEvent.click(signIn);
  expect(overlay.rpcCalls.filter(c => c.method === 'signIn')).toHaveLength(1);
  failState = true;
  await act(async () => finishSignIn());
  await act(async () => releaseState());
  const retry = await overlay.findByRole('button', { name: 'Retry' });
  const before = overlay.rpcCalls.filter(c => c.method === 'state').length;
  fireEvent.click(retry);
  fireEvent.click(retry);
  expect(overlay.rpcCalls.filter(c => c.method === 'state')).toHaveLength(before + 1);
  await act(async () => releaseState());
  act(() => { void command.run({ threadId: 't22' } as never); });
});

it('drops a load that fails after close, so the next picker shows no stale alert', async () => {
  const h = handlers();
  let reject = () => {};
  let first = true;
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      ...h.rpc,
      state: () => {
        if (!first) return state;
        first = false;
        return new Promise((_, fail) => { reject = () => fail(new Error('offline')); });
      },
    },
  });
  act(() => { void command.run({ threadId: 't23' } as never); });
  await overlay.findByRole('dialog', { name: 'AWS profile' });
  act(() => { void command.run({ threadId: 't23' } as never); });
  act(() => { void command.run({ threadId: 't24' } as never); });
  await overlay.findByRole('option', { name: /acme-dev/ });
  await act(async () => reject());
  expect(overlay.queryByRole('alert')).toBeNull();
  act(() => { void command.run({ threadId: 't24' } as never); });
});

it('shows one alert when a refresh fails after a config error', async () => {
  const h = handlers();
  let fail = false;
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: { ...h.rpc, state: () => { if (fail) throw new Error('offline'); return { profiles: [], error: 'Could not read ~/.aws/config: EACCES' }; } },
  });
  act(() => { void command.run({ threadId: 't25' } as never); });
  expect((await overlay.findByRole('alert')).textContent).toContain('EACCES');
  fail = true;
  fireEvent.click(overlay.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(overlay.getByRole('alert').textContent).toBe('Could not refresh AWS profiles: offline'));
  expect(overlay.getAllByRole('button', { name: 'Retry' })).toHaveLength(1);
  act(() => { void command.run({ threadId: 't25' } as never); });
});

it('announces the sign-in box that appears after choosing a profile that needs one', async () => {
  const h = handlers();
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: h.rpc });
  act(() => { void command.run({ threadId: 't26' } as never); });
  const status = (await overlay.findAllByRole('status')).find(node => !node.textContent);
  expect(status).toBeTruthy();
  fireEvent.click(await overlay.findByRole('option', { name: /acme-prod/ }));
  await waitFor(() => expect(status!.textContent).toContain('This profile needs a sign-in.'));
  act(() => { void command.run({ threadId: 't26' } as never); });
});

it('retries the clicked row with Enter after a failed save, however the pointer reached it', async () => {
  const h = handlers();
  let fail = true;
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: { ...h.rpc, setChoice: (input: unknown) => { if (fail) throw new Error('offline'); return h.rpc.setChoice(input); } },
  });
  act(() => { void command.run({ threadId: 't27' } as never); });
  fireEvent.click(await overlay.findByRole('option', { name: /acme-dev/ }));
  await overlay.findByRole('alert');
  expect(overlay.getByRole('option', { selected: true }).textContent).toContain('acme-dev');
  fail = false;
  fireEvent.keyDown(overlay.getByLabelText('Filter profiles'), { key: 'Enter' });
  await waitFor(() => expect(h.current()).toEqual({ profile: 'acme-dev', region: null }));
});

it('keeps focus on Retry when a retry after a config error fails, so Enter cannot pick a row', async () => {
  const h = handlers();
  h.rpc.setChoice({ choice: { profile: 'acme-dev', region: null } });
  let fail = false;
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: { ...h.rpc, state: () => { if (fail) throw new Error('offline'); return { profiles: [], error: 'Could not read ~/.aws/config: EACCES' }; } },
  });
  act(() => { void command.run({ threadId: 't28' } as never); });
  await overlay.findByRole('alert');
  fail = true;
  const retry = overlay.getByRole('button', { name: 'Retry' });
  retry.focus();
  fireEvent.click(retry);
  await waitFor(() => expect(overlay.getByRole('alert').textContent).toBe('Could not refresh AWS profiles: offline'));
  expect(document.activeElement).toBe(overlay.getByRole('button', { name: 'Retry' }));
  fireEvent.keyDown(document.activeElement!, { key: 'Enter' });
  expect(overlay.rpcCalls.filter(c => c.method === 'setChoice')).toHaveLength(0);
  expect(h.current()).toEqual({ profile: 'acme-dev', region: null });
  act(() => { void command.run({ threadId: 't28' } as never); });
});

it('keeps the thread\'s region override when the field is cleared again before it loads', async () => {
  const h = handlers();
  h.rpc.setChoice({ choice: { profile: 'acme-dev', region: 'us-east-2' } });
  let release = () => {};
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: { ...h.rpc, thread: () => new Promise(resolve => { release = () => resolve(h.rpc.thread()); }) },
  });
  act(() => { void command.run({ threadId: 't29' } as never); });
  await overlay.findByRole('dialog', { name: 'AWS profile' });
  const region = overlay.getByLabelText('Region override') as HTMLInputElement;
  fireEvent.change(region, { target: { value: 'x' } });
  fireEvent.change(region, { target: { value: '' } });
  await act(async () => release());
  await overlay.findByRole('option', { name: /acme-dev/ });
  await waitFor(() => expect(region.value).toBe('us-east-2'));
  fireEvent.keyDown(overlay.getByLabelText('Filter profiles'), { key: 'Enter' });
  await waitFor(() => expect(overlay.rpcCalls.filter(c => c.method === 'setChoice').at(-1)?.input)
    .toEqual({ threadId: 't29', choice: { profile: 'acme-dev', region: 'us-east-2' } }));
});

it('scrolls the sign-in box and a failed refresh into view, as a short window can hide them', async () => {
  const h = handlers();
  let fail = false;
  const scrolled: string[] = [];
  // jsdom has no layout, so record which elements ask to scroll.
  const original = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
  Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this.className); };
  try {
    const overlay = renderSlot(app.appOverlays[0]!, {}, {
      rpc: { ...h.rpc, state: () => { if (fail) throw new Error('offline'); return state; } },
    });
    act(() => { void command.run({ threadId: 't30' } as never); });
    fireEvent.click(await overlay.findByRole('option', { name: /acme-prod/ }));
    const signIn = await overlay.findByRole('button', { name: 'Sign in with Granted' });
    await waitFor(() => expect(scrolled).toContain('aws-signin'));
    fail = true;
    fireEvent.click(signIn);
    expect((await overlay.findByRole('alert')).textContent).toBe('Could not refresh AWS profiles: offline');
    await waitFor(() => expect(scrolled).toContain('aws-problem'));
    act(() => { void command.run({ threadId: 't30' } as never); });
  } finally {
    if (original) Object.defineProperty(Element.prototype, 'scrollIntoView', original);
    else delete (Element.prototype as Partial<Element>).scrollIntoView;
  }
});

it('says where the sign-in browser opens while it waits', async () => {
  const h = handlers();
  h.rpc.setChoice({ choice: { profile: 'acme-prod/ReadOnly', region: null } });
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: { ...h.rpc, signIn: () => new Promise(() => {}) } });
  act(() => { void command.run({ threadId: 't31' } as never); });
  fireEvent.click(await overlay.findByRole('button', { name: 'Sign in with Granted' }));
  const box = (await overlay.findByRole('button', { name: 'Waiting for browser…' })).closest('.aws-signin');
  expect(box?.textContent).toContain('Finish the sign-in in the browser on the computer running BB.');
  act(() => { void command.run({ threadId: 't31' } as never); });
});

it('stays open and shows sign-in immediately when choosing an unchecked profile that needs sign-in', async () => {
  const h = handlers({
    profiles: [
      { name: 'acme-dev', region: 'eu-west-1', status: 'ok' },
      { name: 'acme-prod/ReadOnly', region: 'eu-west-1', status: 'ok' },
    ],
    error: null,
  });
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      ...h.rpc,
      setChoice: (input: unknown): ChoiceOutcome => {
        h.rpc.setChoice(input);
        h.setState({
          profiles: [
            { name: 'acme-dev', region: 'eu-west-1', status: 'ok' },
            { name: 'acme-prod/ReadOnly', region: 'eu-west-1', status: 'sign-in' },
          ],
          error: null,
        });
        return { status: 'sign-in', message: 'please login using granted sso login' };
      },
    },
  });
  act(() => { void command.run({ threadId: 't32' } as never); });
  const dialog = await overlay.findByRole('dialog', { name: 'AWS profile' });
  fireEvent.click(await overlay.findByRole('option', { name: /acme-prod/ }));
  await overlay.findByRole('button', { name: 'Sign in with Granted' });
  expect(dialog.isConnected).toBe(true);
  act(() => { void command.run({ threadId: 't32' } as never); });
});

it('stays open and shows an alert when choosing a profile fails credential check', async () => {
  const h = handlers();
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      ...h.rpc,
      setChoice: (input: unknown): ChoiceOutcome => {
        h.rpc.setChoice(input);
        return { status: 'failed', message: 'acme-dev returns long-lived IAM user keys.' };
      },
    },
  });
  act(() => { void command.run({ threadId: 't33' } as never); });
  const dialog = await overlay.findByRole('dialog', { name: 'AWS profile' });
  fireEvent.click(await overlay.findByRole('option', { name: /acme-dev/ }));
  expect((await overlay.findByRole('alert')).textContent).toBe('acme-dev returns long-lived IAM user keys.');
  expect(dialog.isConnected).toBe(true);
  act(() => { void command.run({ threadId: 't33' } as never); });
});

it('shows the AWS SSO verification code and link as soon as Granted emits them', async () => {
  const h = handlers();
  h.rpc.setChoice({ choice: { profile: 'acme-prod/ReadOnly', region: null } });
  let finishSignIn!: () => void;
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      ...h.rpc,
      signIn: () => new Promise(resolve => {
        finishSignIn = () => {
          h.setState({
            profiles: [
              { name: 'acme-dev', region: 'eu-west-1', status: 'ok' },
              { name: 'acme-prod/ReadOnly', region: null, status: 'ok', signIn: null },
            ],
            error: null,
          });
          resolve({ ok: true });
        };
      }),
    },
  });
  act(() => { void command.run({ threadId: 't34' } as never); });
  fireEvent.click(await overlay.findByRole('button', { name: 'Sign in with Granted' }));
  h.setState({
    profiles: [
      { name: 'acme-dev', region: 'eu-west-1', status: 'ok' },
      {
        name: 'acme-prod/ReadOnly',
        region: null,
        status: 'signing-in',
        signIn: { code: 'QWER-TYUI', url: 'https://device.sso.eu-west-1.amazonaws.com/?user_code=QWER-TYUI' },
      },
    ],
    error: null,
  });
  await overlay.emitRealtime(CHANGED, {});
  const code = await overlay.findByLabelText('Verification code');
  expect(code.textContent).toBe('QWER-TYUI');
  const link = overlay.getByRole('link', { name: /Open link/i }) as HTMLAnchorElement;
  expect(link.href).toBe('https://device.sso.eu-west-1.amazonaws.com/?user_code=QWER-TYUI');
  await act(async () => finishSignIn());
  await waitFor(() => expect(overlay.queryByLabelText('Verification code')).toBeNull());
  expect(overlay.getByText('Signed in to acme-prod/ReadOnly.')).toBeTruthy();
  act(() => { void command.run({ threadId: 't34' } as never); });
});

it('hides the header chip when Off and shows it once an AWS profile is selected', async () => {
  const h = handlers({
    profiles: [
      { name: 'acme-dev', region: 'eu-west-1', status: 'ok', verified: true },
      { name: 'acme-prod/ReadOnly', region: null, status: 'sign-in' },
    ],
    error: null,
  });
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: h.rpc });
  const chip = renderSlot(headerChip, { threadId: 't35', projectId: 'p1', isCompactViewport: false }, { rpc: h.rpc });
  await waitFor(() => expect(chip.rpcCalls.some(c => c.method === 'thread')).toBe(true));
  expect(chip.queryByRole('button')).toBeNull();

  act(() => { void command.run({ threadId: 't35' } as never); });
  fireEvent.change(await overlay.findByLabelText('Region override'), { target: { value: 'us-east-1' } });
  fireEvent.click(await overlay.findByRole('option', { name: /acme-dev/ }));

  const button = await chip.findByRole('button', { name: /AWS: acme-dev \(us-east-1\) · credentials ready/ });
  expect(button.textContent).toContain('acme-dev');
  expect(button.textContent).toContain('us-east-1');
  expect(button.getAttribute('data-tone')).toBeNull();
  expect(button.querySelector('.bbp-chip-dot[data-tone="ok"]')).toBeTruthy();

  // Clicking the chip opens the picker; picking Off hides the chip again.
  fireEvent.click(button);
  await overlay.findByRole('dialog', { name: 'AWS profile' });
  expect(button.getAttribute('aria-expanded')).toBe('true');
  fireEvent.click(await overlay.findByRole('option', { name: /Off/ }));
  await waitFor(() => expect(chip.queryByRole('button')).toBeNull());
});

it('shows warn tone and the live verification code inside the header chip while signing in', async () => {
  const h = handlers({
    profiles: [
      { name: 'acme-prod/ReadOnly', region: 'eu-west-1', status: 'sign-in' },
    ],
    error: null,
  });
  h.rpc.setChoice({ choice: { profile: 'acme-prod/ReadOnly', region: null } });
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: h.rpc });
  const chip = renderSlot(headerChip, { threadId: 't36', projectId: 'p1', isCompactViewport: true }, { rpc: h.rpc });

  const button = await chip.findByRole('button', { name: /AWS: acme-prod\/ReadOnly \(eu-west-1\) · sign-in needed/ });
  expect(button.getAttribute('data-tone')).toBe('warn');
  expect(button.querySelector('.bbp-chip-dot[data-tone="warn"]')).toBeTruthy();
  // Compact viewport omits ChipValue.
  expect(button.querySelector('.bbp-chip-value')).toBeNull();

  h.setState({
    profiles: [
      {
        name: 'acme-prod/ReadOnly',
        region: 'eu-west-1',
        status: 'signing-in',
        signIn: { code: 'QWER-TYUI', url: 'https://device.sso.eu-west-1.amazonaws.com/?user_code=QWER-TYUI' },
      },
    ],
    error: null,
  });
  await overlay.emitRealtime(CHANGED, {});
  await waitFor(() => expect(button.querySelector('.aws-chip-code')?.textContent).toBe('QWER-TYUI'));
  expect(button.getAttribute('aria-label')).toContain('code QWER-TYUI');
});

it('shows danger tone on an errored profile chip and reveals the error when opened', async () => {
  const h = handlers({
    profiles: [
      { name: 'static', region: null, status: 'error', error: 'static returns long-lived IAM user keys.' },
    ],
    error: null,
  });
  h.rpc.setChoice({ choice: { profile: 'static', region: null } });
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: h.rpc });
  const chip = renderSlot(headerChip, { threadId: 't37', projectId: 'p1', isCompactViewport: false }, { rpc: h.rpc });

  const button = await chip.findByRole('button', { name: /AWS: static · static returns long-lived IAM user keys\./ });
  expect(button.getAttribute('data-tone')).toBe('danger');
  expect(button.querySelector('.bbp-chip-dot[data-tone="danger"]')).toBeTruthy();

  fireEvent.click(button);
  expect((await overlay.findByRole('alert')).textContent).toBe('static returns long-lived IAM user keys.');
  expect(overlay.queryByRole('button', { name: 'Sign in with Granted' })).toBeNull();
});

it('switches the open picker when clicking a different thread chip in a split pane', async () => {
  const threads: Record<string, ThreadView> = {
    t38: { choice: { profile: 'acme-dev', region: null }, region: 'eu-west-1', lastFetch: null },
    t39: { choice: { profile: 'acme-prod/ReadOnly', region: null }, region: null, lastFetch: null },
  };
  const rpc = {
    ...handlers().rpc,
    thread: (input: unknown) => threads[(input as { threadId: string }).threadId]!,
  };
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc });
  const chipA = renderSlot(headerChip, { threadId: 't38', projectId: 'p1', isCompactViewport: false }, { rpc });
  const chipB = renderSlot(headerChip, { threadId: 't39', projectId: 'p1', isCompactViewport: false }, { rpc });

  const btnA = await chipA.findByRole('button', { name: /AWS: acme-dev/ });
  const btnB = await chipB.findByRole('button', { name: /AWS: acme-prod\/ReadOnly/ });

  fireEvent.click(btnA);
  const dialog = await overlay.findByRole('dialog', { name: 'AWS profile' });
  await waitFor(() => expect(dialog.querySelector('[aria-current="true"]')?.textContent).toContain('acme-dev'));
  expect(btnA.getAttribute('aria-expanded')).toBe('true');
  expect(btnB.getAttribute('aria-expanded')).toBe('false');

  fireEvent.click(btnB);
  await waitFor(() => expect(overlay.getByRole('dialog', { name: 'AWS profile' }).querySelector('[aria-current="true"]')?.textContent).toContain('acme-prod/ReadOnly'));
  expect(btnA.getAttribute('aria-expanded')).toBe('false');
  expect(btnB.getAttribute('aria-expanded')).toBe('true');

  // Clicking the same chip toggles it closed.
  fireEvent.click(btnB);
  await waitFor(() => expect(overlay.queryByRole('dialog')).toBeNull());
});

it('renders the AWS SVG mark and truncates long profile names from the middle', async () => {
  expect(splitMiddle('acme-dev')).toEqual(['acme-dev', '']);
  expect(splitMiddle('sandbox-integration-dev/ReadOnlyAccess')).toEqual(['sandbox-integration-dev', '/ReadOnlyAccess']);
  expect(splitMiddle('sandbox-integration-dev/AdministratorAccess')).toEqual(['sandbox-integration-dev/Admin', 'istratorAccess']);
  expect(splitMiddle('very-long-account-name-without-slash')).toEqual(['very-long-account-name-w', 'ithout-slash']);

  const h = handlers({
    profiles: [
      { name: 'sandbox-integration-dev/ReadOnlyAccess', region: 'eu-west-1', status: 'ok', verified: true },
    ],
    error: null,
  });
  h.rpc.setChoice({ choice: { profile: 'sandbox-integration-dev/ReadOnlyAccess', region: null } });
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: h.rpc });
  const chip = renderSlot(headerChip, { threadId: 't40', projectId: 'p1', isCompactViewport: false }, { rpc: h.rpc });

  const button = await chip.findByRole('button', { name: /sandbox-integration-dev\/ReadOnlyAccess/ });
  expect(button.querySelector('svg .aws-chip-smile')).toBeTruthy();
  expect(button.querySelector('.aws-mid-head')?.textContent).toBe('sandbox-integration-dev');
  expect(button.querySelector('.aws-mid-tail')?.textContent).toBe('/ReadOnlyAccess');

  fireEvent.click(button);
  const option = await overlay.findByRole('option', { name: /sandbox-integration-dev\/ReadOnlyAccess/ });
  expect(option.querySelector('.aws-mid-head')?.textContent).toBe('sandbox-integration-dev');
  expect(option.querySelector('.aws-mid-tail')?.textContent).toBe('/ReadOnlyAccess');
});

it('formats remaining SSO lifetime concisely', () => {
  const base = Date.parse('2026-12-22T12:00:00Z');
  expect(formatRemaining(base - 1_000, base)).toBe('expired');
  expect(formatRemaining(base + 45_000, base)).toBe('<1m');
  expect(formatRemaining(base + 14 * 60_000, base)).toBe('14m');
  expect(formatRemaining(base + 60 * 60_000, base)).toBe('1h');
  expect(formatRemaining(base + (6 * 60 + 42) * 60_000, base)).toBe('6h 42m');
  expect(formatRemaining(base + 26 * 60 * 60_000, base)).toBe('1d 2h');
});

it('shows SSO expiry and allows proactive re-authentication on an active SSO profile', async () => {
  const ssoExpiresAt = Date.now() + (3 * 60 + 20) * 60_000;
  const h = handlers({
    profiles: [
      { name: 'acme-prod/Operations', region: 'eu-west-1', status: 'ok', verified: true, ssoExpiresAt, canSignIn: true },
    ],
    error: null,
  });
  h.rpc.setChoice({ choice: { profile: 'acme-prod/Operations', region: null } });
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: h.rpc });
  const chip = renderSlot(headerChip, { threadId: 't41', projectId: 'p1', isCompactViewport: false }, { rpc: h.rpc });

  const button = await chip.findByRole('button', { name: /AWS: acme-prod\/Operations \(eu-west-1\) · credentials ready · SSO 3h/ });
  expect(button.getAttribute('data-tone')).toBeNull();
  expect(button.querySelector('.aws-chip-expiry')).toBeNull();

  fireEvent.click(button);
  await overlay.findByText(/SSO expires in 3h/);
  const reauth = overlay.getByRole('button', { name: 'Re-authenticate' });
  expect(fireEvent.mouseDown(reauth)).toBe(false);
  fireEvent.click(reauth);
  await waitFor(() => expect(overlay.rpcCalls.find(c => c.method === 'signIn')?.input)
    .toEqual({ profile: 'acme-prod/Operations' }));
  act(() => { void command.run({ threadId: 't41' } as never); });
});

it('warns in chip and picker when SSO is expiring soon and offers Renew sign-in', async () => {
  const ssoExpiresAt = Date.now() + 14 * 60_000;
  const h = handlers({
    profiles: [
      { name: 'acme-prod/Operations', region: 'eu-west-1', status: 'ok', verified: true, ssoExpiresAt, canSignIn: true },
    ],
    error: null,
  });
  h.rpc.setChoice({ choice: { profile: 'acme-prod/Operations', region: null } });
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: h.rpc });
  const chip = renderSlot(headerChip, { threadId: 't42', projectId: 'p1', isCompactViewport: false }, { rpc: h.rpc });

  const button = await chip.findByRole('button', { name: /AWS: acme-prod\/Operations \(eu-west-1\) · SSO expires in 1[34]m/ });
  expect(button.getAttribute('data-tone')).toBe('warn');
  expect(button.querySelector('.bbp-chip-dot[data-tone="warn"]')).toBeTruthy();
  expect(button.querySelector('.aws-chip-expiry')?.textContent).toMatch(/^1[34]m$/);

  fireEvent.click(button);
  const dialog = await overlay.findByRole('dialog', { name: 'AWS profile' });
  expect(dialog.querySelector('header.bbp-head')?.textContent).toMatch(/SSO expires in 1[34]m/);
  const option = await overlay.findByRole('option', { name: /acme-prod\/Operations/ });
  expect(option.textContent).toContain('eu-west-1');
  expect(option.textContent).not.toMatch(/1[34]m/);
  expect(overlay.getByRole('button', { name: 'Renew sign-in' })).toBeTruthy();
  act(() => { void command.run({ threadId: 't42' } as never); });
});

it('treats a past SSO expiry timestamp as sign-in needed immediately in chip and picker', async () => {
  const h = handlers({
    profiles: [
      { name: 'acme-prod/Operations', region: 'eu-west-1', status: 'ok', verified: true, ssoExpiresAt: Date.now() - 5_000, canSignIn: true },
    ],
    error: null,
  });
  h.rpc.setChoice({ choice: { profile: 'acme-prod/Operations', region: null } });
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: h.rpc });
  const chip = renderSlot(headerChip, { threadId: 't43', projectId: 'p1', isCompactViewport: false }, { rpc: h.rpc });

  const button = await chip.findByRole('button', { name: /AWS: acme-prod\/Operations \(eu-west-1\) · sign-in needed/ });
  expect(button.getAttribute('data-tone')).toBe('warn');
  fireEvent.click(button);
  expect(await overlay.findByRole('button', { name: 'Sign in with Granted' })).toBeTruthy();
  act(() => { void command.run({ threadId: 't43' } as never); });
});

it('opens the picker and starts sign-in immediately via the Sign in to AWS profile command', async () => {
  const h = handlers({
    profiles: [
      { name: 'acme-prod/Operations', region: 'eu-west-1', status: 'ok', verified: true, ssoExpiresAt: Date.now() + 2 * 60 * 60_000, canSignIn: true },
    ],
    error: null,
  });
  h.rpc.setChoice({ choice: { profile: 'acme-prod/Operations', region: null } });
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: h.rpc });
  act(() => { void signInCommand.run({ threadId: 't44' } as never); });
  await overlay.findByRole('dialog', { name: 'AWS profile' });
  await waitFor(() => expect(overlay.rpcCalls.find(c => c.method === 'signIn')?.input)
    .toEqual({ profile: 'acme-prod/Operations' }));
  act(() => { void command.run({ threadId: 't44' } as never); });
});

it('saves the current profile when Enter is pressed in the region field, even if another row is highlighted', async () => {
  const h = handlers();
  h.rpc.setChoice({ choice: { profile: 'acme-dev', region: null } });
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: h.rpc });
  act(() => { void command.run({ threadId: 't45' } as never); });
  const prod = await overlay.findByRole('option', { name: /acme-prod/ });
  fireEvent.mouseMove(prod, { clientX: 10, clientY: 10 });
  fireEvent.mouseMove(prod, { clientX: 12, clientY: 10 });
  expect(overlay.getByRole('option', { selected: true }).textContent).toContain('acme-prod/ReadOnly');

  const region = overlay.getByLabelText('Region override');
  fireEvent.change(region, { target: { value: 'us-west-2' } });
  expect(overlay.getByText('Enter applies this to acme-dev')).toBeTruthy();
  fireEvent.keyDown(region, { key: 'Enter' });
  await waitFor(() => expect(h.current()).toEqual({ profile: 'acme-dev', region: 'us-west-2' }));
});

it('does not save when Enter is pressed in the region field while Off, and moves focus to the filter', async () => {
  const h = handlers();
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: h.rpc });
  act(() => { void command.run({ threadId: 't46' } as never); });
  await overlay.findByRole('option', { name: /acme-dev/ });
  const filter = overlay.getByLabelText('Filter profiles');
  fireEvent.keyDown(filter, { key: 'ArrowDown' });
  expect(overlay.getByRole('option', { selected: true }).textContent).toContain('acme-dev');

  const region = overlay.getByLabelText('Region override');
  region.focus();
  fireEvent.change(region, { target: { value: 'us-west-2' } });
  expect(overlay.queryByText(/Enter applies this to/)).toBeNull();
  fireEvent.keyDown(region, { key: 'Enter' });
  expect(overlay.rpcCalls.filter(c => c.method === 'setChoice')).toHaveLength(0);
  expect(document.activeElement).toBe(filter);
  act(() => { void command.run({ threadId: 't46' } as never); });
});

it('drops an untouched region override when switching to a different profile, but keeps a typed one', async () => {
  const h = handlers();
  h.rpc.setChoice({ choice: { profile: 'acme-dev', region: 'us-east-2' } });
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: h.rpc });
  act(() => { void command.run({ threadId: 't47' } as never); });
  const prod = await overlay.findByRole('option', { name: /acme-prod/ });
  const region = overlay.getByLabelText('Region override') as HTMLInputElement;
  await waitFor(() => expect(region.value).toBe('us-east-2'));
  fireEvent.click(prod);
  await waitFor(() => expect(h.current()).toEqual({ profile: 'acme-prod/ReadOnly', region: null }));

  fireEvent.change(region, { target: { value: 'ap-southeast-1' } });
  fireEvent.click(overlay.getByRole('option', { name: /acme-dev/ }));
  await waitFor(() => expect(h.current()).toEqual({ profile: 'acme-dev', region: 'ap-southeast-1' }));
});

it('shows session status outside role=status in the header, current row usage, needs sign-in and error title', async () => {
  const ssoExpiresAt = Date.now() + (4 * 60 + 2) * 60_000;
  const h = handlers({
    profiles: [
      { name: 'acme-dev', region: 'eu-west-1', status: 'ok', verified: true, ssoExpiresAt, canSignIn: true },
      { name: 'acme-prod/ReadOnly', region: null, status: 'sign-in', canSignIn: true },
      { name: 'acme-analytics/Billing', region: 'us-west-2', status: 'error', error: 'AssumeRole denied for Billing' },
    ],
    error: null,
  });
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      ...h.rpc,
      thread: () => ({
        choice: { profile: 'acme-dev', region: null },
        region: 'eu-west-1',
        lastFetch: { profile: 'acme-dev', at: Date.now() - 6 * 60_000 },
      }),
    },
  });
  act(() => { void command.run({ threadId: 't48' } as never); });
  const dialog = await overlay.findByRole('dialog', { name: 'AWS profile' });
  const header = dialog.querySelector('header.bbp-head');
  expect(header?.textContent).toMatch(/SSO expires in 4h/);
  expect(header?.closest('[role="status"]')).toBeNull();
  const statusRegion = dialog.querySelector('[role="status"]');
  expect(statusRegion?.textContent).not.toContain('SSO expires in');

  const currentRow = dialog.querySelector('[aria-current="true"]');
  expect(currentRow?.textContent).toContain('eu-west-1 · used 6m ago');

  const prod = overlay.getByRole('option', { name: /acme-prod\/ReadOnly/ });
  expect(prod.textContent).toContain('needs sign-in');

  const billing = overlay.getByRole('option', { name: /acme-analytics\/Billing/ });
  const errAside = billing.querySelector('.aws-row-aside');
  expect(errAside?.textContent).toBe('error');
  expect(errAside?.getAttribute('title')).toBe('AssumeRole denied for Billing');
  expect(errAside?.getAttribute('data-tone')).toBe('danger');

  const region = overlay.getByLabelText('Region override') as HTMLInputElement;
  expect(region.placeholder).toBe('eu-west-1');
  expect(overlay.getByRole('option', { name: /Off.*no AWS credentials/ })).toBeTruthy();
  act(() => { void command.run({ threadId: 't48' } as never); });
});

it('shows Re-authenticate icon button alone when SSO expiry is unknown, and Region placeholder when Off', async () => {
  const h = handlers({
    profiles: [
      { name: 'acme-dev', region: null, status: 'ok', verified: true, ssoExpiresAt: null, canSignIn: true },
    ],
    error: null,
  });
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: h.rpc });
  act(() => { void command.run({ threadId: 't49' } as never); });
  await overlay.findByRole('option', { name: /acme-dev/ });
  const region = overlay.getByLabelText('Region override') as HTMLInputElement;
  expect(region.placeholder).toBe('Region');
  act(() => { void command.run({ threadId: 't49' } as never); });

  h.rpc.setChoice({ choice: { profile: 'acme-dev', region: null } });
  act(() => { void command.run({ threadId: 't49' } as never); });
  const reauth = await overlay.findByRole('button', { name: 'Re-authenticate' });
  expect(reauth.closest('header.bbp-head')).toBeTruthy();
  expect(overlay.queryByText('AWS SSO session')).toBeNull();
  expect((overlay.getByLabelText('Region override') as HTMLInputElement).placeholder).toBe('Region');
  act(() => { void command.run({ threadId: 't49' } as never); });
});

it('does not tick Off or save on Enter when the thread choice fails to load', async () => {
  const h = handlers();
  h.rpc.setChoice({ choice: { profile: 'acme-dev', region: null } });
  let failThread = true;
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      ...h.rpc,
      thread: () => {
        if (failThread) throw new Error('offline');
        return h.rpc.thread();
      },
    },
  });
  act(() => { void command.run({ threadId: 't50' } as never); });
  await overlay.findByRole('option', { name: /acme-dev/ });
  const dialog = overlay.getByRole('dialog', { name: 'AWS profile' });
  expect(dialog.querySelector('[aria-current="true"]')).toBeNull();
  const off = overlay.getByRole('option', { name: /Off/ });
  expect(off.textContent).not.toContain('✓');
  expect(off.getAttribute('aria-selected')).toBe('false');
  expect((await overlay.findByRole('alert')).textContent).toContain('Could not load this thread\'s AWS profile: offline');
  fireEvent.keyDown(overlay.getByLabelText('Filter profiles'), { key: 'Enter' });
  fireEvent.keyDown(overlay.getByLabelText('Region override'), { key: 'Enter' });
  expect(overlay.rpcCalls.filter(c => c.method === 'setChoice')).toHaveLength(0);
  expect(h.current()).toEqual({ profile: 'acme-dev', region: null });

  failThread = false;
  fireEvent.click(overlay.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(dialog.querySelector('[aria-current="true"]')?.textContent).toContain('acme-dev'));
  expect(overlay.queryByRole('alert')).toBeNull();
  act(() => { void command.run({ threadId: 't50' } as never); });
});

it('lets Enter open the verification link instead of switching profile', async () => {
  const h = handlers({
    profiles: [
      { name: 'acme-dev', region: 'eu-west-1', status: 'ok' },
      {
        name: 'acme-prod/ReadOnly',
        region: null,
        status: 'signing-in',
        signIn: { code: 'QWER-TYUI', url: 'https://device.sso.eu-west-1.amazonaws.com/?user_code=QWER-TYUI' },
      },
    ],
    error: null,
  });
  h.rpc.setChoice({ choice: { profile: 'acme-prod/ReadOnly', region: null } });
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: h.rpc });
  act(() => { void command.run({ threadId: 't51' } as never); });
  const dev = await overlay.findByRole('option', { name: /acme-dev/ });
  fireEvent.mouseMove(dev, { clientX: 10, clientY: 10 });
  fireEvent.mouseMove(dev, { clientX: 14, clientY: 10 });
  expect(overlay.getByRole('option', { selected: true }).textContent).toContain('acme-dev');

  const link = overlay.getByRole('link', { name: 'Open link' });
  link.focus();
  const notPrevented = fireEvent.keyDown(link, { key: 'Enter' });
  expect(notPrevented).toBe(true);
  expect(overlay.rpcCalls.filter(c => c.method === 'setChoice')).toHaveLength(0);
  expect(h.current()).toEqual({ profile: 'acme-prod/ReadOnly', region: null });
  act(() => { void command.run({ threadId: 't51' } as never); });
});

it('explains a profile missing from AWS config without highlighting Off or saving Off on Enter', async () => {
  const h = handlers();
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      ...h.rpc,
      thread: () => ({ choice: { profile: 'removed-profile', region: null }, region: null, lastFetch: null }),
    },
  });
  act(() => { void command.run({ threadId: 't52' } as never); });
  await overlay.findByRole('option', { name: /acme-dev/ });
  const dialog = overlay.getByRole('dialog', { name: 'AWS profile' });
  expect(dialog.textContent).toContain('removed-profile is not in the AWS config file.');
  expect(dialog.querySelector('[aria-current="true"]')).toBeNull();
  expect(overlay.getByRole('option', { name: /Off/ }).getAttribute('aria-selected')).toBe('false');
  fireEvent.keyDown(overlay.getByLabelText('Filter profiles'), { key: 'Enter' });
  expect(overlay.rpcCalls.filter(c => c.method === 'setChoice')).toHaveLength(0);
  act(() => { void command.run({ threadId: 't52' } as never); });
});

it('keeps a failed refresh and Retry visible under the header even when the selected profile has an error', async () => {
  const errState: StateView = {
    profiles: [
      { name: 'acme-dev', region: 'eu-west-1', status: 'error', error: 'AssumeRole denied' },
    ],
    error: null,
  };
  let failState = false;
  const h = handlers(errState);
  h.rpc.setChoice({ choice: { profile: 'acme-dev', region: null } });
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      ...h.rpc,
      state: () => {
        if (failState) throw new Error('offline');
        return errState;
      },
    },
  });
  act(() => { void command.run({ threadId: 't53' } as never); });
  expect((await overlay.findByRole('alert')).textContent).toBe('AssumeRole denied');
  failState = true;
  await overlay.emitRealtime(CHANGED, {});
  const retry = await overlay.findByRole('button', { name: 'Retry' });
  const alerts = overlay.getAllByRole('alert').map(node => node.textContent);
  expect(alerts).toContain('AssumeRole denied');
  expect(alerts).toContain('Could not refresh AWS profiles: offline');
  // Refresh failure appears above the fields (under the header), not at the bottom.
  const problemEl = retry.closest('.aws-problem')!;
  const fieldsEl = overlay.getByLabelText('Filter profiles').closest('.aws-fields')!;
  expect(problemEl.compareDocumentPosition(fieldsEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  act(() => { void command.run({ threadId: 't53' } as never); });
});

it('shows the region hint only for a valid or cleared override, links it for screen readers, and keeps arrows in region from moving rows', async () => {
  const h = handlers();
  h.rpc.setChoice({ choice: { profile: 'acme-dev', region: 'eu-west-1' } });
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: h.rpc });
  act(() => { void command.run({ threadId: 't54' } as never); });
  await overlay.findByRole('option', { name: /acme-dev/ });
  const region = overlay.getByLabelText('Region override') as HTMLInputElement;
  await waitFor(() => expect(region.value).toBe('eu-west-1'));

  // Partial invalid region shows no hint.
  fireEvent.change(region, { target: { value: 'eu-' } });
  expect(overlay.queryByText(/Enter applies|Enter clears/)).toBeNull();
  expect(region.getAttribute('aria-describedby')).toBeNull();

  // Clearing a saved override says it clears instead of "applies this".
  fireEvent.change(region, { target: { value: '' } });
  const clearHint = overlay.getByText('Enter clears the region override for acme-dev');
  expect(region.getAttribute('aria-describedby')).toBe(clearHint.id);

  // Valid new region links the hint via aria-describedby.
  fireEvent.change(region, { target: { value: 'us-east-1' } });
  const applyHint = overlay.getByText('Enter applies this to acme-dev');
  expect(region.getAttribute('aria-describedby')).toBe(applyHint.id);

  // ArrowDown inside the region field does not move the highlighted row.
  region.focus();
  fireEvent.keyDown(region, { key: 'ArrowDown' });
  expect(overlay.getByRole('option', { selected: true }).textContent).toContain('acme-dev');
  act(() => { void command.run({ threadId: 't54' } as never); });
});

it('exposes another profile\'s error reason on keyboard navigation without switching to it', async () => {
  const h = handlers({
    profiles: [
      { name: 'acme-dev', region: 'eu-west-1', status: 'ok' },
      { name: 'acme-analytics/Billing', region: 'us-west-2', status: 'error', error: 'AssumeRole denied for Billing' },
    ],
    error: null,
  });
  h.rpc.setChoice({ choice: { profile: 'acme-dev', region: null } });
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: h.rpc });
  act(() => { void command.run({ threadId: 't55' } as never); });
  const billing = await overlay.findByRole('option', { name: /acme-analytics\/Billing/ });
  expect(billing.getAttribute('aria-description')).toBe('AssumeRole denied for Billing');
  expect(overlay.queryByText(/AssumeRole denied for Billing/)).toBeNull();

  fireEvent.keyDown(overlay.getByLabelText('Filter profiles'), { key: 'ArrowDown' });
  expect(overlay.getByText('acme-analytics/Billing: AssumeRole denied for Billing')).toBeTruthy();
  expect(h.current()).toEqual({ profile: 'acme-dev', region: null });
  act(() => { void command.run({ threadId: 't55' } as never); });
});

it('does not repeat the header countdown or append used on non-healthy current rows', async () => {
  const ssoExpiresAt = Date.now() + 14 * 60_000;
  const h = handlers({
    profiles: [
      { name: 'acme-dev', region: 'ap-southeast-1', status: 'ok', verified: true, ssoExpiresAt, canSignIn: true },
      { name: 'acme-staging/Developer', region: 'eu-west-1', status: 'ok', verified: true, ssoExpiresAt, canSignIn: true },
    ],
    error: null,
  });
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      ...h.rpc,
      thread: () => ({
        choice: { profile: 'acme-dev', region: null },
        region: 'ap-southeast-1',
        lastFetch: { profile: 'acme-dev', at: Date.now() - 23 * 60 * 60_000 },
      }),
    },
  });
  act(() => { void command.run({ threadId: 't56' } as never); });
  const dialog = await overlay.findByRole('dialog', { name: 'AWS profile' });
  expect(dialog.querySelector('header.bbp-head')?.textContent).toMatch(/SSO expires in 1[34]m/);
  const currentRow = dialog.querySelector('[aria-current="true"]');
  const currentAside = currentRow?.querySelector('.aws-row-aside');
  expect(currentAside?.textContent).toBe('ap-southeast-1 ✓');
  expect(currentAside?.getAttribute('data-tone')).toBeNull();
  // Unselected expiring-soon sibling shows a clear warning phrase with only the expiry tinted amber.
  const staging = overlay.getByRole('option', { name: /acme-staging\/Developer/ });
  expect(staging.textContent).toMatch(/eu-west-1 · expires in 1[34]m/);
  expect(staging.querySelector('.aws-row-aside')?.getAttribute('data-tone')).toBeNull();
  expect(staging.querySelector('.aws-row-aside-status')?.getAttribute('data-tone')).toBe('warn');
  act(() => { void command.run({ threadId: 't56' } as never); });
});

it('does not tick Off or save on Enter while thread load is still pending with cached profiles', async () => {
  const h = handlers();
  h.rpc.setChoice({ choice: { profile: 'acme-dev', region: null } });
  let releaseThread = () => {};
  let delayThread = false;
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      ...h.rpc,
      thread: () => delayThread
        ? new Promise(resolve => { releaseThread = () => resolve(h.rpc.thread()); })
        : h.rpc.thread(),
    },
  });
  // Warm the cached state on thread t57a first.
  act(() => { void command.run({ threadId: 't57a' } as never); });
  await overlay.findByRole('option', { name: /acme-dev/ });
  act(() => { void command.run({ threadId: 't57a' } as never); });

  // Open on a new thread t57b whose thread call is still pending.
  delayThread = true;
  act(() => { void command.run({ threadId: 't57b' } as never); });
  const dialog = await overlay.findByRole('dialog', { name: 'AWS profile' });
  const off = overlay.getByRole('option', { name: /Off/ });
  expect(dialog.querySelector('[aria-current="true"]')).toBeNull();
  expect(off.textContent).not.toContain('✓');
  expect(off.getAttribute('aria-selected')).toBe('false');
  fireEvent.keyDown(overlay.getByLabelText('Filter profiles'), { key: 'Enter' });
  expect(overlay.rpcCalls.filter(c => c.method === 'setChoice')).toHaveLength(0);

  await act(async () => releaseThread());
  await waitFor(() => expect(dialog.querySelector('[aria-current="true"]')?.textContent).toContain('acme-dev'));
  act(() => { void command.run({ threadId: 't57b' } as never); });
});

it('renders region errors and hints below the profile list so rows never shift', async () => {
  const h = handlers();
  h.rpc.setChoice({ choice: { profile: 'acme-dev', region: null } });
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: h.rpc });
  act(() => { void command.run({ threadId: 't58' } as never); });
  await overlay.findByRole('option', { name: /acme-dev/ });
  const listbox = overlay.getByRole('listbox', { name: 'Profiles' });
  const region = overlay.getByLabelText('Region override');

  fireEvent.change(region, { target: { value: 'us-west-2' } });
  const hint = overlay.getByText('Enter applies this to acme-dev');
  expect(listbox.compareDocumentPosition(hint) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

  fireEvent.change(region, { target: { value: 'ireland' } });
  fireEvent.click(overlay.getByRole('option', { name: /acme-dev/ }));
  const alert = await overlay.findByRole('alert');
  expect(listbox.compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  act(() => { void command.run({ threadId: 't58' } as never); });
});

it('blocks clicking a profile before the thread loads so a saved region cannot be wiped, while Off stays usable', async () => {
  const h = handlers();
  h.rpc.setChoice({ choice: { profile: 'acme-dev', region: 'us-east-2' } });
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      ...h.rpc,
      thread: () => { throw new Error('offline'); },
    },
  });
  act(() => { void command.run({ threadId: 't59' } as never); });
  const dev = await overlay.findByRole('option', { name: /acme-dev/ });
  expect(dev.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(dev);
  expect(overlay.rpcCalls.filter(c => c.method === 'setChoice')).toHaveLength(0);
  expect(h.current()).toEqual({ profile: 'acme-dev', region: 'us-east-2' });

  // Off remains usable to cut access even when the thread failed to load.
  fireEvent.click(overlay.getByRole('option', { name: /Off/ }));
  await waitFor(() => expect(h.current()).toEqual({ profile: null, region: null }));
});

it('tracks sign-in per profile and names the profile in a late failure after switching', async () => {
  const twoExpired: StateView = {
    profiles: [
      { name: 'account-a/Admin', region: 'eu-west-1', status: 'sign-in', canSignIn: true },
      { name: 'account-b/Admin', region: 'us-east-1', status: 'sign-in', canSignIn: true },
    ],
    error: null,
  };
  const h = handlers(twoExpired);
  h.rpc.setChoice({ choice: { profile: 'account-a/Admin', region: null } });
  let failA!: () => void;
  let finishB!: () => void;
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      ...h.rpc,
      signIn: (input: unknown) => {
        const { profile } = input as { profile: string };
        return new Promise(resolve => {
          if (profile === 'account-a/Admin') failA = () => resolve({ ok: false, message: 'SSO login timed out' });
          else finishB = () => resolve({ ok: true });
        });
      },
    },
  });
  act(() => { void command.run({ threadId: 't60' } as never); });
  fireEvent.click(await overlay.findByRole('button', { name: 'Sign in with Granted' }));
  await overlay.findByRole('button', { name: 'Waiting for browser…' });

  // Switch to account-b: it must show its own Sign in button, not account-a's waiting state.
  fireEvent.click(overlay.getByRole('option', { name: /account-b\/Admin/ }));
  const signInB = await overlay.findByRole('button', { name: 'Sign in with Granted' });
  expect(signInB.getAttribute('aria-disabled')).toBeNull();
  expect(overlay.getByRole('option', { name: /account-a\/Admin/ }).textContent).toContain('signing in…');

  // Starting sign-in for account-b succeeds without waiting for account-a.
  fireEvent.click(signInB);
  await waitFor(() => expect(overlay.rpcCalls.filter(c => c.method === 'signIn').map(c => (c.input as { profile: string }).profile))
    .toEqual(['account-a/Admin', 'account-b/Admin']));

  // Late failure from account-a names account-a clearly while viewing account-b.
  await act(async () => failA());
  expect((await overlay.findByRole('alert')).textContent).toBe('account-a/Admin: SSO login timed out');
  await act(async () => finishB());
  act(() => { void command.run({ threadId: 't60' } as never); });
});

it('clears a stale failure alert after a realtime refresh reports the profile healthy', async () => {
  const h = handlers({
    profiles: [
      { name: 'acme-dev', region: 'eu-west-1', status: 'ok' },
    ],
    error: null,
  });
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      ...h.rpc,
      setChoice: (input: unknown): ChoiceOutcome => {
        h.rpc.setChoice(input);
        h.setState({
          profiles: [{ name: 'acme-dev', region: 'eu-west-1', status: 'error', error: 'network down' }],
          error: null,
        });
        return { status: 'failed', message: 'network down' };
      },
    },
  });
  act(() => { void command.run({ threadId: 't61' } as never); });
  fireEvent.click(await overlay.findByRole('option', { name: /acme-dev/ }));
  expect((await overlay.findByRole('alert')).textContent).toBe('network down');

  h.setState({
    profiles: [{ name: 'acme-dev', region: 'eu-west-1', status: 'ok', verified: true }],
    error: null,
  });
  await overlay.emitRealtime(CHANGED, {});
  await waitFor(() => expect(overlay.queryByRole('alert')).toBeNull());
  act(() => { void command.run({ threadId: 't61' } as never); });
});

it('offers Try again on an errored current profile and closes when the retry succeeds', async () => {
  let failing = true;
  const h = handlers({
    profiles: [
      { name: 'acme-dev', region: 'eu-west-1', status: 'error', error: 'transient STS error' },
    ],
    error: null,
  });
  h.rpc.setChoice({ choice: { profile: 'acme-dev', region: null } });
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      ...h.rpc,
      setChoice: (input: unknown): ChoiceOutcome => {
        h.rpc.setChoice(input);
        if (failing) return { status: 'failed', message: 'transient STS error' };
        h.setState({ profiles: [{ name: 'acme-dev', region: 'eu-west-1', status: 'ok', verified: true }], error: null });
        return { status: 'ok' };
      },
    },
  });
  act(() => { void command.run({ threadId: 't62' } as never); });
  const dialog = await overlay.findByRole('dialog', { name: 'AWS profile' });
  expect((await overlay.findByRole('alert')).textContent).toBe('transient STS error');
  const tryAgain = overlay.getByRole('button', { name: 'Try again' });
  failing = false;
  fireEvent.click(tryAgain);
  await waitFor(() => expect(overlay.rpcCalls.filter(c => c.method === 'setChoice')).toHaveLength(1));
  await waitFor(() => expect(dialog.isConnected).toBe(false));
});

it('disarms the Sign in to AWS profile command when opened while Off so picking a row never starts sign-in', async () => {
  const h = handlers();
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: h.rpc });
  act(() => { void signInCommand.run({ threadId: 't63' } as never); });
  const prod = await overlay.findByRole('option', { name: /acme-prod/ });
  expect(overlay.rpcCalls.filter(c => c.method === 'signIn')).toHaveLength(0);
  fireEvent.click(prod);
  await overlay.findByRole('button', { name: 'Sign in with Granted' });
  expect(overlay.rpcCalls.filter(c => c.method === 'signIn')).toHaveLength(0);
  act(() => { void command.run({ threadId: 't63' } as never); });
});

it('places the missing-profile notice below the list so rows never shift', async () => {
  const h = handlers();
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      ...h.rpc,
      thread: () => ({ choice: { profile: 'removed-profile', region: null }, region: null, lastFetch: null }),
    },
  });
  act(() => { void command.run({ threadId: 't64' } as never); });
  await overlay.findByRole('option', { name: /acme-dev/ });
  const listbox = overlay.getByRole('listbox', { name: 'Profiles' });
  const notice = overlay.getByText(/removed-profile is not in the AWS config file/);
  expect(listbox.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  act(() => { void command.run({ threadId: 't64' } as never); });
});

it('explains a typed region while Off and scrolls region guidance into view', async () => {
  const hOff = handlers();
  const scrolled: string[] = [];
  const original = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
  Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this.className); };
  try {
    const overlayOff = renderSlot(app.appOverlays[0]!, {}, { rpc: hOff.rpc });
    act(() => { void command.run({ threadId: 't65' } as never); });
    await overlayOff.findByRole('option', { name: /acme-dev/ });
    const region = overlayOff.getByLabelText('Region override');
    fireEvent.change(region, { target: { value: 'us-west-2' } });
    const hint = overlayOff.getByText('Choose a profile to apply this region');
    expect(region.getAttribute('aria-describedby')).toBe(hint.id);
    await waitFor(() => expect(scrolled).toContain('aws-region-hint'));
    act(() => { void command.run({ threadId: 't65' } as never); });
  } finally {
    if (original) Object.defineProperty(Element.prototype, 'scrollIntoView', original);
    else delete (Element.prototype as Partial<Element>).scrollIntoView;
  }
});
