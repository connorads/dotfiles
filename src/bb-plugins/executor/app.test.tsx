// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { loadPluginApp, renderSlot } from '@get-bb/plugin-sdk/testing/app';
import type { StateView } from './contracts.ts';
import { close, isRemoteBrowser, resetDraft, toggle } from './store.ts';

const app = await loadPluginApp(() => import('./app.tsx'));

// jsdom has no modal dialogs; the chip package's tests stub them the same way.
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
});

afterEach(() => {
  vi.unstubAllGlobals();
  close();
  cleanup();
  resetDraft();
});

const connection = (id: string, name: string, extra: Partial<StateView['connections'][number]> = {}) => ({
  id,
  name,
  url: `https://mcp.executor.sh/mcp?connection=${id}`,
  host: 'mcp.executor.sh',
  webUrl: 'https://app.executor.sh',
  approvalMode: 'model' as const,
  status: 'signed-in' as const,
  isDefault: false,
  health: { state: 'unknown' as const, checkedAt: null, message: null, apps: [], toolCount: null },
  ...extra,
});

function stateOf(partial: Partial<StateView>): StateView {
  const connections = partial.connections ?? [];
  const defaultConn = connections.find(c => c.isDefault);
  return {
    connections,
    defaultChoice: defaultConn ? { kind: 'connection', id: defaultConn.id } : null,
    projects: [],
    signIns: [],
    errors: {},
    toolsReady: true,
    grants: [],
    ...partial,
  };
}

// The store is shared by the whole file, so these run before any read succeeds.
it('popover: a failed state read says why instead of loading forever', async () => {
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: { state: () => { throw new Error('Executor plugin server is not responding.'); }, threadChoice: () => ({ kind: 'default' }) },
  });
  act(() => toggle('t-failed', 'keyboard'));
  const alert = await overlay.findByRole('alert');
  expect(alert.textContent).toContain('Executor plugin server is not responding.');
  expect(overlay.getByRole('button', { name: 'Try again' })).toBeTruthy();
});

it('settings: a failed state read says why and loads again on Try again', async () => {
  let fail = true;
  const slot = renderSlot(app.settingsSections[0]!, {}, {
    rpc: { state: () => { if (fail) throw new Error('Executor plugin server is not responding.'); return stateOf({}); } },
  });
  expect((await slot.findByRole('alert')).textContent).toContain('Executor plugin server is not responding.');
  fail = false;
  fireEvent.click(slot.getByRole('button', { name: 'Try again' }));
  expect(await slot.findByText('No connections yet.')).toBeTruthy();
});

it('popover: opens connection settings by click and returns to the picker', async () => {
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      state: () => stateOf({ connections: [connection('coding', 'Coding', { isDefault: true })] }),
      threadChoice: () => ({ kind: 'default' }),
    },
  });
  act(() => toggle('t-settings', 'keyboard'));
  await overlay.findByRole('button', { name: /no Executor tools/ });
  fireEvent.click(overlay.getByRole('button', { name: 'Executor settings' }));
  expect(overlay.getByRole('button', { name: 'Sign out' })).toBeTruthy();
  expect(overlay.getByRole('dialog', { name: 'Executor settings' })).toBeTruthy();
  expect(fireEvent.keyDown(overlay.getByRole('textbox', { name: 'Connection name' }), { key: 'a' })).toBe(true);
  fireEvent.click(overlay.getByRole('button', { name: 'Back to connections' }));
  expect(overlay.getByRole('button', { name: /no Executor tools/ })).toBeTruthy();
  expect(document.activeElement).toBe(overlay.getByRole('button', { name: 'Executor settings' }));
});

it('settings: adds a connection, then starts its sign-in', async () => {
  let view = stateOf({});
  const slot = renderSlot(app.settingsSections[0]!, {}, {
    rpc: {
      state: () => view,
      add: input => {
        view = stateOf({ connections: [connection('coding', (input as { name: string }).name, { status: 'signed-out', isDefault: true })] });
        return { ok: true, id: 'coding' };
      },
      signIn: () => null,
    },
  });
  expect(await slot.findByText('No connections yet.')).toBeTruthy();
  fireEvent.change(slot.getByRole('textbox', { name: 'Connection name' }), { target: { value: 'Coding' } });
  fireEvent.change(slot.getByRole('textbox', { name: 'Connection URL' }), { target: { value: 'https://mcp.executor.sh/mcp?connection=c_1' } });
  fireEvent.click(slot.getByRole('button', { name: 'Add and sign in' }));
  await waitFor(() => expect(slot.rpcCalls.map(c => c.method)).toContain('signIn'));
  expect(slot.rpcCalls.find(c => c.method === 'add')?.input).toEqual({ name: 'Coding', url: 'https://mcp.executor.sh/mcp?connection=c_1' });
  expect(slot.rpcCalls.find(c => c.method === 'signIn')?.input).toEqual({ id: 'coding', method: 'browser' });
});

it('settings: shows why a URL was refused', async () => {
  const slot = renderSlot(app.settingsSections[0]!, {}, {
    rpc: { state: () => stateOf({}), add: () => ({ ok: false, message: 'That is not an Executor MCP URL. It ends in /mcp.' }) },
  });
  await slot.findByText('No connections yet.');
  fireEvent.change(slot.getByRole('textbox', { name: 'Connection name' }), { target: { value: 'X' } });
  fireEvent.change(slot.getByRole('textbox', { name: 'Connection URL' }), { target: { value: 'https://example.com' } });
  fireEvent.click(slot.getByRole('button', { name: 'Add and sign in' }));
  expect((await slot.findByRole('alert')).textContent).toBe('That is not an Executor MCP URL. It ends in /mcp.');
  expect(slot.rpcCalls.some(c => c.method === 'signIn')).toBe(false);
});

it('settings: shows the device code while waiting and refetches on realtime', async () => {
  let view = stateOf({
    connections: [connection('coding', 'Coding', { status: 'signing-in', isDefault: true })],
    signIns: [{ kind: 'device', id: 'coding', userCode: 'WXYZ-QRST', verificationUri: 'https://app.executor.sh/device', verificationUriComplete: 'https://app.executor.sh/device?code=WXYZ-QRST', expiresAt: Date.now() + 600_000 }],
  });
  const slot = renderSlot(app.settingsSections[0]!, {}, { rpc: { state: () => view } });
  expect(await slot.findByText('WXYZ-QRST')).toBeTruthy();
  expect(slot.getByRole('link', { name: 'Open Executor' }).getAttribute('href')).toBe('https://app.executor.sh/device?code=WXYZ-QRST');
  fireEvent.click(slot.getByRole('button', { name: 'Copy code' }));
  await waitFor(() => expect(slot.experimental_clipboardWrites).toEqual([{ text: 'WXYZ-QRST' }]));
  view = stateOf({ connections: [connection('coding', 'Coding', { isDefault: true })] });
  await slot.emitRealtime('state', null);
  expect(await slot.findByText('Signed in')).toBeTruthy();
  expect(slot.queryByText('WXYZ-QRST')).toBeNull();
});

it('settings: asks twice before removing a connection', async () => {
  const slot = renderSlot(app.settingsSections[0]!, {}, {
    rpc: { state: () => stateOf({ connections: [connection('coding', 'Coding', { isDefault: true })] }), remove: () => null },
  });
  fireEvent.click(await slot.findByRole('button', { name: 'Remove' }));
  expect(slot.rpcCalls.some(c => c.method === 'remove')).toBe(false);
  fireEvent.click(slot.getByRole('button', { name: 'Confirm remove' }));
  await waitFor(() => expect(slot.rpcCalls.find(c => c.method === 'remove')?.input).toEqual({ id: 'coding' }));
});
const two = stateOf({ connections: [connection('coding', 'Coding', { isDefault: true }), connection('ops', 'Ops', { status: 'signed-out' })] });

function draftSurface(blocked?: string, rpc: Record<string, (input: unknown) => unknown> = {}) {
  const action = app.composerCustomizations.find(c => c.id === 'connection')?.actions?.[0];
  const overlay = app.appOverlays[0];
  if (!action || !overlay) throw new Error('Missing Executor composer surfaces.');
  const Action = action.component;
  const Overlay = overlay.component;
  return renderSlot({ component: () => <><form data-promptbox aria-label="New thread">
    <div contentEditable role="textbox" aria-label="Prompt" />
    <Action />
  </form><Overlay /></> }, {}, {
    composer: { scope: { kind: 'new-thread', projectId: 'project-test' }, text: 'Synthetic prompt', submittingBlockedReason: blocked },
    rpc: { state: () => two, ...rpc },
  });
}

it.each(['Enter', 'Meta+Enter', 'Control+Enter', 'submit'])('draft: Off travels with %s before a thread exists and resets after sending', async method => {
  const slot = draftSurface();
  fireEvent.click(await slot.findByRole('button', { name: 'Executor: Coding (default)' }));
  const off = await slot.findByRole('button', { name: /Off.*no Executor tools/ });
  expect(off.hasAttribute('disabled')).toBe(false);
  fireEvent.click(off);
  await slot.findByRole('button', { name: 'Executor is off for this new thread' });
  if (method === 'submit') fireEvent.submit(slot.getByRole('form'));
  else fireEvent.keyDown(slot.getByRole('textbox'), { key: 'Enter', metaKey: method === 'Meta+Enter', ctrlKey: method === 'Control+Enter' });
  await waitFor(() => expect(slot.inspection.composer.submits).toEqual([{ experimental_data: { executorChoice: { kind: 'off' } } }]));
  await slot.findByRole('button', { name: 'Executor: Coding (default)' });
  expect(slot.rpcCalls.some(c => c.method === 'setThreadChoice')).toBe(false);
});

it('draft: keyboard selects a connection, and leaving the draft restores the default', async () => {
  const slot = draftSurface();
  await slot.findByRole('button', { name: 'Executor: Coding (default)' });
  act(() => toggle(null, 'keyboard'));
  fireEvent.keyDown(await slot.findByRole('dialog'), { key: '1' });
  await slot.findByRole('button', { name: 'Executor: Coding' });
  fireEvent.submit(slot.getByRole('form'));
  await waitFor(() => expect(slot.inspection.composer.submits[0]).toEqual({ experimental_data: { executorChoice: { kind: 'connection', id: 'coding' } } }));
  slot.unmount();
  const next = draftSurface();
  await next.findByRole('button', { name: 'Executor: Coding (default)' });
});

it('draft: failed sends keep Off and show the reason', async () => {
  const slot = draftSurface('Finish uploading first.');
  fireEvent.click(await slot.findByRole('button', { name: 'Executor: Coding (default)' }));
  fireEvent.click(await slot.findByRole('button', { name: /Off.*no Executor tools/ }));
  fireEvent.submit(slot.getByRole('form'));
  expect((await slot.findByRole('alert')).textContent).toBe('Finish uploading first.');
  await slot.findByRole('button', { name: 'Executor is off for this new thread' });
});

it('draft: newline, composition and mention-menu keys do not send', async () => {
  const slot = draftSurface();
  const editor = slot.getByRole('textbox');
  fireEvent.keyDown(editor, { key: 'Enter', shiftKey: true });
  fireEvent.keyDown(editor, { key: 'Enter', isComposing: true });
  const menu = document.createElement('div');
  menu.setAttribute('role', 'listbox');
  document.body.append(menu);
  fireEvent.keyDown(editor, { key: 'Enter' });
  menu.remove();
  expect(slot.inspection.composer.submits).toEqual([]);
});

it('chip: shows the mark with the default name or on its own without a connection', async () => {
  const configured = { state: () => two, threadChoice: () => ({ kind: 'default' }) };
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: configured });
  const chip = renderSlot(app.threadHeaderActions[0]!, { threadId: 't-chip', isCompactViewport: false } as never, { rpc: configured });
  const selected = await chip.findByRole('button', { name: 'Executor: Coding (default)' });
  expect(selected.textContent).toBe('Coding · default');
  expect(selected.querySelector('img')?.getAttribute('src')).toMatch(/^data:image\/png;base64,/);
  overlay.unmount();
  chip.unmount();

  const empty = { state: () => stateOf({}), threadChoice: () => ({ kind: 'default' }) };
  renderSlot(app.appOverlays[0]!, {}, { rpc: empty });
  const emptyChip = renderSlot(app.threadHeaderActions[0]!, { threadId: 't-empty', isCompactViewport: false } as never, { rpc: empty });
  const unselected = await emptyChip.findByRole('button', { name: 'No Executor connection' });
  expect(unselected.textContent).toBe('');
  expect(unselected.querySelector('img')?.getAttribute('src')).toBe(selected.querySelector('img')?.getAttribute('src'));
});

it('chip: switches a thread by key and marks a signed-out choice', async () => {
  let choice: unknown = { kind: 'default' };
  const handlers = {
    state: () => two,
    threadChoice: () => choice,
    setThreadChoice: (input: unknown) => { choice = (input as { choice: unknown }).choice; return null; },
    signIn: () => null,
  };
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: handlers });
  const chip = renderSlot(app.threadHeaderActions[0]!, { threadId: 't-key', isCompactViewport: false } as never, { rpc: handlers });
  await chip.findByRole('button', { name: 'Executor: Coding (default)' });
  act(() => toggle('t-key', 'keyboard'));
  const dialog = await overlay.findByRole('dialog', { name: 'Executor connection' });
  await waitFor(() => expect(overlay.getByRole('button', { name: /Default/ }).getAttribute('aria-pressed')).toBe('true'));
  fireEvent.keyDown(dialog, { key: '2' });
  await waitFor(() => expect(choice).toEqual({ kind: 'connection', id: 'ops' }));
  expect(overlay.rpcCalls.find(c => c.method === 'signIn')?.input).toEqual({ id: 'ops', method: 'browser' });
  expect(await chip.findByRole('button', { name: 'Executor: Ops, signed out' })).toBeTruthy();
});

it('chip: turns Executor off for a thread', async () => {
  let choice: unknown = { kind: 'default' };
  const handlers = {
    state: () => two,
    threadChoice: () => choice,
    setThreadChoice: (input: unknown) => { choice = (input as { choice: unknown }).choice; return null; },
  };
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: handlers });
  const chip = renderSlot(app.threadHeaderActions[0]!, { threadId: 't-off', isCompactViewport: false } as never, { rpc: handlers });
  await chip.findByRole('button', { name: /Executor: Coding/ });
  act(() => toggle('t-off', 'pointer'));
  fireEvent.click(await overlay.findByRole('button', { name: /Off/ }));
  await waitFor(() => expect(choice).toEqual({ kind: 'off' }));
  expect(await chip.findByRole('button', { name: 'Executor is off for this thread' })).toBeTruthy();
  await waitFor(() => expect(overlay.queryByRole('dialog')).toBeNull());
});

