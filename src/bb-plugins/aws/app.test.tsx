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

it('saves one choice at a time', async () => {
  const h = handlers();
  let finish = () => {};
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: { ...h.rpc, setChoice: (input: unknown) => new Promise(resolve => { finish = () => resolve(h.rpc.setChoice(input)); }) },
  });
  act(() => { void command.run({ threadId: 't6' } as never); });
  fireEvent.click(await overlay.findByRole('option', { name: /acme-dev/ }));
  await waitFor(() => expect(overlay.getByRole('option', { name: /Off/ })).toHaveProperty('disabled', true));
  fireEvent.click(overlay.getByRole('option', { name: /Off/ }));
  fireEvent.keyDown(overlay.getByLabelText('Filter profiles'), { key: 'Enter' });
  expect(overlay.rpcCalls.filter(c => c.method === 'setChoice')).toHaveLength(1);
  act(() => finish());
  await waitFor(() => expect(h.current()).toEqual({ profile: 'acme-dev', region: null }));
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
  await waitFor(() => expect(dialog.querySelector('.aws-header')?.textContent).toContain('acme-dev · eu-west-1'));
  expect(dialog.querySelector('.aws-header')?.textContent).not.toContain('used');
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
  await waitFor(() => expect(dialog.querySelector('.aws-header')?.textContent).toContain('acme-dev'));
  expect(btnA.getAttribute('aria-expanded')).toBe('true');
  expect(btnB.getAttribute('aria-expanded')).toBe('false');

  fireEvent.click(btnB);
  await waitFor(() => expect(overlay.getByRole('dialog', { name: 'AWS profile' }).querySelector('.aws-header')?.textContent).toContain('acme-prod/ReadOnly'));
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
  const option = await overlay.findByRole('option', { name: /acme-prod\/Operations/ });
  expect(option.textContent).toMatch(/eu-west-1 · 1[34]m/);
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