it('popover: adds a connection by key, selects it for the thread and starts its sign-in', async () => {
  let view = two;
  let choice: unknown = { kind: 'default' };
  const handlers = {
    state: () => view,
    threadChoice: () => choice,
    setThreadChoice: (input: unknown) => { choice = (input as { choice: unknown }).choice; return null; },
    add: (input: unknown) => {
      const { name } = input as { name: string };
      view = stateOf({ connections: [...two.connections, connection('connection-3', name, { status: 'signed-out' })] });
      return { ok: true, id: 'connection-3' };
    },
    signIn: () => null,
  };
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: handlers });
  act(() => toggle('t-add', 'keyboard'));
  const dialog = await overlay.findByRole('dialog', { name: 'Executor connection' });
  await overlay.findByRole('button', { name: /Add connection/ });
  fireEvent.keyDown(dialog, { key: 'a' });
  const url = await overlay.findByRole('textbox', { name: 'Connection URL' });
  expect(document.activeElement).toBe(url);
  fireEvent.change(url, { target: { value: 'https://mcp.executor.sh/mcp?connection=c_3' } });
  fireEvent.submit(overlay.getByRole('form', { name: 'Add connection' }));
  await waitFor(() => expect(overlay.rpcCalls.map(c => c.method)).toContain('signIn'));
  expect(overlay.rpcCalls.find(c => c.method === 'add')?.input).toEqual({ name: 'Connection 3', url: 'https://mcp.executor.sh/mcp?connection=c_3' });
  expect(choice).toEqual({ kind: 'connection', id: 'connection-3' });
  expect(overlay.rpcCalls.find(c => c.method === 'signIn')?.input).toEqual({ id: 'connection-3', method: 'browser' });
  await waitFor(() => expect(overlay.queryByRole('form', { name: 'Add connection' })).toBeNull());
});

it('popover: pasting an MCP URL opens the add form with it filled in', async () => {
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: { state: () => two, threadChoice: () => ({ kind: 'default' }) } });
  act(() => toggle('t-paste', 'keyboard'));
  const dialog = await overlay.findByRole('dialog', { name: 'Executor connection' });
  fireEvent.paste(dialog, { clipboardData: { getData: () => ' https://mcp.executor.sh/mcp?connection=c_9 ' } });
  const url = await overlay.findByRole('textbox', { name: 'Connection URL' });
  expect((url as HTMLInputElement).value).toBe('https://mcp.executor.sh/mcp?connection=c_9');
  expect(document.activeElement).toBe(overlay.getByRole('textbox', { name: 'Connection name' }));
});

it('popover: shows the add form when there are no connections and keeps it open on a refused URL', async () => {
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: { state: () => stateOf({}), add: () => ({ ok: false, message: 'That is not an Executor MCP URL. It ends in /mcp.' }) },
  });
  act(() => toggle(null, 'pointer'));
  const url = await overlay.findByRole('textbox', { name: 'Connection URL' });
  fireEvent.change(url, { target: { value: 'https://example.com' } });
  fireEvent.submit(overlay.getByRole('form', { name: 'Add connection' }));
  expect((await overlay.findByRole('alert')).textContent).toBe('That is not an Executor MCP URL. It ends in /mcp.');
  expect(overlay.rpcCalls.find(c => c.method === 'add')?.input).toEqual({ name: 'Connection 1', url: 'https://example.com' });
  expect(overlay.getByRole('form', { name: 'Add connection' })).toBeTruthy();
});

it('popover: a failed save puts the chip back on the saved connection', async () => {
  const handlers = {
    state: () => two,
    threadChoice: () => ({ kind: 'default' }),
    setThreadChoice: () => { throw new Error('Could not save the choice.'); },
  };
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: handlers });
  const chip = renderSlot(app.threadHeaderActions[0]!, { threadId: 't-fail', isCompactViewport: false } as never, { rpc: handlers });
  await chip.findByRole('button', { name: 'Executor: Coding (default)' });
  act(() => toggle('t-fail', 'keyboard'));
  fireEvent.keyDown(await overlay.findByRole('dialog'), { key: 'o' });
  expect((await overlay.findByRole('alert')).textContent).toBe('Could not turn Executor off. Could not save the choice.');
  expect(await chip.findByRole('button', { name: /^Executor: Coding \(default\)\. Could not turn Executor off\./ })).toBeTruthy();
  expect(overlay.getByRole('button', { name: /Default/ }).getAttribute('aria-pressed')).toBe('true');
  // The rows are free again, so the user can try another pick at once.
  fireEvent.keyDown(overlay.getByRole('dialog'), { key: '1' });
  await waitFor(() => expect(overlay.rpcCalls.filter(c => c.method === 'setThreadChoice')).toHaveLength(2));
});

it('popover: one pick at a time while the save is in flight', async () => {
  let finish: (value: null) => void = () => {};
  const handlers = {
    state: () => two,
    threadChoice: () => ({ kind: 'default' }),
    setThreadChoice: () => new Promise<null>(resolve => { finish = resolve; }),
  };
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: handlers });
  act(() => toggle('t-pending', 'keyboard'));
  const dialog = await overlay.findByRole('dialog');
  await overlay.findByRole('button', { name: /Off/ });
  fireEvent.keyDown(dialog, { key: 'o' });
  fireEvent.keyDown(dialog, { key: 'o' });
  fireEvent.keyDown(dialog, { key: '1' });
  await waitFor(() => expect(overlay.getByRole('button', { name: /Off/ }).getAttribute('aria-busy')).toBe('true'));
  expect(overlay.rpcCalls.filter(c => c.method === 'setThreadChoice')).toHaveLength(1);
  await act(async () => finish(null));
  await waitFor(() => expect(overlay.queryByRole('dialog')).toBeNull());
});

it('popover: a sign-in failure after adding stays on screen', async () => {
  let view = two;
  const handlers = {
    state: () => view,
    threadChoice: () => ({ kind: 'default' }),
    setThreadChoice: () => null,
    add: () => {
      view = stateOf({ connections: [...two.connections, connection('connection-3', 'Connection 3', { status: 'signed-out' })] });
      return { ok: true, id: 'connection-3' };
    },
    signIn: () => { throw new Error('Executor sign-in is unavailable.'); },
  };
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: handlers });
  act(() => toggle('t-add-fail', 'keyboard'));
  const dialog = await overlay.findByRole('dialog');
  await overlay.findByRole('button', { name: /Add connection/ });
  fireEvent.keyDown(dialog, { key: 'a' });
  fireEvent.change(await overlay.findByRole('textbox', { name: 'Connection URL' }), { target: { value: 'https://mcp.executor.sh/mcp?connection=c_3' } });
  fireEvent.submit(overlay.getByRole('form', { name: 'Add connection' }));
  expect((await overlay.findByRole('alert')).textContent).toBe('The connection was added, but its sign-in did not start. Executor sign-in is unavailable.');
});

it('popover: connections past the ninth are rows without a key', async () => {
  const eleven = stateOf({ connections: Array.from({ length: 11 }, (_, i) => connection(`c${i + 1}`, `Conn ${i + 1}`, { isDefault: i === 0 })) });
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: { state: () => eleven, threadChoice: () => ({ kind: 'default' }) } });
  act(() => toggle('t-eleven', 'keyboard'));
  const eleventh = await overlay.findByRole('button', { name: /Conn 11/ });
  expect(eleventh.querySelector('kbd')).toBeNull();
  expect(overlay.getByRole('button', { name: /Conn 9/ }).querySelector('kbd')?.textContent).toBe('9');
});

it('settings: a row waits for its request and shows its failure in the row', async () => {
  let finish: (cause: Error) => void = () => {};
  const slot = renderSlot(app.settingsSections[0]!, {}, {
    rpc: { state: () => two, signIn: () => new Promise((_, reject) => { finish = reject; }) },
  });
  const signIn = await slot.findByRole('button', { name: 'Sign in' });
  fireEvent.click(signIn);
  fireEvent.click(signIn);
  expect(slot.rpcCalls.filter(c => c.method === 'signIn')).toHaveLength(1);
  expect(signIn.getAttribute('aria-disabled')).toBe('true');
  await act(async () => finish(new Error('Executor sign-in is unavailable.')));
  const alert = await slot.findByRole('alert');
  expect(alert.textContent).toBe('Executor sign-in is unavailable.');
  expect(alert.closest('li')?.textContent).toContain('Ops');
  expect(signIn.hasAttribute('aria-disabled')).toBe(false);
});

it('popover: a choice read that returns after a pick does not undo it', async () => {
  let answer: (choice: unknown) => void = () => {};
  const handlers = {
    state: () => two,
    threadChoice: () => new Promise(resolve => { answer = resolve; }),
    setThreadChoice: () => null,
  };
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: handlers });
  act(() => toggle('t-stale', 'keyboard'));
  const dialog = await overlay.findByRole('dialog');
  await overlay.findByRole('button', { name: /Off/ });
  fireEvent.keyDown(dialog, { key: 'o' });
  await waitFor(() => expect(overlay.queryByRole('dialog')).toBeNull());
  await act(async () => answer({ kind: 'default' }));
  act(() => toggle('t-stale', 'keyboard'));
  await waitFor(() => expect(overlay.getByRole('button', { name: /Off/ }).getAttribute('aria-pressed')).toBe('true'));
});

it('popover: a save that fails after the popover closed marks the chip and explains on reopen', async () => {
  let fail: (cause: Error) => void = () => {};
  const handlers = {
    state: () => two,
    threadChoice: () => ({ kind: 'default' }),
    setThreadChoice: () => new Promise((_, reject) => { fail = reject; }),
  };
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: handlers });
  const chip = renderSlot(app.threadHeaderActions[0]!, { threadId: 't-late', isCompactViewport: false } as never, { rpc: handlers });
  await chip.findByRole('button', { name: 'Executor: Coding (default)' });
  act(() => toggle('t-late', 'keyboard'));
  await overlay.findByRole('button', { name: /Off/ });
  fireEvent.keyDown(overlay.getByRole('dialog'), { key: 'o' });
  act(() => close());
  await act(async () => fail(new Error('Could not save the choice.')));
  expect(await chip.findByRole('button', { name: 'Executor: Coding (default). Could not turn Executor off. Could not save the choice.' })).toBeTruthy();
  act(() => toggle('t-late', 'keyboard'));
  expect((await overlay.findByRole('alert')).textContent).toBe('Could not turn Executor off. Could not save the choice.');
});

it('popover: a save that finishes after the popover closed leaves a reopened popover open', async () => {
  let finish: (value: null) => void = () => {};
  const handlers = {
    state: () => two,
    threadChoice: () => ({ kind: 'default' }),
    setThreadChoice: () => new Promise<null>(resolve => { finish = resolve; }),
  };
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: handlers });
  act(() => toggle('t-reopen', 'keyboard'));
  await overlay.findByRole('button', { name: /Off/ });
  fireEvent.keyDown(overlay.getByRole('dialog'), { key: 'o' });
  act(() => close());
  act(() => toggle('t-reopen', 'keyboard'));
  await overlay.findByRole('dialog');
  await act(async () => finish(null));
  expect(overlay.queryByRole('dialog')).toBeTruthy();
});

it('popover: Cancel sends one request while it waits and keeps focus', async () => {
  const pending = stateOf({
    connections: [connection('coding', 'Coding', { status: 'signing-in', isDefault: true })],
    signIns: [{ kind: 'browser', id: 'coding', url: 'https://app.executor.sh/sign-in', expiresAt: Date.now() + 600_000, redirectMode: 'loopback' }],
  });
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: { state: () => pending, threadChoice: () => ({ kind: 'default' }), cancelSignIn: () => new Promise(() => {}) },
  });
  act(() => toggle('t-cancel', 'keyboard'));
  const cancel = await overlay.findByRole('button', { name: 'Cancel' });
  cancel.focus();
  fireEvent.click(cancel);
  fireEvent.click(cancel);
  expect(overlay.rpcCalls.filter(c => c.method === 'cancelSignIn')).toHaveLength(1);
  expect(cancel.getAttribute('aria-disabled')).toBe('true');
  expect(document.activeElement).toBe(cancel);
});

it('settings: adds a connection with no name as the next numbered one', async () => {
  const slot = renderSlot(app.settingsSections[0]!, {}, {
    rpc: { state: () => two, add: () => ({ ok: true, id: 'connection-3' }), signIn: () => null },
  });
  fireEvent.change(await slot.findByRole('textbox', { name: 'Connection URL' }), { target: { value: 'https://mcp.executor.sh/mcp?connection=c_3' } });
  fireEvent.click(slot.getByRole('button', { name: 'Add and sign in' }));
  await waitFor(() => expect(slot.rpcCalls.find(c => c.method === 'add')?.input).toEqual({ name: 'Connection 3', url: 'https://mcp.executor.sh/mcp?connection=c_3' }));
});

it('chip: shows Off in a narrow header', async () => {
  const handlers = { state: () => two, threadChoice: () => ({ kind: 'off' }) };
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: handlers });
  const chip = renderSlot(app.threadHeaderActions[0]!, { threadId: 't-narrow-off', isCompactViewport: true } as never, { rpc: handlers });
  expect((await chip.findByRole('button', { name: 'Executor is off for this thread' })).textContent).toContain('Off');
  overlay.unmount();
});

it('popover: a save that fails after the popover is reopened still explains why', async () => {
  let fail: (cause: Error) => void = () => {};
  const handlers = {
    state: () => two,
    threadChoice: () => ({ kind: 'default' }),
    setThreadChoice: () => new Promise((_, reject) => { fail = reject; }),
  };
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: handlers });
  const chip = renderSlot(app.threadHeaderActions[0]!, { threadId: 't-late-reopen', isCompactViewport: false } as never, { rpc: handlers });
  await chip.findByRole('button', { name: 'Executor: Coding (default)' });
  act(() => toggle('t-late-reopen', 'keyboard'));
  await overlay.findByRole('button', { name: /Off/ });
  fireEvent.keyDown(overlay.getByRole('dialog'), { key: 'o' });
  act(() => close());
  // The reopen reads the choice while the save is still in flight; that read must not hide the pick.
  act(() => toggle('t-late-reopen', 'keyboard'));
  await waitFor(() => expect(overlay.rpcCalls.filter(c => c.method === 'threadChoice').length).toBeGreaterThan(1));
  await chip.findByRole('button', { name: 'Executor is off for this thread' });
  await act(async () => fail(new Error('Could not save the choice.')));
  expect((await overlay.findByRole('alert')).textContent).toBe('Could not turn Executor off. Could not save the choice.');
  const marked = await chip.findByRole('button', { name: 'Executor: Coding (default). Could not turn Executor off. Could not save the choice.' });
  expect(marked.dataset['tone']).toBe('warn');
});

it('popover: the save after an add holds the rows, so a key press sends no second save', async () => {
  let view = two;
  let finish: (value: null) => void = () => {};
  const handlers = {
    state: () => view,
    threadChoice: () => ({ kind: 'default' }),
    setThreadChoice: () => new Promise<null>(resolve => { finish = resolve; }),
    add: () => {
      view = stateOf({ connections: [...two.connections, connection('connection-3', 'Connection 3', { status: 'signed-out' })] });
      return { ok: true, id: 'connection-3' };
    },
    signIn: () => null,
  };
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: handlers });
  act(() => toggle('t-add-hold', 'keyboard'));
  const dialog = await overlay.findByRole('dialog');
  await overlay.findByRole('button', { name: /Add connection/ });
  fireEvent.keyDown(dialog, { key: 'a' });
  fireEvent.change(await overlay.findByRole('textbox', { name: 'Connection URL' }), { target: { value: 'https://mcp.executor.sh/mcp?connection=c_3' } });
  fireEvent.submit(overlay.getByRole('form', { name: 'Add connection' }));
  await waitFor(() => expect(overlay.rpcCalls.some(c => c.method === 'setThreadChoice')).toBe(true));
  await waitFor(() => expect(overlay.getByRole('button', { name: /Coding/, pressed: false }).getAttribute('aria-disabled')).toBe('true'));
  fireEvent.keyDown(dialog, { key: '1' });
  expect(overlay.rpcCalls.filter(c => c.method === 'setThreadChoice')).toHaveLength(1);
  await act(async () => finish(null));
  await waitFor(() => expect(overlay.rpcCalls.find(c => c.method === 'signIn')?.input).toEqual({ id: 'connection-3', method: 'browser' }));
});

it('popover: a failed switch after an add says how to finish', async () => {
  let view = two;
  const handlers = {
    state: () => view,
    threadChoice: () => ({ kind: 'default' }),
    setThreadChoice: () => { throw new Error('Could not save the choice.'); },
    add: () => {
      view = stateOf({ connections: [...two.connections, connection('connection-3', 'Connection 3', { status: 'signed-out' })] });
      return { ok: true, id: 'connection-3' };
    },
  };
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: handlers });
  act(() => toggle('t-add-switch-fail', 'keyboard'));
  const dialog = await overlay.findByRole('dialog');
  await overlay.findByRole('button', { name: /Add connection/ });
  fireEvent.keyDown(dialog, { key: 'a' });
  fireEvent.change(await overlay.findByRole('textbox', { name: 'Connection URL' }), { target: { value: 'https://mcp.executor.sh/mcp?connection=c_3' } });
  fireEvent.submit(overlay.getByRole('form', { name: 'Add connection' }));
  await waitFor(() => expect(overlay.getAllByRole('alert').map(a => a.textContent))
    .toEqual(['Connection 3 was added, but this thread could not switch to it. Could not save the choice. Pick it to try again.']));
  expect(overlay.rpcCalls.some(c => c.method === 'signIn')).toBe(false);
});

it('popover: Escape leaves the add form and keeps the popover open', async () => {
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: { state: () => two, threadChoice: () => ({ kind: 'default' }) } });
  act(() => toggle('t-add-escape', 'keyboard'));
  const dialog = await overlay.findByRole('dialog');
  await overlay.findByRole('button', { name: /Add connection/ });
  fireEvent.keyDown(dialog, { key: 'a' });
  await overlay.findByRole('form', { name: 'Add connection' });
  fireEvent(dialog, new Event('cancel', { cancelable: true }));
  await waitFor(() => expect(overlay.queryByRole('form', { name: 'Add connection' })).toBeNull());
  expect(overlay.getByRole('dialog')).toBeTruthy();
  expect((document.activeElement as HTMLElement).dataset['row']).toBe('default');
  fireEvent(dialog, new Event('cancel', { cancelable: true }));
  await waitFor(() => expect(overlay.queryByRole('dialog')).toBeNull());
});

it('popover: an error on a signed-in connection is marked like one on a signed-out connection', async () => {
  const errors = stateOf({ connections: two.connections, errors: { coding: 'Executor returned 503.', ops: 'Executor returned 401.' } });
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: { state: () => errors, threadChoice: () => ({ kind: 'default' }) } });
  act(() => toggle('t-errors', 'keyboard'));
  const coding = await overlay.findByRole('button', { name: /^1 Coding/ });
  expect(coding.querySelector('.ex-row-aside')?.hasAttribute('data-warn')).toBe(true);
  expect(overlay.getByRole('button', { name: /^2 Ops/ }).querySelector('.ex-row-aside')?.hasAttribute('data-warn')).toBe(true);
});

it('settings: Add and sign in waits with aria-disabled and sends one add', async () => {
  let finish: (value: { ok: true; id: string }) => void = () => {};
  const slot = renderSlot(app.settingsSections[0]!, {}, {
    rpc: { state: () => two, add: () => new Promise(resolve => { finish = resolve; }), signIn: () => null },
  });
  fireEvent.change(await slot.findByRole('textbox', { name: 'Connection URL' }), { target: { value: 'https://mcp.executor.sh/mcp?connection=c_4' } });
  const submit = slot.getByRole('button', { name: 'Add and sign in' });
  submit.focus();
  fireEvent.click(submit);
  fireEvent.click(submit);
  expect(slot.rpcCalls.filter(c => c.method === 'add')).toHaveLength(1);
  expect(submit.hasAttribute('disabled')).toBe(false);
  expect(submit.getAttribute('aria-disabled')).toBe('true');
  expect(document.activeElement).toBe(submit);
  await act(async () => finish({ ok: true, id: 'connection-3' }));
  await waitFor(() => expect(slot.rpcCalls.some(c => c.method === 'signIn')).toBe(true));
});

it('settings: after a row action and the refresh, focus stays at that row', async () => {
  let view = two;
  const slot = renderSlot(app.settingsSections[0]!, {}, {
    rpc: {
      state: () => view,
      signOut: () => { view = stateOf({ connections: [connection('coding', 'Coding', { isDefault: true, status: 'signed-out' }), two.connections[1]!] }); return null; },
      remove: () => { view = stateOf({ connections: [two.connections[1]!] }); return null; },
    },
  });
  const signOut = await slot.findByRole('button', { name: 'Sign out' });
  signOut.focus();
  fireEvent.click(signOut);
  await waitFor(() => expect(slot.rpcCalls.some(c => c.method === 'signOut')).toBe(true));
  await slot.emitRealtime('state', null);
  await waitFor(() => expect(document.activeElement?.textContent).toBe('Sign in'));
  expect(document.activeElement?.closest('li')?.textContent).toContain('Coding');
  const remove = slot.getAllByRole('button', { name: 'Remove' })[0]!;
  remove.focus();
  fireEvent.click(remove);
  fireEvent.click(remove);
  await waitFor(() => expect(slot.rpcCalls.some(c => c.method === 'remove')).toBe(true));
  await slot.emitRealtime('state', null);
  await waitFor(() => expect(document.activeElement?.closest('li')?.textContent).toContain('Ops'));
});

it('popover: a popover reopened during a save waits for it, and a failure falls back to the saved choice', async () => {
  let fail: (cause: Error) => void = () => {};
  const handlers = {
    state: () => two,
    threadChoice: () => ({ kind: 'default' }),
    setThreadChoice: () => new Promise((_, reject) => { fail = reject; }),
  };
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: handlers });
  const chip = renderSlot(app.threadHeaderActions[0]!, { threadId: 't-reopen-wait', isCompactViewport: false } as never, { rpc: handlers });
  await chip.findByRole('button', { name: 'Executor: Coding (default)' });
  act(() => toggle('t-reopen-wait', 'keyboard'));
  await overlay.findByRole('button', { name: /Off/ });
  fireEvent.keyDown(overlay.getByRole('dialog'), { key: 'o' });
  act(() => close());
  act(() => toggle('t-reopen-wait', 'keyboard'));
  const off = await overlay.findByRole('button', { name: /Off/ });
  expect(off.getAttribute('aria-busy')).toBe('true');
  expect(off.textContent).toContain('saving…');
  fireEvent.keyDown(overlay.getByRole('dialog'), { key: '1' });
  expect(overlay.rpcCalls.filter(c => c.method === 'setThreadChoice')).toHaveLength(1);
  await act(async () => fail(new Error('Could not save the choice.')));
  await chip.findByRole('button', { name: /^Executor: Coding \(default\)\. Could not turn Executor off\./ });
  expect(overlay.getByRole('button', { name: /Off/ }).getAttribute('aria-busy')).toBeNull();
});

it('popover: a failed save made before the first read reads the saved choice again', async () => {
  let answer: (choice: { kind: 'off' }) => void = () => {};
  let reads = 0;
  const handlers = {
    state: () => two,
    threadChoice: () => (++reads === 1 ? new Promise(resolve => { answer = resolve; }) : { kind: 'off' }),
    setThreadChoice: () => { throw new Error('Could not save the choice.'); },
  };
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: handlers });
  act(() => toggle('t-first-read', 'keyboard'));
  await overlay.findByRole('button', { name: /Ops/ });
  fireEvent.keyDown(overlay.getByRole('dialog'), { key: '2' });
  await act(async () => answer({ kind: 'off' }));
  await waitFor(() => expect(overlay.getByRole('button', { name: /Off/ }).getAttribute('aria-pressed')).toBe('true'));
});

it('popover: closing another thread\'s popover keeps a chip\'s failure mark', async () => {
  let fail: (cause: Error) => void = () => {};
  const handlers = {
    state: () => two,
    threadChoice: () => ({ kind: 'default' }),
    setThreadChoice: () => new Promise((_, reject) => { fail = reject; }),
  };
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: handlers });
  const chip = renderSlot(app.threadHeaderActions[0]!, { threadId: 't-mark-a', isCompactViewport: false } as never, { rpc: handlers });
  await chip.findByRole('button', { name: 'Executor: Coding (default)' });
  act(() => toggle('t-mark-a', 'keyboard'));
  await overlay.findByRole('button', { name: /Off/ });
  fireEvent.keyDown(overlay.getByRole('dialog'), { key: 'o' });
  act(() => close());
  await act(async () => fail(new Error('Could not save the choice.')));
  await chip.findByRole('button', { name: /Could not turn Executor off/ });
  act(() => toggle('t-mark-b', 'keyboard'));
  await overlay.findByRole('dialog');
  act(() => close());
  expect(chip.getByRole('button', { name: /Could not turn Executor off/ })).toBeTruthy();
});

it('popover: while an add runs, rows wait and Escape keeps the form, which shows the failure', async () => {
  let fail: (cause: Error) => void = () => {};
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: { state: () => two, threadChoice: () => ({ kind: 'default' }), add: () => new Promise((_, reject) => { fail = reject; }) },
  });
  act(() => toggle('t-add-wait', 'keyboard'));
  const dialog = await overlay.findByRole('dialog');
  await overlay.findByRole('button', { name: /Add connection/ });
  fireEvent.keyDown(dialog, { key: 'a' });
  fireEvent.change(await overlay.findByRole('textbox', { name: 'Connection URL' }), { target: { value: 'https://mcp.executor.sh/mcp?connection=c_3' } });
  fireEvent.submit(overlay.getByRole('form', { name: 'Add connection' }));
  await overlay.findByRole('button', { name: 'Adding…' });
  expect(overlay.getByRole('button', { name: /Ops/ }).getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(overlay.getByRole('button', { name: /Ops/ }));
  fireEvent.keyDown(dialog, { key: '1' });
  fireEvent(dialog, new Event('cancel', { cancelable: true }));
  expect(overlay.getByRole('form', { name: 'Add connection' })).toBeTruthy();
  expect(overlay.rpcCalls.some(c => c.method === 'setThreadChoice')).toBe(false);
  await act(async () => fail(new Error('Executor refused the connection.')));
  expect((await overlay.findByRole('alert')).textContent).toBe('Executor refused the connection.');
});

it('popover: after an add, says what it is doing while the new connection is not yet listed', async () => {
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: { state: () => two, threadChoice: () => ({ kind: 'default' }), add: () => ({ ok: true, id: 'connection-3' }), setThreadChoice: () => null, signIn: () => new Promise(() => {}) },
  });
  act(() => toggle('t-add-status', 'keyboard'));
  const dialog = await overlay.findByRole('dialog');
  await overlay.findByRole('button', { name: /Add connection/ });
  fireEvent.keyDown(dialog, { key: 'a' });
  fireEvent.change(await overlay.findByRole('textbox', { name: 'Connection URL' }), { target: { value: 'https://mcp.executor.sh/mcp?connection=c_3' } });
  fireEvent.change(overlay.getByRole('textbox', { name: 'Connection name' }), { target: { value: 'Atlas' } });
  fireEvent.submit(overlay.getByRole('form', { name: 'Add connection' }));
  expect((await overlay.findByRole('status')).textContent).toBe('Switching to Atlas and starting its sign-in…');
});

it('popover: a signed-out connection with an error keeps its sign-in hint; a signed-in one says error', async () => {
  const errors = stateOf({ connections: two.connections, errors: { coding: 'Executor returned 503.', ops: 'Executor returned 401.' } });
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: { state: () => errors, threadChoice: () => ({ kind: 'default' }) } });
  act(() => toggle('t-error-hint', 'keyboard'));
  const coding = (await overlay.findByRole('button', { name: /^1 Coding/ })).querySelector('.ex-row-aside');
  const ops = overlay.getByRole('button', { name: /^2 Ops/ }).querySelector('.ex-row-aside');
  expect([coding?.textContent, coding?.hasAttribute('data-error')]).toEqual(['error', true]);
  expect([ops?.textContent, ops?.hasAttribute('data-error')]).toEqual(['sign in', false]);
});

it('chip: says signing in, not signed out, while a sign-in waits', async () => {
  const waiting = stateOf({ connections: [connection('coding', 'Coding', { isDefault: true, status: 'signing-in' })] });
  const handlers = { state: () => waiting, threadChoice: () => ({ kind: 'default' }) };
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: handlers });
  const chip = renderSlot(app.threadHeaderActions[0]!, { threadId: 't-signing', isCompactViewport: false } as never, { rpc: handlers });
  expect(await chip.findByRole('button', { name: 'Executor: Coding (default), signing in' })).toBeTruthy();
  overlay.unmount();
});

it('settings: a failed sign-in after an add says the add worked; an add failure clears on edit', async () => {
  let failAdd = false;
  const slot = renderSlot(app.settingsSections[0]!, {}, {
    rpc: {
      state: () => two,
      add: () => { if (failAdd) throw new Error('Executor is not reachable.'); return { ok: true, id: 'connection-3' }; },
      signIn: () => { throw new Error('Executor sign-in is unavailable.'); },
    },
  });
  const urlBox = await slot.findByRole('textbox', { name: 'Connection URL' });
  fireEvent.change(urlBox, { target: { value: 'https://mcp.executor.sh/mcp?connection=c_3' } });
  fireEvent.click(slot.getByRole('button', { name: 'Add and sign in' }));
  expect((await slot.findByRole('alert')).textContent)
    .toBe('Connection 3 was added, but its sign-in did not start. Executor sign-in is unavailable. Use Sign in on its row.');
  failAdd = true;
  fireEvent.change(urlBox, { target: { value: 'https://mcp.executor.sh/mcp?connection=c_4' } });
  fireEvent.click(slot.getByRole('button', { name: 'Add and sign in' }));
  expect((await slot.findByRole('alert')).textContent).toBe('Executor is not reachable.');
  fireEvent.change(urlBox, { target: { value: 'https://mcp.executor.sh/mcp?connection=c_5' } });
  expect(slot.queryByRole('alert')).toBeNull();
});

it('popover: while an add runs, a click outside keeps the popover and the form shows the failure', async () => {
  let fail: (cause: Error) => void = () => {};
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: { state: () => two, threadChoice: () => ({ kind: 'default' }), add: () => new Promise((_, reject) => { fail = reject; }) },
  });
  act(() => toggle('t-add-outside', 'keyboard'));
  const dialog = await overlay.findByRole('dialog');
  await overlay.findByRole('button', { name: /Add connection/ });
  fireEvent.keyDown(dialog, { key: 'a' });
  const url = await overlay.findByRole('textbox', { name: 'Connection URL' });
  fireEvent.change(url, { target: { value: 'https://mcp.executor.sh/mcp?connection=c_3' } });
  fireEvent.submit(overlay.getByRole('form', { name: 'Add connection' }));
  await overlay.findByRole('button', { name: 'Adding…' });
  expect((url as HTMLInputElement).readOnly).toBe(true);
  expect(dialog.textContent).not.toContain('esc close');
  // jsdom has no PointerEvent; a MouseEvent of the same type carries the coordinates.
  dialog.getBoundingClientRect = () => DOMRect.fromRect({ x: 180, y: 48, width: 320, height: 200 });
  const clickOutside = () => {
    fireEvent(dialog, new MouseEvent('pointerdown', { bubbles: true, clientX: 10, clientY: 10 }));
    fireEvent.click(dialog, { clientX: 10, clientY: 10 });
  };
  clickOutside();
  expect(overlay.queryByRole('dialog')).toBeTruthy();
  await act(async () => fail(new Error('Executor refused the connection.')));
  expect((await overlay.findByRole('alert')).textContent).toBe('Executor refused the connection.');
  expect((url as HTMLInputElement).readOnly).toBe(false);
  clickOutside();
  await waitFor(() => expect(overlay.queryByRole('dialog')).toBeNull());
});

it('popover: a paste while an add runs keeps the running form, so one add is sent', async () => {
  let finish: (result: { ok: false; message: string }) => void = () => {};
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: { state: () => two, threadChoice: () => ({ kind: 'default' }), add: () => new Promise(resolve => { finish = resolve; }) },
  });
  act(() => toggle('t-add-paste', 'keyboard'));
  const dialog = await overlay.findByRole('dialog');
  await overlay.findByRole('button', { name: /Add connection/ });
  fireEvent.keyDown(dialog, { key: 'a' });
  fireEvent.change(await overlay.findByRole('textbox', { name: 'Connection URL' }), { target: { value: 'https://mcp.executor.sh/mcp?connection=c_3' } });
  fireEvent.submit(overlay.getByRole('form', { name: 'Add connection' }));
  const adding = await overlay.findByRole('button', { name: 'Adding…' });
  fireEvent.paste(adding, { clipboardData: { getData: () => 'https://mcp.executor.sh/mcp?connection=c_other' } });
  expect((overlay.getByRole('textbox', { name: 'Connection URL' }) as HTMLInputElement).value).toBe('https://mcp.executor.sh/mcp?connection=c_3');
  fireEvent.submit(overlay.getByRole('form', { name: 'Add connection' }));
  await act(async () => finish({ ok: false, message: 'That connection is already added.' }));
  expect((await overlay.findByRole('alert')).textContent).toBe('That connection is already added.');
  expect(overlay.rpcCalls.filter(c => c.method === 'add')).toHaveLength(1);
});

it('popover: a paste while a pick saves does not open the add form', async () => {
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: { state: () => two, threadChoice: () => ({ kind: 'default' }), setThreadChoice: () => new Promise(() => {}) },
  });
  act(() => toggle('t-pick-paste', 'keyboard'));
  const dialog = await overlay.findByRole('dialog');
  await overlay.findByRole('button', { name: /Off/ });
  fireEvent.keyDown(dialog, { key: 'o' });
  fireEvent.paste(dialog, { clipboardData: { getData: () => 'https://mcp.executor.sh/mcp?connection=c_9' } });
  expect(overlay.queryByRole('form', { name: 'Add connection' })).toBeNull();
});

it('popover: a failed save falls back to the last connection saved, not the default', async () => {
  let reads = 0;
  let saves = 0;
  // Only the first read answers, so the fallback must come from the save the client saw succeed.
  const handlers = {
    state: () => two,
    threadChoice: () => (++reads === 1 ? { kind: 'default' } : new Promise(() => {})),
    setThreadChoice: () => { if (++saves > 1) throw new Error('Could not save the choice.'); return null; },
  };
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: handlers });
  const chip = renderSlot(app.threadHeaderActions[0]!, { threadId: 't-fallback', isCompactViewport: false } as never, { rpc: handlers });
  await chip.findByRole('button', { name: 'Executor: Coding (default)' });
  act(() => toggle('t-fallback', 'keyboard'));
  fireEvent.keyDown(await overlay.findByRole('dialog'), { key: 'o' });
  await chip.findByRole('button', { name: 'Executor is off for this thread' });
  act(() => toggle('t-fallback', 'keyboard'));
  fireEvent.keyDown(await overlay.findByRole('dialog'), { key: '1' });
  expect(await chip.findByRole('button', { name: /^Executor is off for this thread\. Could not switch to Coding\./ })).toBeTruthy();
});

/** Opens the add form in an open popover, types a URL and submits it. */
async function submitAdd(surface: ReturnType<typeof renderSlot>, name = '') {
  fireEvent.keyDown(await surface.findByRole('dialog'), { key: 'a' });
  fireEvent.change(await surface.findByRole('textbox', { name: 'Connection URL' }), { target: { value: 'https://mcp.executor.sh/mcp?connection=c_3' } });
  if (name) fireEvent.change(surface.getByRole('textbox', { name: 'Connection name' }), { target: { value: name } });
  fireEvent.submit(surface.getByRole('form', { name: 'Add connection' }));
  await surface.findByRole('button', { name: 'Adding…' });
}

it('popover: an add that ends after the dialog closed natively switches nothing, so a later pick stands', async () => {
  let finish: (result: { ok: true; id: string }) => void = () => {};
  let choice: unknown = { kind: 'default' };
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      state: () => two, threadChoice: () => choice, signIn: () => null,
      setThreadChoice: (input: unknown) => { choice = (input as { choice: unknown }).choice; return null; },
      add: () => new Promise(resolve => { finish = resolve; }),
    },
  });
  act(() => toggle('t-add-native', 'keyboard'));
  await overlay.findByRole('button', { name: /Add connection/ });
  await submitAdd(overlay);
  // Chromium closes a modal dialog on a repeated Escape even when its cancel event is prevented.
  const dialog = overlay.getByRole('dialog');
  act(() => { dialog.removeAttribute('open'); fireEvent(dialog, new Event('close')); });
  await waitFor(() => expect(overlay.queryByRole('dialog')).toBeNull());
  act(() => toggle('t-add-native', 'keyboard'));
  await overlay.findByRole('button', { name: /Off/ });
  fireEvent.keyDown(overlay.getByRole('dialog'), { key: '1' });
  await waitFor(() => expect(choice).toEqual({ kind: 'connection', id: 'coding' }));
  await act(async () => finish({ ok: true, id: 'connection-3' }));
  expect(choice).toEqual({ kind: 'connection', id: 'coding' });
  expect(overlay.rpcCalls.filter(c => c.method === 'setThreadChoice')).toHaveLength(1);
  expect(overlay.rpcCalls.some(c => c.method === 'signIn')).toBe(false);
});

it('popover: an add that fails after the popover closed marks the chip and explains on reopen', async () => {
  let fail: (cause: Error) => void = () => {};
  const handlers = { state: () => two, threadChoice: () => ({ kind: 'default' }), add: () => new Promise((_, reject) => { fail = reject; }) };
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: handlers });
  const chip = renderSlot(app.threadHeaderActions[0]!, { threadId: 't-add-gone', isCompactViewport: false } as never, { rpc: handlers });
  await chip.findByRole('button', { name: 'Executor: Coding (default)' });
  act(() => toggle('t-add-gone', 'keyboard'));
  await overlay.findByRole('button', { name: /Add connection/ });
  await submitAdd(overlay, 'Atlas');
  act(() => close());
  await act(async () => fail(new Error('Executor is not reachable.')));
  expect(await chip.findByRole('button', { name: 'Executor: Coding (default). Could not add Atlas. Executor is not reachable.' })).toBeTruthy();
  act(() => toggle('t-add-gone', 'keyboard'));
  expect((await overlay.findByRole('alert')).textContent).toBe('Could not add Atlas. Executor is not reachable.');
});

it('popover: while an add runs, an enabled Close leaves, and the add then switches nothing', async () => {
  let finish: (result: { ok: true; id: string }) => void = () => {};
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: { state: () => two, threadChoice: () => ({ kind: 'default' }), setThreadChoice: () => null, signIn: () => null, add: () => new Promise(resolve => { finish = resolve; }) },
  });
  act(() => toggle('t-add-close', 'pointer'));
  await overlay.findByRole('button', { name: /Add connection/ });
  await submitAdd(overlay);
  const closeButton = overlay.getByRole('button', { name: 'Close' });
  expect(closeButton.getAttribute('aria-disabled')).toBeNull();
  fireEvent.click(closeButton);
  await waitFor(() => expect(overlay.queryByRole('dialog')).toBeNull());
  await act(async () => finish({ ok: true, id: 'connection-3' }));
  expect(overlay.rpcCalls.some(c => c.method === 'setThreadChoice' || c.method === 'signIn')).toBe(false);
});

it('draft: an add that ends after its popover closed keeps the pick made since; a failure shows beside the chip', async () => {
  let finish: (result: { ok: true; id: string }) => void = () => {};
  let fail: (cause: Error) => void = () => {};
  let adds = 0;
  const slot = draftSurface(undefined, {
    signIn: () => null,
    add: () => new Promise((resolve, reject) => { if (++adds === 1) finish = resolve; else fail = reject; }),
  });
  const chip = await slot.findByRole('button', { name: 'Executor: Coding (default)' });
  fireEvent.click(chip);
  await submitAdd(slot);
  fireEvent.click(slot.getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(slot.queryByRole('dialog')).toBeNull());
  fireEvent.click(chip);
  fireEvent.click(await slot.findByRole('button', { name: /Off.*no Executor tools/ }));
  await slot.findByRole('button', { name: 'Executor is off for this new thread' });
  await act(async () => finish({ ok: true, id: 'connection-3' }));
  expect(slot.getByRole('button', { name: 'Executor is off for this new thread' })).toBeTruthy();
  fireEvent.click(slot.getByRole('button', { name: 'Executor is off for this new thread' }));
  await submitAdd(slot, 'Atlas');
  fireEvent.click(slot.getByRole('button', { name: 'Close' }));
  await act(async () => fail(new Error('Executor is not reachable.')));
  expect((await slot.findByRole('alert')).textContent).toBe('Could not add Atlas. Executor is not reachable.');
});

it('chip: reflects live, degraded, reauth and unreachable health states', async () => {
  let view = stateOf({
    connections: [connection('cf', 'Cloudflare', {
      isDefault: true,
      health: { state: 'ok', checkedAt: Date.now(), message: null, apps: [{ app: 'Cloudflare MCP', account: 'Read only', ok: true, reason: null }], toolCount: 42 },
    })],
  });
  const handlers = { state: () => view, threadChoice: () => ({ kind: 'default' }) };
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: handlers });
  const chip = renderSlot(app.threadHeaderActions[0]!, { threadId: 't-health', isCompactViewport: false } as never, { rpc: handlers });
  const liveBtn = await chip.findByRole('button', { name: 'Executor: Cloudflare (default)' });
  expect(liveBtn.querySelector('.bbp-chip-dot')?.getAttribute('data-tone')).toBe('ok');
  expect(liveBtn.dataset['tone']).toBeUndefined();

  view = stateOf({
    connections: [connection('cf', 'Cloudflare', {
      isDefault: true,
      status: 'signed-out',
      health: { state: 'reauth', checkedAt: Date.now(), message: 'Executor rejected this sign-in.', apps: [], toolCount: null },
    })],
    errors: { cf: 'Executor rejected this sign-in.' },
  });
  await overlay.emitRealtime('state', null);
  const reauthBtn = await chip.findByRole('button', { name: 'Executor: Cloudflare (default), sign-in rejected' });
  expect(reauthBtn.dataset['tone']).toBe('danger');
  expect(reauthBtn.querySelector('.bbp-chip-dot')?.getAttribute('data-tone')).toBe('danger');

  view = stateOf({
    connections: [connection('cf', 'Cloudflare', {
      isDefault: true,
      status: 'signed-in',
      health: { state: 'degraded', checkedAt: Date.now(), message: '1 app needs attention.', apps: [{ app: 'Notion', account: null, ok: false, reason: 'Reconnect' }], toolCount: 12 },
    })],
  });
  await overlay.emitRealtime('state', null);
  const degradedBtn = await chip.findByRole('button', { name: 'Executor: Cloudflare (default), app needs auth' });
  expect(degradedBtn.dataset['tone']).toBe('warn');
  expect(degradedBtn.querySelector('.bbp-chip-dot')?.getAttribute('data-tone')).toBe('warn');
  overlay.unmount();
});

it('popover: inspector tray shows discovered apps, inline Sign in on reauth, Retry on offline and Check all', async () => {
  const rich = stateOf({
    connections: [
      connection('northwind', 'Northwind', {
        isDefault: true,
        host: 'northwind.example.com',
        webUrl: 'https://northwind.example.com',
        health: {
          state: 'ok',
          checkedAt: Date.now(),
          message: null,
          apps: [{ app: 'GitHub', account: 'alice', ok: true, reason: null }],
          toolCount: 142,
        },
      }),
      connection('cf', 'Cloudflare', {
        status: 'signed-out',
        health: { state: 'reauth', checkedAt: Date.now(), message: 'Executor rejected this sign-in.', apps: [], toolCount: null },
      }),
      connection('staging', 'Staging', {
        host: 'northwind.example.com',
        health: { state: 'unreachable', checkedAt: Date.now(), message: 'Could not reach host.', apps: [], toolCount: null },
      }),
    ],
    errors: { cf: 'Executor rejected this sign-in.' },
  });
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      state: () => rich,
      threadChoice: () => ({ kind: 'connection', id: 'northwind' }),
      checkAll: () => null,
      check: () => null,
      signIn: () => null,
    },
  });
  act(() => toggle('t-inspect', 'keyboard'));
  expect(await overlay.findByText('GitHub')).toBeTruthy();
  expect(overlay.getByText(/alice/)).toBeTruthy();
  expect(overlay.getByRole('button', { name: /^1 Northwind/ }).querySelector('.ex-row-aside')?.textContent).toBe('1 app ✓');

  fireEvent.click(overlay.getByRole('button', { name: 'Check all' }));
  await waitFor(() => expect(overlay.rpcCalls.some(c => c.method === 'checkAll' && (c.input as { force: boolean }).force)).toBe(true));

  // Focus reauth row to inspect and use inline Sign in.
  fireEvent.focus(overlay.getByRole('button', { name: /^2 Cloudflare/ }));
  expect(await overlay.findByText('Sign-in needs renewal')).toBeTruthy();
  fireEvent.click(overlay.getByRole('button', { name: 'Sign in' }));
  await waitFor(() => expect(overlay.rpcCalls.find(c => c.method === 'signIn')?.input).toEqual({ id: 'cf', method: 'browser' }));

  // Focus offline row and press r to retry check.
  const stagingRow = overlay.getByRole('button', { name: /^3 Staging/ });
  fireEvent.focus(stagingRow);
  expect(await overlay.findByText('Could not reach northwind.example.com')).toBeTruthy();
  fireEvent.keyDown(overlay.getByRole('dialog'), { key: 'r' });
  await waitFor(() => expect(overlay.rpcCalls.find(c => c.method === 'check')?.input).toEqual({ id: 'staging', force: true }));
});

it('popover: the tray explains every broken app and copies the full errors', async () => {
  const details = '{"code":"OAuthReconnectRequired","reference":"abc"}';
  const view = stateOf({
    connections: [connection('agent', 'Agent', {
      isDefault: true,
      health: {
        state: 'degraded', checkedAt: Date.now(), message: '2 apps need attention in Executor.', toolCount: 12,
        apps: [
          { app: 'Agent Mail', account: null, ok: false, reason: 'Reconnect the affected account.', needsReconnect: true, details },
          { app: 'Notion', account: null, ok: false, reason: 'Token expired' },
          { app: 'GitHub', account: null, ok: true, reason: null },
        ],
      },
    })],
  });
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: { state: () => view, threadChoice: () => ({ kind: 'default' }), checkAll: () => null, check: () => null },
  });
  act(() => toggle('t-broken', 'keyboard'));
  expect(await overlay.findByText('Agent Mail needs reconnecting')).toBeTruthy();
  expect(overlay.getByText('Reconnect the affected account.')).toBeTruthy();
  expect(overlay.getByText('Notion unavailable')).toBeTruthy();
  expect(overlay.getByText('Token expired')).toBeTruthy();
  expect(overlay.getByRole('link', { name: 'Open Executor' })).toBeTruthy();
  fireEvent.click(overlay.getByRole('button', { name: 'Copy details' }));
  await waitFor(() => expect(overlay.experimental_clipboardWrites).toEqual([{ text: `Agent Mail: ${details}\nNotion: Token expired` }]));
  expect(await overlay.findByRole('button', { name: 'Copied' })).toBeTruthy();
});

it('popover: one app to reconnect turns the tray button into its Accounts link, and several get a link each', async () => {
  const broken = (app: string) => ({ app, account: null, ok: false, reason: 'Reconnect the affected account.', needsReconnect: true, accountsUrl: `https://northwind.example.com/org/northwind/apps/${app}?view=accounts` });
  const degraded = (...apps: string[]) => ({ state: 'degraded' as const, checkedAt: Date.now(), message: null, toolCount: 1, apps: apps.map(broken) });
  const view = stateOf({
    connections: [
      connection('one', 'One', { isDefault: true, health: degraded('Mail') }),
      connection('two', 'Two', { health: degraded('Mail', 'Notion') }),
    ],
  });
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: { state: () => view, threadChoice: () => ({ kind: 'default' }), checkAll: () => null, check: () => null },
  });
  act(() => toggle('t-accounts', 'keyboard'));
  expect((await overlay.findByRole('link', { name: 'Open accounts' })).getAttribute('href')).toBe('https://northwind.example.com/org/northwind/apps/Mail?view=accounts');
  expect(overlay.queryByRole('link', { name: 'Open Executor' })).toBeNull();
  fireEvent.focus(overlay.getByRole('button', { name: /^2 Two/ }));
  expect((await overlay.findByRole('link', { name: 'Open accounts for Notion' })).getAttribute('href')).toBe('https://northwind.example.com/org/northwind/apps/Notion?view=accounts');
  expect(overlay.getByRole('link', { name: 'Open accounts for Mail' })).toBeTruthy();
  expect(overlay.getByRole('link', { name: 'Open Executor' })).toBeTruthy();
});

it('popover: the tray offers no copy when it already shows the whole error', async () => {
  const view = stateOf({
    connections: [connection('agent', 'Agent', {
      isDefault: true,
      health: { state: 'degraded', checkedAt: Date.now(), message: null, toolCount: 1, apps: [{ app: 'Notion', account: null, ok: false, reason: 'Token expired' }] },
    })],
  });
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: { state: () => view, threadChoice: () => ({ kind: 'default' }), checkAll: () => null, check: () => null },
  });
  act(() => toggle('t-broken-plain', 'keyboard'));
  expect(await overlay.findByText('Notion unavailable')).toBeTruthy();
  expect(overlay.queryByRole('button', { name: 'Copy details' })).toBeNull();
});

it('settings: supports Check, Reconnect, app pills and browser approval checkbox', async () => {
  const rich = stateOf({
    connections: [
      connection('northwind', 'Northwind', {
        isDefault: true,
        health: {
          state: 'ok',
          checkedAt: Date.now(),
          message: null,
          apps: [{ app: 'Cloudflare MCP', account: 'Alice (Read only)', ok: true, reason: null }],
          toolCount: 3772,
        },
      }),
    ],
  });
  const slot = renderSlot(app.settingsSections[0]!, {}, {
    rpc: {
      state: () => rich,
      check: () => null,
      checkAll: () => null,
      signIn: () => null,
      add: () => ({ ok: true, id: 'browser-ops' }),
    },
  });
  expect(await slot.findByText('Cloudflare MCP')).toBeTruthy();
  expect(slot.getByText('1 live')).toBeTruthy();
  fireEvent.click(slot.getByRole('button', { name: 'Check' }));
  await waitFor(() => expect(slot.rpcCalls.find(c => c.method === 'check')?.input).toEqual({ id: 'northwind', force: true }));
  fireEvent.click(slot.getByRole('button', { name: 'Reconnect' }));
  await waitFor(() => expect(slot.rpcCalls.find(c => c.method === 'signIn')?.input).toEqual({ id: 'northwind', method: 'browser' }));

  fireEvent.change(slot.getByRole('textbox', { name: 'Connection URL' }), { target: { value: 'https://mcp.executor.sh/mcp?connection=c_9' } });
  fireEvent.click(slot.getByRole('checkbox'));
  fireEvent.click(slot.getByRole('button', { name: 'Add and sign in' }));
  await waitFor(() => expect(slot.rpcCalls.find(c => c.method === 'add')?.input).toEqual({
    name: 'Connection 2',
    url: 'https://mcp.executor.sh/mcp?connection=c_9&elicitation_mode=browser',
  }));
});

it('project defaults: chip, draft, popover p shortcut and settings Projects table stay in sync', async () => {
  let view = stateOf({
    connections: [
      connection('northwind', 'Northwind', { isDefault: true }),
      connection('acme', 'Acme'),
    ],
    projects: [
      { id: 'p-acme', name: 'Acme', choice: { kind: 'connection', id: 'acme' } },
      { id: 'p-other', name: 'Other', choice: null },
    ],
  });
  const handlers = {
    state: () => view,
    threadChoice: () => ({ kind: 'default' }),
    threadOwner: () => null,
    setProjectChoice: (input: unknown) => {
      const { projectId, choice } = input as { projectId: string; choice: { kind: string; id?: string } };
      view = {
        ...view,
        projects: view.projects.map(p => p.id === projectId
          ? { ...p, choice: choice.kind === 'default' ? null : choice as StateView['defaultChoice'] }
          : p),
      };
      return null;
    },
    setDefault: (input: unknown) => {
      const { choice } = input as { choice: StateView['defaultChoice'] };
      view = { ...view, defaultChoice: choice };
      return null;
    },
  };
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: handlers });
  const chip = renderSlot(app.threadHeaderActions[0]!, { threadId: 't-proj', projectId: 'p-acme', isCompactViewport: false } as never, { rpc: handlers });
  const btn = await chip.findByRole('button', { name: 'Executor: Acme (project)' });
  expect(btn.textContent).toBe('Acme · project');

  // Open popover for p-acme: top row shows Project default -> Acme, and p toggles project default.
  fireEvent.click(btn);
  expect(await overlay.findByRole('button', { name: /Project default.*Acme/ })).toBeTruthy();
  const resetBtn = overlay.getByRole('button', { name: /Clear Acme's default/ });
  fireEvent.click(resetBtn);
  await waitFor(() => expect(overlay.rpcCalls.find(c => c.method === 'setProjectChoice')?.input).toEqual({
    projectId: 'p-acme',
    choice: { kind: 'default' },
  }));
  await chip.findByRole('button', { name: 'Executor: Northwind (default)' });
  overlay.unmount();
  chip.unmount();

  // Settings shows Global default and Project defaults selects.
  const settings = renderSlot(app.settingsSections[0]!, {}, { rpc: handlers });
  const projSelect = await settings.findByRole('combobox', { name: 'Acme default connection' });
  fireEvent.change(projSelect, { target: { value: 'c:acme' } });
  await waitFor(() => expect(settings.rpcCalls.find(c => c.method === 'setProjectChoice')?.input).toEqual({
    projectId: 'p-acme',
    choice: { kind: 'connection', id: 'acme' },
  }));
  const globalSelect = settings.getByRole('combobox', { name: 'Global default' });
  fireEvent.change(globalSelect, { target: { value: 'off' } });
  await waitFor(() => expect(settings.rpcCalls.find(c => c.method === 'setDefault')?.input).toEqual({ choice: { kind: 'off' } }));
});

it('approval card: renders tool arguments and submits keyboard and button choices', async () => {
  const submitted: unknown[] = [];
  const registration = app.pendingInteractions.find(p => p.id === 'executor-approval');
  expect(registration).toBeTruthy();

  const card = renderSlot(registration!, {
    interaction: {
      id: 'int-1',
      rendererId: 'executor-approval',
      title: 'Allow Google / gmail.draft?',
      payload: {
        kind: 'approval',
        connectionId: 'work',
        connectionName: 'Work',
        appId: 'app_mail',
        appName: 'Google',
        tool: 'gmail.draft',
        accounts: ['sam@northwind.test'],
        arguments: { to: ['alex@northwind.test'], body: 'Tuesday works.' },
      },
    },
    submit: async (value: unknown) => { submitted.push(value); },
    cancel: async () => { submitted.push('cancelled'); },
  } as never, {});

  expect(card.getByText('Google')).toBeTruthy();
  expect(card.getByText('gmail.draft')).toBeTruthy();
  expect(card.getByText('sam@northwind.test')).toBeTruthy();
  expect(card.getByText('Tuesday works.')).toBeTruthy();

  fireEvent.keyDown(window, { key: '3' });
  await waitFor(() => expect(submitted).toEqual([{ action: 'always-allow', scope: 'tool' }]));
  card.unmount();

  // Deny with optional note.
  const denied: unknown[] = [];
  const card2 = renderSlot(registration!, {
    interaction: {
      id: 'int-2',
      rendererId: 'executor-approval',
      title: 'Allow Google / gmail.send?',
      payload: {
        kind: 'approval',
        connectionId: 'work',
        connectionName: 'Work',
        appId: 'app_mail',
        appName: 'Google',
        tool: 'gmail.send',
        arguments: { subject: 'Follow-up' },
      },
    },
    submit: async (value: unknown) => { denied.push(value); },
    cancel: async () => {},
  } as never, {});

  fireEvent.click(card2.getByRole('button', { name: 'Deny with a note' }));
  fireEvent.change(card2.getByPlaceholderText(/Optional note/), { target: { value: 'Save as draft instead' } });
  fireEvent.click(card2.getByRole('button', { name: 'Send denial' }));
  await waitFor(() => expect(denied).toEqual([{ action: 'deny', note: 'Save as draft instead' }]));
});

it('approval card: renders input form fields and submits typed values', async () => {
  const submitted: unknown[] = [];
  const registration = app.pendingInteractions.find(p => p.id === 'executor-approval');
  expect(registration).toBeTruthy();

  const card = renderSlot(registration!, {
    interaction: {
      id: 'int-form',
      rendererId: 'executor-approval',
      title: 'Input needed for Billing / refund.create',
      payload: {
        kind: 'input',
        connectionId: 'work',
        connectionName: 'Work',
        appId: 'app_billing',
        appName: 'Billing',
        tool: 'refund.create',
        message: 'Choose a refund reason',
        fields: [
          { name: 'reason', type: 'string', title: 'Reason', required: true, enum: ['duplicate', 'damaged'] },
          { name: 'notify', type: 'boolean', title: 'Notify customer', required: false, default: true },
        ],
      },
    },
    submit: async (value: unknown) => { submitted.push(value); },
    cancel: async () => {},
  } as never, {});

  fireEvent.change(card.getByLabelText(/Reason/), { target: { value: 'damaged' } });
  fireEvent.click(card.getByLabelText(/Notify customer/));
  fireEvent.click(card.getByRole('button', { name: 'Submit' }));
  await waitFor(() => expect(submitted).toEqual([{ action: 'submit', content: { reason: 'damaged', notify: false } }]));
});

it('settings: lists saved Always allow grants and removes one via revokeGrant', async () => {
  let grants = [{
    connectionId: 'work',
    connectionName: 'Work',
    key: 'tool:app_mail:gmail.draft',
    scope: 'tool' as const,
    appId: 'app_mail',
    appName: 'Google',
    tool: 'gmail.draft',
    createdAt: 1_700_000_000_000,
  }];
  const settings = renderSlot(app.settingsSections[0]!, {}, {
    rpc: {
      state: () => stateOf({ connections: [connection('work', 'Work', { isDefault: true })], grants }),
      revokeGrant: () => { grants = []; return null; },
    },
  });

  expect(await settings.findByText('Allowed tools')).toBeTruthy();
  expect(settings.getByText('gmail.draft')).toBeTruthy();
  fireEvent.click(settings.getByRole('button', { name: 'Remove Google / gmail.draft' }));
  await waitFor(() => expect(settings.rpcCalls.find(c => c.method === 'revokeGrant')?.input).toEqual({
    connectionId: 'work',
    key: 'tool:app_mail:gmail.draft',
  }));
  await waitFor(() => expect(settings.queryByText('Allowed tools')).toBeNull());
});

it('sign-in panel: collapses callback paste on localhost and completes sign-in when expanded', async () => {
  let completedUrl = '';
  const slot = renderSlot(app.settingsSections[0]!, {}, {
    rpc: {
      state: () => stateOf({
        connections: [connection('coding', 'Coding', { status: 'signing-in', isDefault: true })],
        signIns: [{
          kind: 'browser',
          id: 'coding',
          url: 'https://auth.test/oauth2/authorize?state=s1',
          expiresAt: Date.now() + 600_000,
          redirectMode: 'loopback',
        }],
      }),
      completeBrowserSignIn: input => {
        const { callbackUrl } = input as { callbackUrl: string };
        if (callbackUrl === 'bad') return { ok: false, message: 'Paste the full redirect URL.' };
        completedUrl = callbackUrl;
        return { ok: true };
      },
    },
  });

  expect(await slot.findByRole('link', { name: 'Open sign-in page' })).toBeTruthy();
  expect(slot.queryByRole('textbox', { name: 'Callback URL' })).toBeNull();

  fireEvent.click(slot.getByRole('button', { name: 'Paste callback URL' }));
  const input = slot.getByRole('textbox', { name: 'Callback URL' });
  fireEvent.change(input, { target: { value: 'bad' } });
  fireEvent.click(slot.getByRole('button', { name: 'Complete sign-in' }));
  expect((await slot.findByRole('alert')).textContent).toBe('Paste the full redirect URL.');

  const goodUrl = 'http://127.0.0.1:38886/api/v1/plugins/executor/http/oauth/callback?code=c1&state=s1';
  fireEvent.change(input, { target: { value: goodUrl } });
  expect(slot.queryByRole('alert')).toBeNull();
  fireEvent.click(slot.getByRole('button', { name: 'Complete sign-in' }));
  await waitFor(() => expect(completedUrl).toBe(goodUrl));
});

it('sign-in panel: auto-expands callback paste on remote loopback, stays collapsed on matched app-url, and forwards https browserOrigin', async () => {
  expect(isRemoteBrowser({ protocol: 'http:', hostname: 'localhost' })).toBe(false);
  expect(isRemoteBrowser({ protocol: 'http:', hostname: '127.0.0.1' })).toBe(false);
  expect(isRemoteBrowser({ protocol: 'https:', hostname: 'mini.northwind.test' })).toBe(true);

  vi.stubGlobal('location', new URL('https://mini.northwind.test/settings'));

  // 1. Starting browser sign-in from HTTPS sends browserOrigin so BB can match BB_APP_URL.
  const startSlot = renderSlot(app.settingsSections[0]!, {}, {
    rpc: {
      state: () => stateOf({ connections: [connection('coding', 'Coding', { status: 'signed-out', isDefault: true })] }),
      signIn: () => null,
    },
  });
  fireEvent.click(await startSlot.findByRole('button', { name: 'Sign in' }));
  await waitFor(() => expect(startSlot.rpcCalls.find(c => c.method === 'signIn')?.input).toEqual({
    id: 'coding',
    method: 'browser',
    browserOrigin: 'https://mini.northwind.test',
  }));
  cleanup();

  // 2. Remote + loopback redirectMode expands paste input immediately with remote instructions.
  const loopbackSlot = renderSlot(app.settingsSections[0]!, {}, {
    rpc: {
      state: () => stateOf({
        connections: [connection('coding', 'Coding', { status: 'signing-in', isDefault: true })],
        signIns: [{
          kind: 'browser',
          id: 'coding',
          url: 'https://auth.test/oauth2/authorize?state=s1',
          expiresAt: Date.now() + 600_000,
          redirectMode: 'loopback',
        }],
      }),
    },
  });
  expect(await loopbackSlot.findByRole('textbox', { name: 'Callback URL' })).toBeTruthy();
  expect(loopbackSlot.getByText(/paste the redirected localhost URL below/i)).toBeTruthy();
  expect(loopbackSlot.queryByRole('button', { name: 'Paste callback URL' })).toBeNull();
  cleanup();

  // 3. Remote + app-url redirectMode keeps paste input collapsed behind toggle because redirect returns automatically.
  const appUrlSlot = renderSlot(app.settingsSections[0]!, {}, {
    rpc: {
      state: () => stateOf({
        connections: [connection('coding', 'Coding', { status: 'signing-in', isDefault: true })],
        signIns: [{
          kind: 'browser',
          id: 'coding',
          url: 'https://auth.test/oauth2/authorize?state=s2',
          expiresAt: Date.now() + 600_000,
          redirectMode: 'app-url',
        }],
      }),
    },
  });
  expect(await appUrlSlot.findByText(/BB picks it up when you approve/)).toBeTruthy();
  expect(appUrlSlot.queryByRole('textbox', { name: 'Callback URL' })).toBeNull();
  expect(appUrlSlot.getByRole('button', { name: 'Paste callback URL' })).toBeTruthy();
});

it('popover: typing and pasting in the callback URL input do not trigger popover shortcuts or Add form', async () => {
  vi.stubGlobal('location', new URL('https://relay.northwind.test/threads/t1'));
  const pending = stateOf({
    connections: [connection('coding', 'Coding', { status: 'signing-in', isDefault: true })],
    signIns: [{
      kind: 'browser',
      id: 'coding',
      url: 'https://auth.test/oauth2/authorize?state=s1',
      expiresAt: Date.now() + 600_000,
      redirectMode: 'loopback',
    }],
  });
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      state: () => pending,
      threadChoice: () => ({ kind: 'default' }),
      completeBrowserSignIn: () => ({ ok: true }),
    },
  });
  act(() => toggle('t-paste', 'keyboard'));
  const input = await overlay.findByRole('textbox', { name: 'Callback URL' });
  expect(fireEvent.keyDown(input, { key: 'a' })).toBe(true);
  expect(overlay.queryByRole('textbox', { name: 'Connection URL' })).toBeNull();
  fireEvent.paste(input, { clipboardData: { getData: () => 'https://mcp.executor.sh/mcp' } });
  expect(overlay.queryByRole('textbox', { name: 'Connection URL' })).toBeNull();
});

const alerts = (surface: { queryAllByRole: (role: string) => HTMLElement[] }) => surface.queryAllByRole('alert').map(a => a.textContent);

function approvalCard(id: string, payload: Record<string, unknown> = {}) {
  const sent: unknown[] = [];
  const registration = app.pendingInteractions.find(p => p.id === 'executor-approval')!;
  const card = renderSlot(registration, {
    interaction: {
      id, rendererId: 'executor-approval', title: 'Allow GitHub / issues.create?',
      payload: {
        kind: 'approval', connectionId: 'work', connectionName: 'Work', appId: 'app_gh', appName: 'GitHub', tool: 'issues.create',
        arguments: { title: 'Synthetic issue' }, ...payload,
      },
    },
    submit: async (value: unknown) => { sent.push(value); },
    cancel: async () => {},
  } as never, {});
  return { card, sent };
}

/** Lets a wrongly sent answer reach `submit` before the assertion that nothing was sent. */
const settle = () => act(async () => { await Promise.resolve(); });

/** Page furniture around a card, removed after the test. */
function furniture(html: string): HTMLElement {
  const box = document.createElement('div');
  box.dataset['furniture'] = '';
  box.innerHTML = html;
  document.body.append(box);
  return box;
}
afterEach(() => { document.querySelectorAll('[data-furniture]').forEach(node => node.remove()); });

it.each([
  ['the composer', '<div contenteditable="true"><p data-target>3</p></div>'],
  ['a menu', '<div role="menu"><button data-target>Item</button></div>'],
  ['a list', '<div role="listbox"><div data-target tabindex="0">Item</div></div>'],
  ['an open dialog', '<dialog open><button data-target>Row</button></dialog>'],
])('approval card: keys pressed in %s do not answer it', async (_, html) => {
  const { sent } = approvalCard('int-guard');
  const target = furniture(html).querySelector('[data-target]')!;
  for (const key of ['1', '2', '3', '4', 'Escape']) fireEvent.keyDown(target, { key });
  await settle();
  expect(sent).toEqual([]);
});

it('approval card: an open modal, a held key and a handled key do not answer it; a fresh press does', async () => {
  const { sent } = approvalCard('int-modal');
  const modal = furniture('<div aria-modal="true"></div>');
  fireEvent.keyDown(window, { key: '1' });
  fireEvent.keyDown(document.body, { key: 'Escape' });
  modal.remove();
  fireEvent.keyDown(window, { key: '1', repeat: true });
  const handled = new KeyboardEvent('keydown', { key: '1', cancelable: true });
  handled.preventDefault();
  window.dispatchEvent(handled);
  await settle();
  expect(sent).toEqual([]);
  fireEvent.keyDown(window, { key: '1' });
  await waitFor(() => expect(sent).toEqual([{ action: 'allow-once' }]));
});

it('approval card: of two cards, only the one holding focus answers a key', async () => {
  const first = approvalCard('int-a');
  const second = approvalCard('int-b');
  fireEvent.keyDown(window, { key: '1' });
  await settle();
  expect([first.sent, second.sent]).toEqual([[], []]);
  const allow = second.card.container.querySelector<HTMLElement>('[data-bb-approval-card] button')!;
  allow.focus();
  fireEvent.keyDown(allow, { key: '4' });
  await waitFor(() => expect(second.sent).toEqual([{ action: 'always-allow', scope: 'app' }]));
  expect(first.sent).toEqual([]);
});

it('approval card: Escape in the note closes the note and denies nothing', async () => {
  const { card, sent } = approvalCard('int-note');
  fireEvent.click(card.getByRole('button', { name: 'Deny with a note' }));
  fireEvent.keyDown(card.getByPlaceholderText(/Optional note/), { key: 'Escape' });
  await waitFor(() => expect(card.queryByPlaceholderText(/Optional note/)).toBeNull());
  expect(document.activeElement).toBe(card.getByRole('button', { name: /Allow once/ }));
  expect(sent).toEqual([]);
});

it('approval card: one answer is sent, and a waiting button keeps focus', async () => {
  const { card, sent } = approvalCard('int-once');
  const allow = card.getByRole('button', { name: /Allow once/ });
  allow.focus();
  fireEvent.click(allow);
  fireEvent.click(card.getByRole('button', { name: /Always this tool/ }));
  await settle();
  expect(sent).toEqual([{ action: 'allow-once' }]);
  expect(allow.getAttribute('aria-disabled')).toBe('true');
  expect(document.activeElement).toBe(allow);
});

it('approval card: standing grants sit in their own group, apart from the one-off answers', () => {
  const { card } = approvalCard('int-groups');
  const group = card.container.querySelector<HTMLElement>('.ex-approval-standing')!;
  expect(within(group).getAllByRole('button').map(button => button.textContent)).toEqual(['3 Always this tool', '4 Always all GitHub']);
});

it("approval card: shows Executor's message and names the scope of each Always button", () => {
  const { card } = approvalCard('int-copy', { message: 'Creates a public issue.', arguments: {} });
  expect(card.getByText('Creates a public issue.')).toBeTruthy();
  expect(card.getByRole('button', { name: /Always this tool/ }).title).toBe('Always allow GitHub / issues.create on Work');
  expect(card.getByRole('button', { name: /Always all GitHub/ }).title).toBe('Always allow all GitHub tools on Work');
  expect(card.container.textContent).not.toMatch(/writes|no arguments/);
});

it('popover: picking a default that is signed out starts its sign-in and stays open', async () => {
  const out = stateOf({ connections: [connection('coding', 'Coding', { isDefault: true, status: 'signed-out' })] });
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: { state: () => out, threadChoice: () => ({ kind: 'off' }), setThreadChoice: () => null, signIn: () => null },
  });
  act(() => toggle('t-default-signin', 'keyboard'));
  const row = await overlay.findByRole('button', { name: /^d Default/ });
  expect(row.querySelector('.ex-row-aside')?.textContent).toContain('Coding · sign in');
  expect(row.querySelector('.ex-row-aside')?.hasAttribute('data-warn')).toBe(true);
  fireEvent.keyDown(overlay.getByRole('dialog'), { key: 'd' });
  await waitFor(() => expect(overlay.rpcCalls.find(c => c.method === 'signIn')?.input).toEqual({ id: 'coding', method: 'browser' }));
  expect(overlay.rpcCalls.find(c => c.method === 'setThreadChoice')?.input).toEqual({ threadId: 't-default-signin', choice: { kind: 'default' } });
  expect(overlay.getByRole('dialog')).toBeTruthy();
});

it('popover: a failed Check all says why and Try again repeats it; the automatic check stays quiet', async () => {
  let fail = true;
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: { state: () => two, threadChoice: () => ({ kind: 'default' }), checkAll: () => { if (fail) throw new Error('Executor plugin server is not responding.'); return null; } },
  });
  // The store outlives each test, and the popover decides on its automatic check from the view it opens with.
  await settle();
  act(() => toggle('t-check-fail', 'keyboard'));
  const check = await overlay.findByRole('button', { name: 'Check all' });
  await waitFor(() => expect(overlay.rpcCalls.filter(c => c.method === 'checkAll')).toHaveLength(1));
  await settle();
  expect(alerts(overlay)).toEqual([]);
  fireEvent.click(check);
  expect((await overlay.findByRole('alert')).textContent).toContain('Could not refresh. Executor plugin server is not responding.');
  fail = false;
  fireEvent.click(overlay.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(overlay.queryByRole('alert')).toBeNull());
  expect(overlay.rpcCalls.filter(c => c.method === 'checkAll').map(c => c.input)).toEqual([{ force: false }, { force: true }, { force: true }]);
});

it('popover and settings: a failed refresh says the rows are old, and Try again reads them again', async () => {
  let fail = false;
  const rpc = { state: () => { if (fail) throw new Error('Executor plugin server is not responding.'); return two; }, threadChoice: () => ({ kind: 'default' }) };
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc });
  act(() => toggle('t-stale-view', 'keyboard'));
  await overlay.findByRole('button', { name: /^1 Coding/ });
  await settle();
  fail = true;
  await overlay.emitRealtime('state', null);
  expect((await overlay.findByRole('alert')).textContent).toContain('Could not refresh. Executor plugin server is not responding.');
  expect(overlay.getByRole('button', { name: /^1 Coding/ })).toBeTruthy();
  fireEvent.click(overlay.getByRole('button', { name: 'Executor settings' }));
  expect(alerts(overlay)).toHaveLength(1);
  fail = false;
  fireEvent.click(overlay.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(overlay.queryByRole('alert')).toBeNull());
});

it('popover: a failed Retry on one connection says why', async () => {
  const offline = stateOf({ connections: [connection('coding', 'Coding', {
    isDefault: true, health: { state: 'unreachable', checkedAt: Date.now(), message: 'fetch failed', apps: [], toolCount: null },
  })] });
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: { state: () => offline, threadChoice: () => ({ kind: 'default' }), checkAll: () => null, check: () => { throw new Error('Executor plugin server is not responding.'); } },
  });
  act(() => toggle('t-retry-fail', 'keyboard'));
  fireEvent.click(await overlay.findByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(alerts(overlay)).toEqual(['Could not check Coding. Executor plugin server is not responding.']));
});

it('settings: a failed check shows in its row, and a failed Check all under the heading', async () => {
  const slot = renderSlot(app.settingsSections[0]!, {}, {
    rpc: { state: () => two, check: () => { throw new Error('Check failed.'); }, checkAll: () => { throw new Error('Executor plugin server is not responding.'); } },
  });
  fireEvent.click(await slot.findByRole('button', { name: 'Check' }));
  const row = await slot.findByRole('alert');
  expect([row.textContent, row.closest('li')?.textContent?.includes('Coding')]).toEqual(['Check failed.', true]);
  fireEvent.click(slot.getByRole('button', { name: 'Check all' }));
  expect(await slot.findByText(/Could not refresh\. Executor plugin server is not responding\./)).toBeTruthy();
});

it('popover: hovering a row changes neither the project action nor the tray; focusing one does', async () => {
  const view = stateOf({
    connections: [
      connection('coding', 'Coding', { isDefault: true, health: { state: 'ok', checkedAt: Date.now(), message: null, apps: [{ app: 'GitHub', account: null, ok: true, reason: null }], toolCount: 3 } }),
      connection('ops', 'Ops', { approvalMode: 'browser' }),
    ],
    projects: [{ id: 'p-one', name: 'Atlas', choice: null }],
  });
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: { state: () => view, threadChoice: () => ({ kind: 'default' }), checkAll: () => null } });
  act(() => toggle('t-hover', 'keyboard', undefined, 'p-one'));
  expect(await overlay.findByRole('button', { name: /Make Coding Atlas's default/ })).toBeTruthy();
  const ops = overlay.getByRole('button', { name: /^2 Ops/ });
  vi.useFakeTimers();
  try {
    fireEvent.mouseEnter(ops);
    fireEvent.mouseMove(ops);
    act(() => { vi.advanceTimersByTime(1_000); });
  } finally {
    vi.useRealTimers();
  }
  expect(overlay.getByRole('button', { name: /Make Coding Atlas's default/ })).toBeTruthy();
  expect(overlay.getByText('GitHub')).toBeTruthy();
  act(() => ops.focus());
  expect(overlay.getByRole('button', { name: /Make Ops Atlas's default/ })).toBeTruthy();
  expect(overlay.getByText('Not checked yet')).toBeTruthy();
  expect(overlay.getByText('Approves in browser')).toBeTruthy();
  act(() => overlay.getByRole('button', { name: /^o Off/ }).focus());
  expect(overlay.queryByRole('region', { name: /details/ })).toBeNull();
});

it('popover: Escape in settings goes back to the connections and to the Settings button', async () => {
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: { state: () => two, threadChoice: () => ({ kind: 'default' }) } });
  act(() => toggle('t-settings-escape', 'keyboard'));
  await overlay.findByRole('button', { name: /^1 Coding/ });
  fireEvent.click(overlay.getByRole('button', { name: 'Executor settings' }));
  expect(document.activeElement).toBe(overlay.getByRole('button', { name: 'Back to connections' }));
  fireEvent(overlay.getByRole('dialog'), new Event('cancel', { cancelable: true }));
  await waitFor(() => expect(overlay.getByRole('dialog', { name: 'Executor connection' })).toBeTruthy());
  expect(document.activeElement).toBe(overlay.getByRole('button', { name: 'Executor settings' }));
});

it('settings: shows each host with the full URL in its title, and leaves the default to the Global default select', async () => {
  const slot = renderSlot(app.settingsSections[0]!, {}, { rpc: { state: () => two } });
  const row = (await slot.findByText('Ops', { selector: 'li *' })).closest('li')!;
  expect(row.textContent).toContain('mcp.executor.sh');
  expect(row.textContent).not.toContain('https://');
  expect(row.querySelector('[title="https://mcp.executor.sh/mcp?connection=ops"]')).toBeTruthy();
  expect(slot.queryByRole('button', { name: 'Make default' })).toBeNull();
  expect(slot.getByRole('combobox', { name: 'Global default' })).toBeTruthy();
});

const health = (state: StateView['connections'][number]['health']['state'], checkedAt: number | null = Date.now()) =>
  ({ state, checkedAt, message: null, apps: [], toolCount: null });

it('popover: r does what the tray offers, so it neither restarts a sign-in nor signs a working connection in again', async () => {
  const view = stateOf({
    connections: [
      connection('fine', 'Fine', { isDefault: true, health: health('ok') }),
      connection('waiting', 'Waiting', { status: 'signing-in' }),
      connection('degraded', 'Degraded', { health: health('degraded') }),
      connection('checking', 'Checking', { health: health('checking') }),
      connection('unknown', 'Unknown'),
      connection('out', 'Out', { status: 'signed-out' }),
    ],
  });
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: { state: () => view, threadChoice: () => ({ kind: 'default' }), checkAll: () => null, check: () => null, signIn: () => null },
  });
  act(() => toggle('t-repair-scope', 'keyboard'));
  for (const name of [/^1 Fine/, /^2 Waiting/, /^3 Degraded/, /^4 Checking/, /^5 Unknown/]) {
    const row = await overlay.findByRole('button', { name });
    act(() => row.focus());
    fireEvent.keyDown(row, { key: 'r' });
    await settle();
  }
  expect(overlay.rpcCalls.filter(c => c.method === 'signIn' || c.method === 'check')).toEqual([]);
  const out = overlay.getByRole('button', { name: /^6 Out/ });
  act(() => out.focus());
  fireEvent.keyDown(out, { key: 'r' });
  await waitFor(() => expect(overlay.rpcCalls.filter(c => c.method === 'signIn').map(c => c.input)).toEqual([{ id: 'out', method: 'browser' }]));
});

it('popover: Retry waits while a pick saves', async () => {
  const view = stateOf({ connections: [connection('coding', 'Coding', { isDefault: true }), connection('ops', 'Ops', { health: health('unreachable') })] });
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: { state: () => view, threadChoice: () => ({ kind: 'default' }), setThreadChoice: () => new Promise(() => {}), checkAll: () => null, check: () => null },
  });
  act(() => toggle('t-retry-wait', 'keyboard'));
  fireEvent.click(await overlay.findByRole('button', { name: /^2 Ops/ }));
  const retry = await overlay.findByRole('button', { name: 'Retry' });
  expect(retry.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(retry);
  await settle();
  expect(overlay.rpcCalls.some(c => c.method === 'check')).toBe(false);
});

it('settings: a row that is already being checked sends no second check', async () => {
  const view = stateOf({ connections: [connection('coding', 'Coding', { health: health('checking') })] });
  const slot = renderSlot(app.settingsSections[0]!, {}, { rpc: { state: () => view, checkAll: () => null, check: () => null } });
  const row = (await slot.findByText('Coding', { selector: 'li *' })).closest('li')!;
  const check = Array.from(row.querySelectorAll('button')).find(button => button.textContent?.includes('Checking…'))!;
  expect(check.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(check);
  await settle();
  expect(slot.rpcCalls.some(c => c.method === 'check')).toBe(false);
});

it('popover: the tray does not say "Not checked yet" while the first check runs', async () => {
  const view = stateOf({ connections: [connection('coding', 'Coding', { isDefault: true, health: health('checking', null) })] });
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: { state: () => view, threadChoice: () => ({ kind: 'connection', id: 'coding' }), checkAll: () => null } });
  act(() => toggle('t-first-check', 'keyboard'));
  expect((await overlay.findByRole('button', { name: /^1 Coding/ })).querySelector('.ex-row-aside')?.textContent).toContain('checking…');
  expect(overlay.getByRole('region', { name: 'Coding details' })).toBeTruthy();
  expect(overlay.queryByText('Not checked yet')).toBeNull();
});

it('approval card: a key pressed on an input card does not answer an approval card', async () => {
  const { sent } = approvalCard('int-beside-input');
  const registration = app.pendingInteractions.find(p => p.id === 'executor-approval');
  const form = renderSlot(registration!, {
    interaction: {
      id: 'int-input', rendererId: 'executor-approval', title: 'Input needed',
      payload: {
        kind: 'input', connectionId: 'work', connectionName: 'Work', appId: 'app_billing', appName: 'Billing',
        tool: 'refund.create', message: 'Choose a refund reason', fields: [],
      },
    },
    submit: async () => {},
    cancel: async () => {},
  } as never, {});
  const submit = form.getByRole('button', { name: 'Submit' });
  submit.focus();
  for (const key of ['1', 'Escape']) fireEvent.keyDown(submit, { key });
  await settle();
  expect(sent).toEqual([]);
});

it('settings: two grants removed at once each wait for their own request', async () => {
  const grant = (tool: string) => ({
    connectionId: 'work', connectionName: 'Work', key: `tool:app_mail:${tool}`, scope: 'tool' as const,
    appId: 'app_mail', appName: 'Google', tool, createdAt: 1_700_000_000_000,
  });
  const finish: (() => void)[] = [];
  const slot = renderSlot(app.settingsSections[0]!, {}, {
    rpc: {
      state: () => stateOf({ connections: [connection('work', 'Work')], grants: [grant('draft'), grant('send')] }),
      checkAll: () => null,
      revokeGrant: () => new Promise(resolve => { finish.push(() => resolve(null)); }),
    },
  });
  const draft = await slot.findByRole('button', { name: 'Remove Google / draft' });
  const send = slot.getByRole('button', { name: 'Remove Google / send' });
  const waiting = () => [draft, send].map(button => button.getAttribute('aria-disabled'));
  fireEvent.click(draft);
  fireEvent.click(send);
  fireEvent.click(draft);
  await settle();
  expect(waiting()).toEqual(['true', 'true']);
  expect(slot.rpcCalls.filter(c => c.method === 'revokeGrant')).toHaveLength(2);
  await act(async () => finish[0]!());
  await waitFor(() => expect(waiting()).toEqual([null, 'true']));
});

const grantOf = (tool: string) => ({
  connectionId: 'work', connectionName: 'Work', key: `tool:app_mail:${tool}`, scope: 'tool' as const,
  appId: 'app_mail', appName: 'Google', tool, createdAt: 1_700_000_000_000,
});

it('popover: with the add form open, a key on a header button neither picks a row nor runs a hidden action', async () => {
  const view = stateOf({ ...two, projects: [{ id: 'p-one', name: 'Atlas', choice: null }] });
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: { state: () => view, threadChoice: () => ({ kind: 'default' }), setThreadChoice: () => null, setProjectChoice: () => null, checkAll: () => null, check: () => null, signIn: () => null },
  });
  act(() => toggle('t-add-keys', 'keyboard', undefined, 'p-one'));
  const dialog = await overlay.findByRole('dialog');
  await overlay.findByRole('button', { name: /Make Coding Atlas's default/ });
  act(() => overlay.getByRole('button', { name: /^2 Ops/ }).focus());
  fireEvent.keyDown(dialog, { key: 'a' });
  const url = 'https://mcp.executor.sh/mcp?connection=c_7';
  fireEvent.change(await overlay.findByRole('textbox', { name: 'Connection URL' }), { target: { value: url } });
  const settings = overlay.getByRole('button', { name: 'Executor settings' });
  act(() => settings.focus());
  for (const key of ['p', 'r', 'a', 'd', 'o', '1', '2']) fireEvent.keyDown(settings, { key });
  await settle();
  expect(overlay.rpcCalls.filter(c => ['setThreadChoice', 'setProjectChoice', 'signIn', 'check'].includes(c.method))).toEqual([]);
  expect((overlay.getByRole('textbox', { name: 'Connection URL' }) as HTMLInputElement).value).toBe(url);
});

it('settings: removing the last connection in the list keeps focus among connections, not in Allowed tools', async () => {
  let view = stateOf({ connections: [connection('work', 'Work'), connection('ops', 'Ops')], grants: [grantOf('draft'), grantOf('send')] });
  const slot = renderSlot(app.settingsSections[0]!, {}, {
    rpc: { state: () => view, checkAll: () => null, remove: () => { view = stateOf({ ...view, connections: [view.connections[0]!] }); return null; } },
  });
  const row = (await slot.findByText('Ops', { selector: 'li *' })).closest('li')!;
  const remove = Array.from(row.querySelectorAll('button')).find(button => button.textContent === 'Remove')!;
  act(() => remove.focus());
  fireEvent.click(remove);
  fireEvent.click(remove);
  await waitFor(() => expect(slot.rpcCalls.some(c => c.method === 'remove')).toBe(true));
  await slot.emitRealtime('state', null);
  await waitFor(() => expect(document.activeElement?.closest('ul')?.getAttribute('aria-label')).toBe('Connections'));
  expect(document.activeElement?.closest('li')?.textContent).toContain('Work');
});

it('settings: removing a saved approval moves focus to the next one, then to a connection', async () => {
  let view = stateOf({ connections: [connection('work', 'Work')], grants: [grantOf('draft'), grantOf('send')] });
  const slot = renderSlot(app.settingsSections[0]!, {}, {
    rpc: {
      state: () => view, checkAll: () => null,
      revokeGrant: input => { view = stateOf({ ...view, grants: view.grants.filter(g => g.key !== (input as { key: string }).key) }); return null; },
    },
  });
  const draft = await slot.findByRole('button', { name: 'Remove Google / draft' });
  act(() => draft.focus());
  fireEvent.click(draft);
  await waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('Remove Google / send'));
  fireEvent.click(document.activeElement!);
  await waitFor(() => expect(slot.queryByText('Allowed tools')).toBeNull());
  expect(document.activeElement?.closest('ul')?.getAttribute('aria-label')).toBe('Connections');
});

it('settings: a sign-in that is cancelled leaves focus on its row; focus the person moved away stays away', async () => {
  const waiting = stateOf({
    connections: [connection('coding', 'Coding'), connection('ops', 'Ops', { status: 'signing-in' })],
    signIns: [{ kind: 'device', id: 'ops', userCode: 'WXYZ-1234', verificationUri: 'https://executor.sh/device', verificationUriComplete: null, expiresAt: Date.now() + 600_000 }],
  });
  const out = stateOf({ connections: [connection('coding', 'Coding'), connection('ops', 'Ops', { status: 'signed-out' })] });
  let view = waiting;
  const slot = renderSlot(app.settingsSections[0]!, {}, { rpc: { state: () => view, checkAll: () => null, cancelSignIn: () => { view = out; return null; } } });
  const cancel = await slot.findByRole('button', { name: 'Cancel' });
  act(() => cancel.focus());
  fireEvent.click(cancel);
  await waitFor(() => expect(slot.rpcCalls.some(c => c.method === 'cancelSignIn')).toBe(true));
  await slot.emitRealtime('state', null);
  await waitFor(() => expect(document.activeElement?.textContent).toBe('Sign in'));
  expect(document.activeElement?.closest('li')?.textContent).toContain('Ops');

  view = waiting;
  await slot.emitRealtime('state', null);
  const again = await slot.findByRole('button', { name: 'Cancel' });
  act(() => { again.focus(); again.blur(); });
  view = out;
  await slot.emitRealtime('state', null);
  await waitFor(() => expect(slot.queryByRole('button', { name: 'Cancel' })).toBeNull());
  expect(document.activeElement).toBe(document.body);
});

it('settings: unticking browser approvals removes the mode from a pasted URL, and later edits leave it unticked', async () => {
  const slot = renderSlot(app.settingsSections[0]!, {}, { rpc: { state: () => stateOf({}), add: () => ({ ok: true, id: 'c-9' }), signIn: () => null } });
  const url = await slot.findByRole('textbox', { name: 'Connection URL' });
  const box = slot.getByRole('checkbox') as HTMLInputElement;
  fireEvent.change(url, { target: { value: 'https://mcp.executor.sh/mcp?connection=c_9&elicitation_mode=browser' } });
  expect(box.checked).toBe(true);
  fireEvent.click(box);
  fireEvent.change(url, { target: { value: 'https://mcp.executor.sh/mcp?connection=c_90&elicitation_mode=browser' } });
  expect(box.checked).toBe(false);
  fireEvent.click(slot.getByRole('button', { name: 'Add and sign in' }));
  await waitFor(() => expect(slot.rpcCalls.find(c => c.method === 'add')?.input).toEqual({ name: 'Connection 1', url: 'https://mcp.executor.sh/mcp?connection=c_90' }));
});

it('approval card: required input fields say so, and only number fields carry a step', () => {
  const registration = app.pendingInteractions.find(p => p.id === 'executor-approval');
  const card = renderSlot(registration!, {
    interaction: {
      id: 'int-required', rendererId: 'executor-approval', title: 'Input needed',
      payload: {
        kind: 'input', connectionId: 'work', connectionName: 'Work', appId: 'app_billing', appName: 'Billing',
        tool: 'refund.create', message: 'Refund details',
        fields: [
          { name: 'reason', type: 'string', title: 'Reason', required: true, enum: ['duplicate', 'damaged'] },
          { name: 'memo', type: 'string', title: 'Memo', required: true },
          { name: 'amount', type: 'number', title: 'Amount', required: false },
          { name: 'count', type: 'integer', title: 'Count', required: false },
        ],
      },
    },
    submit: async () => {},
    cancel: async () => {},
  } as never, {});
  const attributes = (name: string) => [/Reason/, /Memo/, /Amount/, /Count/].map(label => card.getByLabelText(label).getAttribute(name));
  expect(attributes('aria-required')).toEqual(['true', 'true', null, null]);
  expect(attributes('step')).toEqual([null, null, 'any', '1']);
});

it('popover: a row action in settings keeps focus on that row, not on the dialog', async () => {
  let view = two;
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      state: () => view, threadChoice: () => ({ kind: 'default' }), checkAll: () => null,
      signOut: () => { view = stateOf({ connections: [connection('coding', 'Coding', { isDefault: true, status: 'signed-out' }), two.connections[1]!] }); return null; },
    },
  });
  act(() => toggle('t-settings-focus', 'keyboard'));
  await overlay.findByRole('button', { name: /^1 Coding/ });
  fireEvent.click(overlay.getByRole('button', { name: 'Executor settings' }));
  const signOut = overlay.getByRole('button', { name: 'Sign out' });
  act(() => signOut.focus());
  fireEvent.click(signOut);
  await waitFor(() => expect(overlay.rpcCalls.some(c => c.method === 'signOut')).toBe(true));
  await overlay.emitRealtime('state', null);
  await waitFor(() => expect(signOut.isConnected).toBe(false));
  await settle();
  expect(document.activeElement?.textContent).toBe('Sign in');
  expect(document.activeElement?.closest('li')?.textContent).toContain('Coding');
});

it('warns for the actual approval deadline even before the 20m marker', async () => {
  const { ApprovalCard } = await import('./approval-card.tsx');
  const { render } = await import('@testing-library/react');
  const now = Date.now();
  const card = render(<ApprovalCard interaction={{
    id:'sample', title:'Allow?',threadId:'sample',createdAt:now-840000,expiresAt:now+60000,
    payload:{kind:'approval',connectionId:'test',connectionName:'Example',appId:'issues',appName:'Issues',tool:'list',arguments:{}}
  }} submit={async()=>{}} cancel={async()=>{}} />);
  expect(card.getByRole('progressbar').getAttribute('max')).toBe('900');
  expect(card.getByRole('status').textContent).toBe('Expires within 2 minutes');
  expect(card.getByRole('status').className).toBe('ea-sr-only');
  expect(card.queryByText(/^Waiting/)).toBeNull();
  expect(card.getByText(/^(1m 00|0m 59)s left$/)).toBeTruthy();
});

it('warns once in the last fifth of a one-minute app approval', async () => {
  const { ApprovalClock } = await import('./approval-clock.tsx');
  const { render } = await import('@testing-library/react');
  vi.useFakeTimers();
  try {
    const now = Date.now();
    const card = render(<ApprovalClock createdAt={now} expiresAt={now + 60000}/>);
    expect(card.getByRole('progressbar').getAttribute('max')).toBe('60');
    expect(card.getByRole('status').textContent).toBe('');
    act(() => { vi.advanceTimersByTime(48000); });
    expect(card.getByRole('status').textContent).toBe('Expires within 12 seconds');
    act(() => { vi.advanceTimersByTime(11000); });
    expect(card.getByRole('status').textContent).toBe('Expires within 12 seconds');
    act(() => { vi.advanceTimersByTime(1000); });
    expect(card.getByRole('progressbar').getAttribute('value')).toBe('60');
    expect(card.getByRole('status').textContent).toBe('Expired');
    expect(card.getByRole('status').className).toBe('ea-time');
  } finally {
    vi.useRealTimers();
  }
});

it('keeps the active view while the next settles, hides and returns a live deck', async () => {
  const { AppDeck, AppPanel, ToolRepair } = await import('./deck.tsx');
  const { render } = await import('@testing-library/react');
  const apps=['one','two'].map(name=>({name,id:name,uri:'ui://'+name,input:{},tools:[name],result:{content:[]}}));
  const card = render(<>
    <ToolRepair repair={{before:{limit:'2'},after:{limit:2},rulesApplied:['use integer']}}/>
    <AppDeck threadId="sample" apps={apps} openPanel={()=>true} request={async id=>({contents:[{uri:'ui://'+id,mimeType:'text/html',text:'<b>Ready</b>'}]})}/>
    <AppPanel threadId="sample"/>
  </>);
  fireEvent.click(card.getByText('Before / After'));
  await waitFor(() => expect(card.container.querySelector('.ea-repair summary b')?.textContent).toBe('Hide'));
  expect(card.queryByText('Before / After')).toBeNull();
  expect(card.getByText('Before')).toBeTruthy();
  fireEvent.click(card.getByText('Tool repair'));
  await waitFor(() => expect(card.getByText('Before / After')).toBeTruthy());
  const first=await card.findByTitle('one');
  expect(first.getAttribute('sandbox')).toBe('allow-scripts');
  fireEvent.load(first);
  await waitFor(()=>expect(card.getByText('1 / 2')).toBeTruthy());
  fireEvent.click(card.getByRole('button',{name:'Next MCP App view'}));
  const second=await card.findByTitle('two');
  expect(card.getByText('1 / 2')).toBeTruthy();
  fireEvent.load(second);
  await waitFor(()=>expect(card.getByText('2 / 2')).toBeTruthy());
  fireEvent.click(card.getByText('Hide'));
  fireEvent.click(card.getByText('Show'));
  fireEvent.click(card.getByText('Pop out'));
  expect(card.getByText('two is open in the side panel · 2 / 2')).toBeTruthy();
  fireEvent.click(within(card.getByRole('region',{name:'MCP Apps'})).getByText('Return'));
  expect(document.activeElement).toBe(card.getByText('Pop out'));
  fireEvent.click(card.getByText('Pop out'));
  const side = card.getByRole('complementary', { name: 'two side panel' });
  expect(side.querySelector('.ea-bar')?.textContent).toBe('Return');
  const back = within(side).getByText('Return');
  expect(document.activeElement).toBe(back);
  fireEvent.keyDown(back, { key: 'Escape' });
  expect(document.activeElement).toBe(card.getByText('Pop out'));
  expect(card.getByRole('button', { name: 'Previous MCP App view' }).getAttribute('aria-keyshortcuts')).toContain('[');
});

it('loads the preview deck and opens a patch from its file row without a BB runtime', async () => {
  const { render } = await import('@testing-library/react');
  const { CodeModePreview } = await import('./preview.tsx');
  const card = render(<CodeModePreview />);
  await card.findByRole('region', { name: 'MCP Apps' });
  expect(card.container.querySelector('.cm-card-head-btn')).toBeTruthy();
  for (const label of ['Tool repair', 'Before', 'After', 'Warm QuickJS', 'Allow once', '+12', '-3']) {
    expect(card.container.textContent).toContain(label);
  }
  const file = card.getByRole('button', { name: /src\/list\.ts/ });
  expect(file.getAttribute('aria-expanded')).toBe('false');
  expect(card.getByRole('button', { name: /src\/list\.test\.ts/ }).textContent).toBe('src/list.test.ts+8');
  fireEvent.click(file);
  const patch = await card.findByRole('region', { name: 'src/list.ts patch' });
  expect(file.getAttribute('aria-controls')).toBe(patch.id);
  await waitFor(() => expect(patch.textContent).toContain('+ result 11'));
  fireEvent.click(file);
  expect(card.queryByRole('region', { name: 'src/list.ts patch' })).toBeNull();
});

it('MCP App consent offers no standing grants through buttons or shortcuts', async()=>{
  const { card,sent }=approvalCard('sample-app',{onceOnly:true});
  expect(card.queryByRole('button',{name:/This thread/})).toBeNull();
  fireEvent.keyDown(window,{key:'3'});
  await settle();
  expect(sent).toEqual([]);
  fireEvent.click(card.getByRole('button',{name:/Allow once/}));
  await settle();
  expect(sent).toEqual([{action:'allow-once'}]);
});

it('only lets the initialised app call its tool and read its resource', async () => {
  const { AppDeck } = await import('./deck.tsx');
  const { render } = await import('@testing-library/react');
  const uri = 'ui://example/view';
  const request = vi.fn(async () => ({contents:[{uri,mimeType:'text/html',text:'<b>App</b>'}]}));
  const card = render(<AppDeck apps={[{id:'sample',name:'create',input:{limit:2},tools:['list'],uri,result:{content:[]}}]} threadId="sample"
    openPanel={()=>false} request={request}/>);
  const frame = await card.findByTitle('create');
  if (!(frame instanceof HTMLIFrameElement) || !frame.contentWindow) throw Error('missing app frame');
  const source = frame.contentWindow;
  request.mockClear();
  const nonce = /parent.postMessage\("([^"]+)"/.exec(frame.srcdoc)?.[1];
  expect(nonce).toBeTruthy();
  const { port1, port2 } = new MessageChannel();
  const postMessage = vi.spyOn(port1, 'postMessage');
  const connect = (sender: Window, origin: string, data: unknown) =>
    fireEvent(window, new MessageEvent('message', { source: sender, origin, data, ports: [port1] }));
  connect(window, 'null', nonce);
  connect(source, 'https://example.test', nonce);
  connect(source, 'null', 'wrong');
  expect(port1.onmessage).toBeNull();
  connect(source, 'null', nonce);
  const send = (method: string, params: unknown = {}) => act(() => {
    const id = method.startsWith('ui/notifications/') ? undefined : 1;
    port1.onmessage?.(new MessageEvent('message', { data: { jsonrpc: '2.0', id, method, params } }));
  });
  send('tools/call', { name: 'list' });
  send('ui/initialize');
  send('ui/notifications/initialized');
  expect(postMessage).toHaveBeenCalledWith({ bbTheme: expect.objectContaining({ scheme: 'light' }) });
  frame.closest('section')!.dataset.theme = 'dark';
  await waitFor(() => expect(postMessage).toHaveBeenCalledWith({ bbTheme: expect.objectContaining({ scheme: 'dark' }) }));
  expect(frame.style.colorScheme).toBe('dark');
  send('ui/notifications/initialized');
  expect(postMessage.mock.calls.slice(-2).map(([m]) => m)).toMatchObject([
    { method: 'ui/notifications/tool-input', params: { arguments: { limit: 2 } } },
    { method: 'ui/notifications/tool-result', params: { content: [] } },
  ]);
  send('ui/open-link');
  expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ id: 1, error: expect.objectContaining({ code: -32601 }) }));
  send('tools/call', { name: 2 });
  expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ id: 1, error: expect.objectContaining({ code: -32602 }) }));
  send('tools/call',{name:'other'});
  send('resources/read',{uri:'ui://other/view'});
  expect(request).not.toHaveBeenCalled();
  send('tools/call',{name:'list'});
  await settle();
  send('resources/read',{uri});
  await settle();
  expect(request).toHaveBeenCalledTimes(2);
  send('ui/notifications/size-changed',{height:900});
  expect(frame.style.height).toBe('720px');
  port2.close();
});
