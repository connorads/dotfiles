import { usageQuotasEventSchema } from '../../src/accounts/usage/contract.ts';
// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { loadPluginApp, renderSlot } from '@get-bb/plugin-sdk/testing/app';
import type { PluginCommandContext, PluginCommandRegistration } from '@get-bb/plugin-sdk/app';
import { usageContract } from '../../src/accounts/usage/contract.ts';
import { closeUsage, openUsage } from './overlay-store.ts';
import type { Header, Inspection, Snapshot } from '../../src/accounts/usage/contract.ts';

const NOW = new Date('2026-10-12T12:00:00Z');
const hoursFromNow = (hours: number) => new Date(NOW.getTime() + hours * 3_600_000).toISOString();
const header: Header = { providerId: 'codex', label: 'Codex', accountLabel: 'personal@example.com', message: null,
  windows: [{ label: 'Weekly', period: 'week', usedPercent: 6, resetsAt: hoursFromNow(100), cost: null }] };
const account = (name: string, accountLabel: string, windows: Header['windows']) => ({ id: `${name}:${accountLabel}`,
  providerId: name.toLowerCase(), displayName: name, accountLabel, logoUrl: null, icon: null, strings: { iconTint: null },
  signInHint: 'Sign in', expiredHint: 'Sign in again', usage: { status: 'ok' as const, accountEmail: null, planLabel: 'Pro', windows } });
const snapshot: Snapshot = { machines: [{ id: 'host-one', displayName: 'Laptop', status: 'connected', error: null, providers: [
  account('Codex', 'Personal', [{ label: 'Weekly', period: 'week', usedPercent: 6, resetsAt: hoursFromNow(100), cost: null }]),
  account('Claude', 'Work', [{ label: 'Weekly', period: 'week', usedPercent: 100, resetsAt: hoursFromNow(30), cost: null }]),
  account('Claude', 'Spare', [{ label: 'Weekly', period: 'week', usedPercent: 12, resetsAt: hoursFromNow(30), cost: null },
    { label: 'Credits', period: null, usedPercent: 0.5, resetsAt: hoursFromNow(400), cost: { usedUsdCents: 125, limitUsdCents: 25000 } }]),
] }] };

const inspect = (value: Snapshot = snapshot): Inspection => ({ snapshot: value,
  claudeResets: [],
  readings: value.machines.flatMap(machine => machine.providers.map(account => ({ accountId: account.id, observedAt: NOW.getTime(), unread: [] }))),
  resetCredits: [{ hostId: 'host-one', reading: { status: 'ok', accountLabel: 'cli@example.com',
    observedAt: NOW.getTime() - 90_000, held: 3, usable: 0, unknownExpiryCount: 1,
    expiries: [{ count: 1, expiresAt: hoursFromNow(48) }, { count: 1, expiresAt: hoursFromNow(96) }] } }],
});

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW); });
afterEach(() => { closeUsage(); cleanup(); vi.useRealTimers(); });

type App = Awaited<ReturnType<typeof loadPluginApp>>;
const load = () => loadPluginApp(() => import('../../app.tsx'));
function badge(app: App) {
  const action = app.threadHeaderActions.find(value => value.id === 'usage');
  if (!action) throw new Error('Missing usage header action');
  return action;
}
function overview(app: App) {
  const overlay = app.appOverlays.find(value => value.id === 'usage-overview');
  if (!overlay) throw new Error('Missing usage overlay');
  return overlay;
}

test('header shows the binding window without inventing a five-hour window', async () => {
  const app = await load();
  const slot = renderSlot(badge(app), { threadId: 'thread-one', projectId: 'project-one', isCompactViewport: false },
    { rpc: { 'usage.header': async () => header } });
  const button = await slot.findByRole('button', { name: /Codex.*Weekly: 6% used/s });
  expect(button.textContent).toBe('7d 6%');
  expect(button.dataset.tone).toBeUndefined();
  expect(button.title).toContain('personal@example.com');
});

test('header warns with the projected run-out time when use outpaces the window', async () => {
  const app = await load();
  // Three of five hours elapsed and 90% used: 30%/h, so the last 10% lasts 20 minutes.
  const fast: Header = { ...header, windows: [
    { label: '5-hour', period: 'five-hour', usedPercent: 90, resetsAt: hoursFromNow(2), cost: null }, ...header.windows] };
  const slot = renderSlot(badge(app), { threadId: 'thread-one', projectId: 'project-one', isCompactViewport: false },
    { rpc: { 'usage.header': async () => fast } });
  const button = await slot.findByRole('button', { name: /Open all agent usage/ });
  await waitFor(() => expect(button.textContent).toMatch(/^5h 90% · out \d{1,2}:20( [AP]M)?$/));
  expect(button.dataset.tone).toBe('danger');
});

test('overlay groups accounts by provider, explains pace and keeps figures when a refresh fails', async () => {
  const app = await load();
  const requests: unknown[] = [];
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async input => {
    requests.push(input);
    if (requests.length > 1) throw new Error('Machine disconnected');
    return inspect();
  } } });
  act(() => openUsage());
  const dialog = await slot.findByRole('dialog', { name: 'Agent usage' });
  expect(dialog.className).toContain('au-overlay');
  expect(await slot.findByRole('region', { name: 'Codex · Personal' })).toBeTruthy();
  expect(slot.getByRole('region', { name: 'Claude' }).querySelectorAll('.au-account')).toHaveLength(2);
  expect(slot.getByRole('row', { name: /^Weekly: 100% used\. Limit reached/ })).toBeTruthy();
  expect(slot.getByRole('row', { name: /^Credits: <1% used\. \$1\.25 of \$250\.$/ })).toBeTruthy();
  fireEvent.click(slot.getByRole('button', { name: 'Refresh' }));
  expect((await slot.findByRole('alert')).textContent).toContain('Showing previous figures');
  expect(slot.getByRole('region', { name: 'Codex · Personal' })).toBeTruthy();
  expect(requests).toMatchObject([{ refresh: false }, { refresh: true }]);
});

test('Antigravity labels separate model groups from periods and use the brand mark', async () => {
  const app = await load();
  const provider = { ...account('Antigravity', 'Antigravity', []), providerId: 'acp-antigravity',
    usage: { status: 'ok' as const, accountEmail: null, planLabel: null, windows: [
      { label: 'Gemini Models · Weekly', period: 'week' as const, usedPercent: 0, resetsAt: hoursFromNow(100), cost: null },
      { label: 'Claude and GPT models · 5-hour', period: 'five-hour' as const, usedPercent: 0, resetsAt: hoursFromNow(4), cost: null },
      { label: 'Gemini 4 Argon · Weekly', period: 'week' as const, usedPercent: 0, resetsAt: hoursFromNow(100), cost: null },
    ] } };
  const value: Snapshot = { machines: [{ ...snapshot.machines[0]!, providers: [provider] }] };
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => inspect(value) } });
  act(() => openUsage());
  await slot.findByRole('dialog', { name: 'Agent usage' });
  expect(slot.getAllByRole('rowheader').map(element => element.textContent)).toEqual(['GeminiWeekly', 'Claude / GPT5-hour', 'ArgonWeekly']);
  const heading = slot.getByRole('heading', { name: 'Antigravity' });
  expect(heading.querySelector('svg')?.getAttribute('viewBox')).toBe('12 16 88 82');
});

test('a window whose reset has passed shows no stale percentage', async () => {
  const app = await load();
  const stale: Snapshot = { machines: [{ ...snapshot.machines[0]!, providers: [account('Codex', 'Personal',
    [{ label: 'Weekly', period: 'week', usedPercent: 78, resetsAt: hoursFromNow(-1), cost: null }])] }] };
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => inspect(stale) } });
  act(() => openUsage());
  const row = await slot.findByRole('row', { name: /Reset since last check/ });
  expect(row.textContent).not.toContain('78%');
  expect(row.getAttribute('aria-label')).not.toContain('78%');
});

test('opening usage focuses its scroll area for native keyboard scrolling', async () => {
  const app = await load();
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => inspect() } });
  act(() => openUsage());
  const body = await slot.findByRole('region', { name: 'Usage details' });
  await waitFor(() => expect(document.activeElement).toBe(body));
  expect(body.tabIndex).toBe(-1);
});

test.each(['Escape', 'q', 'Q'])('%s dismisses the overlay and restores focus to the previous control', async key => {
  const app = await load();
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => inspect() } });
  const origin = document.createElement('button');
  document.body.append(origin);
  try {
    origin.focus();
    act(() => openUsage());
    const dialog = await slot.findByRole('dialog');
    fireEvent.keyDown(dialog, { key });
    await waitFor(() => expect(slot.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(origin));
  } finally { origin.remove(); }
});

test('the rebindable usage command opens the overlay', async () => {
  const app = await load();
  const actions = Reflect.get(app, 'commandPaletteActions') as PluginCommandRegistration[];
  const command = actions.find(action => action.id === 'show-usage');
  if (!command) throw new Error('Missing usage command');
  expect(command.title).toBe('Show agent usage');
  expect(command.defaultShortcut).toMatchObject({ key: 'a', mod: true, shift: true });
  expect(badge(app).title).toBe('Usage');
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => inspect() } });
  await act(async () => { await command.run({ threadId: null, projectId: null, experimental_panel: {} as PluginCommandContext['experimental_panel'] }); });
  expect(await slot.findByRole('dialog', { name: 'Agent usage' })).toBeTruthy();
});

test('saved resets remain visible when the API reports none applicable and disclose expiry dates', async () => {
  const app = await load();
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => inspect() } });
  act(() => openUsage());
  const table = await slot.findByRole('table', { name: 'Codex reset credits' });
  const row = slot.getByRole('row', { name: /^Reset credits: 3 saved\. Expires in 2d 0h/ });
  expect(row.textContent).toContain('3 saved');
  expect(table.textContent).not.toContain('usable');
  expect(table.textContent).toContain('From CLI login · cli@example.com');
  expect(table.textContent).not.toContain('Read ');
  const toggle = slot.getByRole('button', { name: /Expires in 2d 0h/ });
  expect(table.textContent).not.toContain('expiry unavailable');
  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(table.textContent).toContain('1 reset · expiry unavailable');
  expect(table.textContent).toContain('in 4d 0h');
});

test('reset credits hide the CLI login when it is the account shown', async () => {
  const app = await load();
  const value = inspect();
  const codex = value.snapshot.machines[0]!.providers[0]!;
  if (codex.usage?.status === 'ok') codex.usage.accountEmail = 'cli@example.com';
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => value } });
  act(() => openUsage());
  const table = await slot.findByRole('table', { name: 'Codex reset credits' });
  expect(table.textContent).not.toContain('CLI login');
});

test('Claude reset types sit under their own account with expiry warnings and held availability', async () => {
  const app = await load();
  const value = structuredClone(inspect());
  value.claudeResets = [{ accountId: 'Claude:Work', profileId: 'work', reading: { status: 'ok', observedAt: NOW.getTime(), groups: [
    { label: 'Weekly reset', count: 1, usable: 1, expiresAt: hoursFromNow(48), paused: false },
    { label: 'Fable reset', count: 3, usable: 0, expiresAt: hoursFromNow(400), paused: false },
  ] } }];
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => value } });
  act(() => openUsage());
  const table = await slot.findByRole('table', { name: 'Claude saved resets' });
  expect(table.closest('section')?.getAttribute('aria-label')).toBe('Claude · Work');
  expect(slot.getByRole('row', { name: /^Weekly reset: 1 saved\. Expires in 2d 0h/ }).querySelector('[data-tone="warning"]')).toBeTruthy();
  expect(slot.getByRole('row', { name: /^Fable reset: 3 saved/ }).textContent).toContain('0 usable now');
  expect(slot.getByRole('row', { name: /^Weekly reset: 1 saved/ }).textContent).toContain('1 saved');
  expect(slot.getByRole('row', { name: /^Fable reset: 3 saved/ }).textContent).toContain('3 saved');
  expect(table.querySelector('[title*="Returns weekly Fable usage"]')).toBeTruthy();
  expect(slot.getAllByRole('table', { name: 'Claude saved resets' })).toHaveLength(1);
});

test('Claude distinguishes unavailable reset data from a known empty balance', async () => {
  const app = await load();
  const value = structuredClone(inspect());
  value.claudeResets = [
    { accountId: 'Claude:Work', profileId: 'work', reading: { status: 'ok', observedAt: NOW.getTime(), groups: [] } },
    { accountId: 'Claude:Spare', profileId: 'spare', reading: { status: 'unavailable', message: 'Machine is offline.' } },
  ];
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => value } });
  act(() => openUsage());
  const table = await slot.findByRole('table', { name: 'Claude saved resets' });
  expect(table.textContent).toContain('Machine is offline.');
  expect(table.closest('section')?.getAttribute('aria-label')).toBe('Claude · Spare');
  expect(table.textContent).not.toContain('0 saved');
});

test('a signed-out Codex login shows one heading, a warning and a quiet stale note', async () => {
  const app = await load();
  const value = structuredClone(inspect());
  const machine = value.snapshot.machines[0]!;
  machine.providers = [{ ...machine.providers[0]!, id: 'provider-codex:["host-one","codex"]', accountLabel: null, usage: { status: 'expired' } }];
  const credits = value.resetCredits[0]!.reading;
  if (credits.status === 'ok') { credits.observedAt = NOW.getTime() - 51 * 60_000; credits.message = 'Collector kept the cached reading.'; }
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => value } });
  act(() => openUsage());
  const region = await slot.findByRole('region', { name: 'Codex · Codex' });
  expect(region.querySelector('.au-account-heading')).toBeNull();
  expect(slot.getByText('Session expired').dataset.tone).toBe('warning');
  expect(slot.getByRole('table', { name: 'Codex reset credits' })).toBeTruthy();
  expect(region.textContent).toContain('51m ago · updates after sign-in');
  expect(region.textContent).not.toContain('CLI login');
  expect(region.textContent).not.toContain('Collector');
  expect(region.querySelector('[data-stale]')).toBeNull();
});

test('closing after a responsive header remount returns focus to the same thread\'s replacement badge', async () => {
  const app = await load();
  const props = { threadId: 'thread-one', projectId: 'project-one', isCompactViewport: false };
  const originSlot = renderSlot(badge(app), props, { rpc: { 'usage.header': async () => header } });
  const origin = await originSlot.findByRole('button', { name: /^Open all agent usage/ });
  const overlay = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => inspect() } });
  origin.focus();
  act(() => openUsage());
  const dialog = await overlay.findByRole('dialog');
  originSlot.unmount();
  const replacementSlot = renderSlot(badge(app), { ...props, isCompactViewport: true },
    { rpc: { 'usage.header': async () => header } });
  const replacement = await replacementSlot.findByRole('button', { name: /^Open all agent usage/ });
  fireEvent.keyDown(dialog, { key: 'q' });
  await waitFor(() => expect(document.activeElement).toBe(replacement));
});

test('a calm fresh window shows its reset on one line and keeps its pace for screen readers', async () => {
  const app = await load();
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => inspect() } });
  act(() => openUsage());
  const region = await slot.findByRole('region', { name: 'Codex · Personal' });
  const row = await slot.findByRole('row', { name: /^Weekly: 6% used\. Under pace\./ });
  expect(row.textContent).not.toContain('Under pace');
  expect(region.textContent).not.toMatch(/Read /);
});

test('old readings suppress projections and do not become fresh when the panel loads', async () => {
  const app = await load();
  const value = inspect({ machines: [{ ...snapshot.machines[0]!, providers: [account('Codex', 'Personal',
    [{ label: '5-hour', period: 'five-hour', usedPercent: 90, resetsAt: hoursFromNow(2), cost: null }])] }] });
  value.readings[0]!.observedAt = NOW.getTime() - 3_600_000;
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => value } });
  act(() => openUsage());
  const region = await slot.findByRole('region', { name: 'Codex · Personal' });
  expect(region.textContent).toContain('Read 1h 0m ago');
  expect(slot.getByRole('row', { name: /Cached reading/ })).toBeTruthy();
  expect(region.textContent).not.toContain('runs out');
  expect(slot.queryByText('Updated just now')).toBeNull();
});

test('unknown reading ages and unavailable reset credits are explicit', async () => {
  const app = await load();
  const value = inspect();
  value.readings = [];
  value.resetCredits[0]!.reading = { status: 'unavailable', message: 'Machine is offline.' };
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => value } });
  act(() => openUsage());
  const region = await slot.findByRole('region', { name: 'Codex · Personal' });
  expect(region.textContent).toContain('Reading time unavailable');
  expect((await slot.findByRole('table', { name: 'Codex reset credits' })).textContent).toContain('Machine is offline.');
});

test('Amp displays native credit text without a percentage and refreshes independently of quota loading', async () => {
  const app = await load();
  const requests: boolean[] = [];
  const slot = renderSlot(overview(app), {}, { rpc: {
    'usage.inspection': async () => inspect(),
    'usage.amp': async input => {
      requests.push(usageContract['usage.amp'].input.parse(input).refresh);
      return { machines: [{ hostId: 'host-one', hostName: 'Laptop', message: null,
        reading: { status: 'ok', text: 'Paid credits: $12.50\nWorkspace balance: $25', observedAt: NOW.getTime() } }] };
    },
  } });
  await act(async () => openUsage());
  const amp = await slot.findByRole('region', { name: 'Amp usage' });
  expect(amp.textContent).toContain('Paid credits: $12.50');
  expect(amp.textContent).not.toContain('%');
  await waitFor(() => expect(slot.getByRole('button', { name: 'Refresh' }).hasAttribute('disabled')).toBe(false));
  fireEvent.click(slot.getByRole('button', { name: 'Refresh' }));
  await waitFor(() => expect(requests).toEqual([false, true]));
});

test('Amp failures stay explicit without hiding other provider quotas', async () => {
  const app = await load();
  const slot = renderSlot(overview(app), {}, { rpc: {
    'usage.inspection': async () => inspect(),
    'usage.amp': async () => ({ machines: [{ hostId: 'host-one', hostName: 'Laptop', message: 'Native command failed',
      reading: { status: 'unavailable', message: 'Native command failed' } }] }),
  } });
  await act(async () => openUsage());
  expect(await slot.findByText('Native command failed')).toBeTruthy();
  expect(await slot.findByRole('heading', { name: 'Codex' })).toBeTruthy();
});

test('Amp presents a clear account, remaining balance and credit settings link', async () => {
  const app = await load();
  const slot = renderSlot(overview(app), {}, { rpc: {
    'usage.inspection': async () => inspect(),
    'usage.amp': async () => ({ machines: [{ hostId: 'host-one', hostName: 'Laptop', message: null,
      reading: { status: 'ok', text: 'Signed in as member@example.com\n**Individual credits:** $9.81 remaining (set up auto-reload to avoid running out) - https://ampcode.com/settings\n## How Usage Is Charged\n- Self-hosted orbs: free.\n# Run `amp usage --details` for more detailed information.\nBilling is suspended.', observedAt: NOW.getTime() } }] }),
  } });
  await act(async () => openUsage());
  const amp = await slot.findByRole('region', { name: 'Amp usage' });
  await slot.findByText('$9.81');
  expect(amp.textContent).toContain('member@example.com');
  expect(amp.textContent).toContain('Individual credits');
  expect(amp.textContent).toContain('remaining');
  expect(amp.textContent).not.toContain('Signed in as');
  expect(amp.textContent).not.toContain('auto-reload');
  expect(amp.textContent).not.toContain('**');
  expect(amp.textContent).not.toContain('How Usage Is Charged');
  expect(amp.textContent).not.toContain('Self-hosted orbs');
  expect(amp.textContent).not.toContain('amp usage --details');
  expect(amp.textContent).toContain('Billing is suspended.');
  expect(amp.querySelector('.bbp-meter')).toBeNull();
  expect(slot.getByRole('link', { name: 'Manage credits' }).getAttribute('href')).toBe('https://ampcode.com/settings');
});

test('Amp with no reporting machine says so under its heading', async () => {
  const app = await load();
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => inspect(), 'usage.amp': async () => ({ machines: [] }) } });
  act(() => openUsage());
  const amp = await slot.findByRole('region', { name: 'Amp usage' });
  await waitFor(() => expect(amp.textContent).toContain('No machine reported Amp usage.'));
});

for (const first of ['amp', 'quotas'] as const) {
  test(`loading stays coordinated when ${first} finishes first`, async () => {
    const app = await load();
    let finishQuotas!: (value: Inspection) => void;
    let finishAmp!: (value: { machines: [] }) => void;
    const slot = renderSlot(overview(app), {}, { rpc: {
      'usage.inspection': () => new Promise<Inspection>(resolve => { finishQuotas = resolve; }),
      'usage.amp': () => new Promise<{ machines: [] }>(resolve => { finishAmp = resolve; }),
    } });
    await act(async () => openUsage());
    await act(async () => { if (first === 'amp') finishAmp({ machines: [] }); else finishQuotas(inspect()); });
    expect(slot.getByRole('button', { name: 'Refresh' }).hasAttribute('disabled')).toBe(true);
    if (first === 'amp') expect(slot.queryByRole('region', { name: 'Amp usage' })).toBeNull();
    else expect(slot.getByRole('region', { name: 'Codex · Personal' })).toBeTruthy();
    await act(async () => { if (first === 'amp') finishQuotas(inspect()); else finishAmp({ machines: [] }); });
    expect(slot.getByRole('button', { name: 'Refresh' }).hasAttribute('disabled')).toBe(false);
  });
}

test('fresh quotas appear before reset details finish', async () => {
  const app = await load();
  let finish!: (value: Inspection) => void;
  let requestId = 'missing-request';
  const full = inspect();
  const quotas = { snapshot: full.snapshot, readings: full.readings };
  const slot = renderSlot(overview(app), {}, { rpc: {
    'usage.inspection': input => new Promise<Inspection>(resolve => {
      requestId = usageQuotasEventSchema.parse(input).requestId;
      finish = resolve;
    }),
    'usage.quotas': async () => quotas,
    'usage.amp': async () => ({ machines: [] }),
  } });
  await act(async () => openUsage());
  await slot.behavior.emitRealtime('usage.quotas', { requestId: crypto.randomUUID() });
  expect(slot.queryByRole('region', { name: 'Codex · Personal' })).toBeNull();
  await slot.behavior.emitRealtime('usage.quotas', { requestId });
  expect(await slot.findByRole('region', { name: 'Codex · Personal' })).toBeTruthy();
  expect(slot.getByRole('button', { name: 'Refresh' }).hasAttribute('disabled')).toBe(true);
  await act(async () => finish(full));
  expect(slot.getByRole('button', { name: 'Refresh' }).hasAttribute('disabled')).toBe(false);
});

test('a refresh keeps saved resets and their open list while fresh quotas arrive first', async () => {
  const app = await load();
  let finish = (_value: Inspection) => {};
  let requestId = '';
  const full: Inspection = { ...inspect(), claudeResets: [{ accountId: 'Claude:Work', profileId: 'work', reading: { status: 'ok',
    observedAt: NOW.getTime(), groups: [{ label: 'Weekly reset', count: 1, usable: 1, expiresAt: hoursFromNow(200), paused: false }] } }] };
  const fresh = { snapshot: { machines: [{ ...snapshot.machines[0]!, providers: snapshot.machines[0]!.providers.map(provider =>
    provider.accountLabel === 'Personal' ? account('Codex', 'Personal', [{ ...header.windows[0]!, usedPercent: 44 }]) : provider) }] }, readings: full.readings };
  const slot = renderSlot(overview(app), {}, { rpc: {
    'usage.inspection': input => {
      const first = requestId === '';
      requestId = usageQuotasEventSchema.parse(input).requestId;
      if (first) return full;
      return new Promise<Inspection>(resolve => { finish = resolve; });
    },
    'usage.quotas': async () => fresh,
    'usage.amp': async () => ({ machines: [] }),
  } });
  await act(async () => openUsage());
  fireEvent.click(await slot.findByRole('button', { name: /^Expires in/ }));
  await waitFor(() => expect(slot.getByRole('button', { name: 'Refresh' }).hasAttribute('disabled')).toBe(false));
  await act(async () => { fireEvent.click(slot.getByRole('button', { name: 'Refresh' })); });
  await slot.behavior.emitRealtime('usage.quotas', { requestId });
  expect(await slot.findByRole('row', { name: /^Weekly: 44% used/ })).toBeTruthy();
  expect(slot.getByRole('button', { name: 'Refresh' }).hasAttribute('disabled')).toBe(true);
  expect(slot.getByRole('row', { name: /^Weekly reset: 1 saved/ })).toBeTruthy();
  expect(slot.getByRole('button', { name: /^Expires in/ }).getAttribute('aria-expanded')).toBe('true');
  // The finished inspection is what may remove them.
  await act(async () => finish({ ...full, ...fresh, claudeResets: [], resetCredits: [] }));
  expect(slot.queryByRole('row', { name: /^Weekly reset: 1 saved/ })).toBeNull();
  expect(slot.queryByRole('button', { name: /^Expires in/ })).toBeNull();
});

test('saved figures show while the live reading collects, then give way to it', async () => {
  const app = await load();
  let finishQuotas!: (value: Inspection) => void;
  const live = { machines: [{ ...snapshot.machines[0]!, providers: [snapshot.machines[0]!.providers[1]!] }] };
  const slot = renderSlot(overview(app), {}, { rpc: {
    'usage.saved': async () => inspect(),
    'usage.inspection': () => new Promise<Inspection>(resolve => { finishQuotas = resolve; }),
    'usage.amp': async () => ({ machines: [] }),
  } });
  await act(async () => openUsage());
  expect(slot.getByRole('region', { name: 'Codex · Personal' })).toBeTruthy();
  expect(slot.getByText('Refreshing…')).toBeTruthy();
  await act(async () => finishQuotas(inspect(live)));
  expect(slot.queryByRole('region', { name: 'Codex · Personal' })).toBeNull();
});

test('a saved reading that arrives after the live one is ignored', async () => {
  const app = await load();
  let finishSaved!: (value: Inspection) => void;
  const live = { machines: [{ ...snapshot.machines[0]!, providers: [snapshot.machines[0]!.providers[1]!] }] };
  const slot = renderSlot(overview(app), {}, { rpc: {
    'usage.saved': () => new Promise<Inspection>(resolve => { finishSaved = resolve; }),
    'usage.inspection': async () => inspect(live),
    'usage.amp': async () => ({ machines: [] }),
  } });
  await act(async () => openUsage());
  await act(async () => finishSaved(inspect()));
  expect(slot.queryByRole('region', { name: 'Codex · Personal' })).toBeNull();
});


test.each(['expired', 'unauthenticated'] as const)('%s Claude login shows one action and offline accounts retain their CLI hint', async status => {
  const app = await load();
  const expired = { ...snapshot.machines[0]!.providers[1]!, providerId: 'claude-code', accountLabel: 'Default',
    id: 'claude-profiles:["host-one","~/.claude-profiles/code","default"]', usage: { status },
    signInHint: 'Run `claude` on the machine to sign in.', expiredHint: 'Your Claude session expired. Run `claude`, then reload.' };
  const offline = { ...expired, id: 'claude-profiles:["offline","~/.claude-profiles/code","work"]', accountLabel: 'Work' };
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => inspect({ machines: [
    { ...snapshot.machines[0]!, providers: [expired, { ...expired, id: 'codex', providerId: 'codex', accountLabel: 'Codex' },
      { ...expired, id: 'provider-codex:["host-one","codex"]', providerId: 'codex', accountLabel: 'Codex CLI' }] },
    { ...snapshot.machines[0]!, id: 'offline', status: 'disconnected', providers: [offline] },
  ] }) } });
  act(() => openUsage());
  expect((await slot.findByRole('button', { name: 'Sign in again to Work' })).hasAttribute('disabled')).toBe(true);
  expect(slot.queryByRole('button', { name: 'Sign in again to Codex' })).toBeNull();
  expect(slot.getByRole('button', { name: 'Sign in again to Codex CLI' }).hasAttribute('disabled')).toBe(false);
  const online = slot.getByRole('region', { name: 'Claude · Default' });
  expect(online.textContent).toContain(status === 'expired' ? 'Session expired' : 'Not signed in');
  expect(online.textContent).not.toContain('Run `claude`');
  expect(slot.getByRole('region', { name: 'Claude · Work' }).textContent).toContain('Run `claude`');
  fireEvent.click(slot.getByRole('button', { name: 'Sign in again to Default' }));
  expect(slot.inspection.navigateCalls).toContainEqual({ method: 'toPluginPanel', path: 'claude-login', options: {
    subPath: JSON.stringify({ hostId: 'host-one', accountId: expired.id }),
  } });
  await waitFor(() => expect(slot.queryByRole('dialog')).toBeNull());
});

test.each([
  { usage: { status: 'unauthenticated' }, action: 'Sign in to Antigravity' },
  { usage: { status: 'expired' }, action: 'Sign in again to Antigravity' },
  { usage: null, action: null },
  { usage: { status: 'error', message: 'Quota unavailable' }, action: null },
  { usage: account('Antigravity', 'Default', []).usage, action: null },
] as const)('Antigravity sign-in follows the authentication result $usage', async ({ usage, action }) => {
  const app = await load();
  const accountId = 'claude-profiles:["antigravity","host-one"]';
  const provider = { ...account('Antigravity', 'Antigravity', []), id: accountId, providerId: 'acp-antigravity',
    usage: usage ? { ...usage } : null };
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => inspect({
    machines: [{ ...snapshot.machines[0]!, providers: [provider] }],
  }) } });
  act(() => openUsage());
  await slot.findByRole('region', { name: 'Antigravity · Antigravity' });
  if (!action) {
    expect(slot.queryByRole('button', { name: /^Sign in/ })).toBeNull();
    return;
  }
  fireEvent.click(slot.getByRole('button', { name: action }));
  expect(slot.inspection.navigateCalls).toContainEqual({ method: 'toPluginPanel', path: 'claude-login',
    options: { subPath: JSON.stringify({ hostId: 'host-one', accountId }) } });
});

test.each([
  { id: 'claude-profiles:["grok","host-one"]', usage: { status: 'unauthenticated' }, action: 'Sign in to Grok Build' },
  { id: 'provider-acp:["host-one","acp-grok"]', usage: { status: 'expired' }, action: 'Sign in again to Grok Build' },
  { id: 'claude-profiles:["grok","host-one"]', usage: { status: 'error', message: 'Quota unavailable' }, action: null },
] as const)('Grok Build sign-in follows the authentication result $usage for $id', async ({ id, usage, action }) => {
  const app = await load();
  const provider = { ...account('Grok Build', 'Grok Build', []), id, providerId: 'acp-grok',
    accountLabel: null, usage: { ...usage } };
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => inspect({
    machines: [{ ...snapshot.machines[0]!, providers: [provider] }],
  }) } });
  act(() => openUsage());
  await slot.findByRole('region', { name: 'Grok Build · Grok Build' });
  if (!action) {
    expect(slot.queryByRole('button', { name: /^Sign in/ })).toBeNull();
    return;
  }
  fireEvent.click(slot.getByRole('button', { name: action }));
  expect(slot.inspection.navigateCalls).toContainEqual({ method: 'toPluginPanel', path: 'claude-login',
    options: { subPath: JSON.stringify({ hostId: 'host-one', accountId: id }) } });
});

test('multiline provider error dumps compact to one line with the full text on hover', async () => {
  const app = await load();
  const raw = "grok whoami printed an unexpected answer: error: unexpected argument '--format' found\n\n  tip: a similar argument exists: '--effort'\n\nUsage: grok --reasoning-effort <EFFORT> <PROMPT>...";
  const provider = { ...account('Grok Build', 'Grok Build', []), id: 'provider-acp:["host-one","acp-grok"]',
    providerId: 'acp-grok', accountLabel: null, usage: { status: 'error' as const, message: raw } };
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => inspect({
    machines: [{ ...snapshot.machines[0]!, providers: [provider] }],
  }) } });
  act(() => openUsage());
  const region = await slot.findByRole('region', { name: 'Grok Build · Grok Build' });
  const note = region.querySelector('.au-note');
  expect(note?.textContent).toBe("grok whoami printed an unexpected answer: error: unexpected argument '--format' found");
  expect(note?.getAttribute('title')).toBe(raw);
});

test.each(['expired', 'unauthenticated'] as const)('%s OpenCode account opens sign-in from Agent usage', async status => {
  const app = await load();
  const accountId = 'provider-acp:["host-one","acp-opencode"]';
  const account = { ...snapshot.machines[0]!.providers[0]!, id: accountId,
    providerId: 'acp-opencode', displayName: 'OpenCode', accountLabel: null, usage: { status } };
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => inspect({
    machines: [{ ...snapshot.machines[0]!, providers: [account] }],
  }) } });
  act(() => openUsage());
  const connect = await slot.findByRole('button', { name: 'Connect Go' });
  expect(connect.closest('.au-account')?.textContent).toContain('Go usage unavailable');
  fireEvent.click(connect);
  expect(slot.inspection.navigateCalls).toContainEqual({ method: 'toPluginPanel', path: 'claude-login',
    options: { subPath: JSON.stringify({ hostId: 'host-one', accountId }) } });
});

test('OpenCode sign-in opens its terminal and refreshes usage after success', async () => {
  const app = await load();
  const page = app.navPanels.find(panel => panel.id === 'claude-login');
  if (!page) throw new Error('Missing sign-in page');
  const target = { hostId: 'host-one', accountId: 'provider-acp:["host-one","acp-opencode"]' };
  const calls: unknown[] = [];
  const slot = renderSlot(page, { subPath: encodeURIComponent(JSON.stringify(target)) }, {
    rpc: { 'usage.login': async input => { calls.push(input); return { terminalId: 'login-terminal' }; },
      'usage.inspection': async () => inspect({ machines: [{ ...snapshot.machines[0]!, providers: [{
        ...snapshot.machines[0]!.providers[0]!, id: target.accountId, providerId: 'acp-opencode', displayName: 'OpenCode',
      }] }] }) },
    sdk: { terminals: { get: async () => terminal(0) } }, openTerminal: () => true,
  });
  await waitFor(() => expect(slot.getByRole('status').textContent).toBe('Signed in. Usage refreshed.'));
  expect(calls).toEqual([target]);
  expect(slot.queryByRole('button', { name: 'Use browser instead' })).toBeNull();
  expect(slot.inspection.navigateCalls).toContainEqual({ method: 'experimental_openTerminal',
    options: { terminalId: 'login-terminal' } });
});

test('OpenCode sign-in explains browser approval from another device before the terminal finishes', async () => {
  const app = await load();
  const page = app.navPanels.find(panel => panel.id === 'claude-login');
  if (!page) throw new Error('Missing sign-in page');
  const target = { hostId: 'host-one', accountId: 'provider-acp:["host-one","acp-opencode"]' };
  const slot = renderSlot(page, { subPath: encodeURIComponent(JSON.stringify(target)) }, {
    rpc: { 'usage.login': async () => ({ terminalId: 'login-terminal' }) },
    sdk: { terminals: { get: async () => ({ ...terminal(0), status: 'running' as const, exitCode: null, closeReason: null }) } },
    openTerminal: () => true,
  });
  await waitFor(() => expect(slot.getByRole('status').textContent).toContain('Open the link in the terminal on any device'));
  expect(slot.container.textContent).toContain('Credentials stay on that machine');
  expect(slot.container.textContent).not.toContain('API key');
  expect(slot.container.textContent).toContain('terminal');
});

test.each(['expired', 'unauthenticated', 'error', 'missing', 'offline'] as const)(
  'OpenCode keeps sign-in successful when refreshed usage is %s', async status => {
    const app = await load();
    const page = app.navPanels.find(panel => panel.id === 'claude-login');
    if (!page) throw new Error('Missing sign-in page');
    const target = { hostId: 'host-one', accountId: 'provider-acp:["host-one","acp-opencode"]' };
    const provider = { ...snapshot.machines[0]!.providers[0]!, id: target.accountId, providerId: 'acp-opencode',
      usage: status === 'error' ? { status, message: 'Service unavailable' } : status === 'missing' || status === 'offline' ? null : { status } };
    const slot = renderSlot(page, { subPath: encodeURIComponent(JSON.stringify(target)) }, {
      rpc: { 'usage.login': async () => ({ terminalId: 'login-terminal' }),
        'usage.inspection': async () => {
          if (status === 'offline') throw new Error('Usage service offline');
          return inspect({ machines: [{ ...snapshot.machines[0]!, providers: status === 'missing' ? [] : [provider] }] });
        } },
      sdk: { terminals: { get: async () => terminal(0) } }, openTerminal: () => true,
    });
    await waitFor(() => expect(slot.getByRole('status').textContent).toBe('Signed in. Go usage is unavailable in BB.'));
    expect(slot.queryByRole('alert')).toBeNull();
    expect(slot.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(slot.getByRole('link', { name: 'Open Go usage in Console' }).getAttribute('href')).toBe('https://opencode.ai/console');
    expect(slot.getByRole('status').textContent).not.toContain('Signed in. Usage refreshed.');
    expect(slot.getByRole('button', { name: 'Refresh Go usage' })).toBeTruthy();
    expect(slot.queryByRole('dialog', { name: 'Agent usage' })).toBeNull();
  });

test('OpenCode can refresh Go usage without starting another sign-in', async () => {
  const app = await load();
  const page = app.navPanels.find(panel => panel.id === 'claude-login');
  if (!page) throw new Error('Missing sign-in page');
  const target = { hostId: 'host-one', accountId: 'provider-acp:["host-one","acp-opencode"]' };
  let allowed = false;
  let logins = 0;
  const slot = renderSlot(page, { subPath: encodeURIComponent(JSON.stringify(target)) }, {
    rpc: { 'usage.login': async () => { logins++; return { terminalId: 'login-terminal' }; },
      'usage.inspection': async () => inspect({ machines: [{ ...snapshot.machines[0]!, providers: [{
        ...snapshot.machines[0]!.providers[0]!, id: target.accountId, providerId: 'acp-opencode',
        usage: allowed ? snapshot.machines[0]!.providers[0]!.usage : { status: 'expired' },
      }] }] }) },
    sdk: { terminals: { get: async () => terminal(0) } }, openTerminal: () => true,
  });
  const recheck = await slot.findByRole('button', { name: 'Refresh Go usage' });
  allowed = true;
  fireEvent.click(recheck);
  await waitFor(() => expect(slot.getByRole('status').textContent).toBe('Signed in. Usage refreshed.'));
  expect(logins).toBe(1);
  expect(slot.queryByRole('alert')).toBeNull();
});

const loginTarget = encodeURIComponent(JSON.stringify({ hostId: 'host-one', accountId: 'provider-claude-code:["host-one","claude-code"]' }));
const terminal = (exitCode: number) => ({ id: 'login-terminal', status: 'exited' as const, exitCode,
  hostId: 'host-one', environmentId: null, threadId: null, initialCwd: '/home/user', title: 'Claude sign-in',
  cols: 100, rows: 30, createdAt: 0, updatedAt: 0, lastUserInputAt: null, closeReason: 'process-exit' as const });

for (const success of [true, false]) test(`sign-in ${success ? 'success refreshes usage' : 'failure keeps the error visible without refreshing'}`, async () => {
  const app = await load();
  const page = app.navPanels.find(panel => panel.id === 'claude-login');
  if (!page) throw new Error('Missing sign-in page');
  const refreshes: unknown[] = [];
  const slot = renderSlot(page, { subPath: loginTarget }, {
    rpc: { 'usage.login': async () => ({ terminalId: 'login-terminal' }),
      'usage.inspection': async input => { refreshes.push(input); return inspect(); } },
    sdk: { terminals: { get: async () => terminal(success ? 0 : 1) } },
    openTerminal: () => true,
  });
  if (success) {
    await waitFor(() => expect(slot.getByRole('status').textContent).toBe('Signed in. Usage refreshed.'));
    expect(refreshes).toEqual([{ refresh: true }]);
  } else {
    expect((await slot.findByRole('alert')).textContent).toContain('Sign-in did not finish');
    expect(slot.getByRole('status').textContent).toBe('Claude sign-in stopped.');
    expect(refreshes).toEqual([]);
    expect(slot.getByRole('button', { name: 'Try again' })).toBeTruthy();
  }
  expect(slot.inspection.navigateCalls).toContainEqual({ method: 'experimental_openTerminal', options: { terminalId: 'login-terminal' } });
});


test('a sign-in that cannot start says so instead of still opening', async () => {
  const app = await load();
  const page = app.navPanels.find(panel => panel.id === 'claude-login');
  if (!page) throw new Error('Missing sign-in page');
  const slot = renderSlot(page, { subPath: loginTarget }, {
    rpc: { 'usage.login': async () => { throw new Error('Machine offline'); } }, openTerminal: () => true,
  });
  expect((await slot.findByRole('alert')).textContent).toBe('Machine offline');
  expect(slot.getByRole('status').textContent).toBe('Claude sign-in did not start.');
  expect(slot.getByRole('button', { name: 'Try again' })).toBeTruthy();
});

test('a refused terminal still finishes sign-in once Show terminal opens it', async () => {
  const app = await load();
  const page = app.navPanels.find(panel => panel.id === 'claude-login');
  if (!page) throw new Error('Missing sign-in page');
  let shown = false;
  let status: 'running' | 'exited' = 'running';
  const slot = renderSlot(page, { subPath: loginTarget }, {
    rpc: { 'usage.login': async () => ({ terminalId: 'login-terminal' }), 'usage.inspection': async () => inspect() },
    sdk: { terminals: { get: async () => status === 'exited' ? terminal(0) : { ...terminal(0), status, exitCode: null, closeReason: null } } },
    openTerminal: () => shown,
  });
  expect((await slot.findByRole('alert')).textContent).toContain('BB could not show the sign-in terminal');
  expect(slot.getByRole('status').textContent).toBe('Complete Claude sign-in in the terminal and browser.');
  shown = true;
  fireEvent.click(slot.getByRole('button', { name: 'Show terminal' }));
  await waitFor(() => expect(slot.queryByRole('alert')).toBeNull());
  status = 'exited';
  await waitFor(() => expect(slot.getByRole('status').textContent).toBe('Signed in. Usage refreshed.'), { timeout: 3000 });
});

test('a terminal refused twice keeps the login and ends signed in without a retry offer', async () => {
  const app = await load();
  const page = app.navPanels.find(panel => panel.id === 'claude-login');
  if (!page) throw new Error('Missing sign-in page');
  let status: 'running' | 'exited' = 'running';
  const slot = renderSlot(page, { subPath: loginTarget }, {
    rpc: { 'usage.login': async () => ({ terminalId: 'login-terminal' }), 'usage.inspection': async () => inspect() },
    sdk: { terminals: { get: async () => status === 'exited' ? terminal(0) : { ...terminal(0), status, exitCode: null, closeReason: null } } },
    openTerminal: () => false,
  });
  await slot.findByRole('alert');
  fireEvent.click(slot.getByRole('button', { name: 'Show terminal' }));
  await waitFor(() => expect(slot.inspection.navigateCalls.filter(call => call.method === 'experimental_openTerminal')).toHaveLength(2));
  expect(slot.getAllByRole('alert').map(alert => alert.textContent)).toEqual(['BB could not show the sign-in terminal. Use Show terminal to try again.']);
  expect(slot.queryByRole('button', { name: 'Try again' })).toBeNull();
  status = 'exited';
  await waitFor(() => expect(slot.getByRole('status').textContent).toBe('Signed in. Usage refreshed.'), { timeout: 3000 });
  expect(slot.queryByRole('alert')).toBeNull();
  expect(slot.queryByRole('button', { name: 'Try again' })).toBeNull();
});

test('a finished sign-in drops Show terminal and a failed one says its terminal has closed', async () => {
  const app = await load();
  const page = app.navPanels.find(panel => panel.id === 'claude-login');
  if (!page) throw new Error('Missing sign-in page');
  const done = renderSlot(page, { subPath: loginTarget }, {
    rpc: { 'usage.login': async () => ({ terminalId: 'login-terminal' }), 'usage.inspection': async () => inspect() },
    sdk: { terminals: { get: async () => terminal(0) } }, openTerminal: () => true,
  });
  await waitFor(() => expect(done.getByRole('status').textContent).toBe('Signed in. Usage refreshed.'));
  expect(done.queryByRole('button', { name: 'Show terminal' })).toBeNull();
  done.lifecycle.unmount();
  let opens = 0;
  const failed = renderSlot(page, { subPath: loginTarget }, {
    rpc: { 'usage.login': async () => ({ terminalId: 'login-terminal' }) },
    sdk: { terminals: { get: async () => terminal(1) } }, openTerminal: () => opens++ === 0,
  });
  await waitFor(() => expect(failed.getByRole('status').textContent).toBe('Claude sign-in stopped.'));
  fireEvent.click(failed.getByRole('button', { name: 'Show terminal' }));
  await waitFor(() => expect(failed.getAllByRole('alert').map(alert => alert.textContent)).toContain('BB could not show the sign-in terminal. It has closed.'));
});

test('a machine disconnect while the terminal is hidden shows one alert', async () => {
  const app = await load();
  const page = app.navPanels.find(panel => panel.id === 'claude-login');
  if (!page) throw new Error('Missing sign-in page');
  const slot = renderSlot(page, { subPath: loginTarget }, {
    rpc: { 'usage.login': async () => ({ terminalId: 'login-terminal' }) },
    sdk: { terminals: { get: async () => ({ ...terminal(0), status: 'disconnected' as const, exitCode: null, closeReason: null }) } },
    openTerminal: () => false,
  });
  await waitFor(() => expect(slot.getByRole('status').textContent).toBe('Claude sign-in stopped.'));
  expect(slot.getAllByRole('alert').map(alert => alert.textContent)).toEqual(['The sign-in machine disconnected. Reconnect it, then try again.']);
});

test('a usage refresh failure after sign-in does not offer another login', async () => {
  const app = await load();
  const page = app.navPanels.find(panel => panel.id === 'claude-login');
  if (!page) throw new Error('Missing sign-in page');
  const slot = renderSlot(page, { subPath: loginTarget }, {
    rpc: { 'usage.login': async () => ({ terminalId: 'login-terminal' }),
      'usage.inspection': async () => { throw new Error('Quota unavailable'); } },
    sdk: { terminals: { get: async () => terminal(0) } }, openTerminal: () => true,
  });
  await waitFor(() => expect(slot.getByRole('status').textContent).toBe('Signed in. Open Agent usage to retry the usage refresh.'));
  expect(slot.queryByRole('button', { name: 'Try again' })).toBeNull();
  expect(slot.getByRole('button', { name: 'Agent usage' })).toBeTruthy();
});

test('Grok Build sign-in starts with a device code and can switch to the account machine browser', async () => {
  const app = await load();
  const page = app.navPanels.find(panel => panel.id === 'claude-login');
  if (!page) throw new Error('Missing sign-in page');
  const calls: unknown[] = [];
  const grokTarget = encodeURIComponent(JSON.stringify({ hostId: 'host-one', accountId: 'claude-profiles:["grok","host-one"]' }));
  const slot = renderSlot(page, { subPath: grokTarget }, {
    rpc: { 'usage.login': async input => { calls.push(input); return { terminalId: 'login-terminal' }; } },
    sdk: { terminals: { get: async () => ({ ...terminal(0), status: 'running' as const, exitCode: null, closeReason: null }) } },
    openTerminal: () => true,
  });
  await waitFor(() => expect(slot.getByRole('status').textContent).toContain('enter the code'));
  expect(calls).toEqual([{ hostId: 'host-one', accountId: 'claude-profiles:["grok","host-one"]', method: 'device' }]);
  fireEvent.click(slot.getByRole('button', { name: 'Use browser instead' }));
  await waitFor(() => expect(calls).toHaveLength(2));
  expect(calls[1]).toMatchObject({ method: 'browser' });
  await waitFor(() => expect(slot.getByRole('status').textContent).toContain('browser on the account machine'));
  expect(slot.getByRole('button', { name: 'Use a device code instead' })).toBeTruthy();
});

test('Codex sign-in starts with a device code and can switch to the account machine browser', async () => {
  const app = await load();
  const page = app.navPanels.find(panel => panel.id === 'claude-login');
  if (!page) throw new Error('Missing sign-in page');
  const calls: unknown[] = [];
  const codexTarget = encodeURIComponent(JSON.stringify({ hostId: 'host-one', accountId: 'provider-codex:["host-one","codex"]' }));
  const slot = renderSlot(page, { subPath: codexTarget }, {
    rpc: { 'usage.login': async input => { calls.push(input); return { terminalId: 'login-terminal' }; } },
    sdk: { terminals: { get: async () => ({ ...terminal(0), status: 'running' as const, exitCode: null, closeReason: null }) } },
    openTerminal: () => true,
  });
  await waitFor(() => expect(slot.getByRole('status').textContent).toContain('enter the code'));
  expect(slot.container.textContent).toContain('device code sign-in');
  expect(calls).toEqual([{ hostId: 'host-one', accountId: 'provider-codex:["host-one","codex"]', method: 'device' }]);
  fireEvent.click(slot.getByRole('button', { name: 'Use browser instead' }));
  await waitFor(() => expect(calls).toHaveLength(2));
  expect(calls[1]).toMatchObject({ method: 'browser' });
  await waitFor(() => expect(slot.getByRole('status').textContent).toContain('browser on the account machine'));
  expect(slot.getByRole('button', { name: 'Use a device code instead' })).toBeTruthy();
});

test('fields Claude reported but the parser could not read are named under that account only', async () => {
  const app = await load();
  const value = inspect();
  value.readings.find(reading => reading.accountId === 'Claude:Work')!.unread = ['copper_kite', 'limits.daily_burst'];
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => value } });
  act(() => openUsage());
  const note = await slot.findByText('Unread usage fields: copper_kite, limits.daily_burst');
  expect(note.closest('section')?.getAttribute('aria-label')).toBe('Claude · Work');
  expect(slot.queryAllByText(/Unread usage fields/u)).toHaveLength(1);
});

test('Codex auto-reset takes an explicit arm action and sends the chosen threshold to that machine', async () => {
  const app = await load();
  const armed = vi.fn(async () => ({ mode: 'once', trigger: 98, message: 'Armed.', review: false }));
  const slot = renderSlot(overview(app), {}, { rpc: {
    'usage.inspection': async () => inspect(),
    'codexReset.status': async () => ({ mode: 'off', trigger: 98, message: 'Disarmed.', review: false }),
    'codexReset.set': armed,
  } });
  act(() => openUsage());
  fireEvent.click(await slot.findByRole('button', { name: 'Auto-reset · Off' }));
  const threshold = slot.getByRole('spinbutton', { name: 'Usage threshold (%)' });
  expect((threshold as HTMLInputElement).value).toBe('98');
  expect(armed).not.toHaveBeenCalled();
  fireEvent.change(threshold, { target: { value: '101' } });
  expect((slot.getByRole('button', { name: 'Arm once' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(threshold, { target: { value: '98' } });
  fireEvent.click(slot.getByRole('button', { name: 'Arm once' }));
  await slot.findByRole('button', { name: 'Auto-reset · Armed once' });
  expect(armed).toHaveBeenCalledExactlyOnceWith({ hostId: 'host-one', action: { mode: 'once', trigger: 98 } });
});

test('Claude auto-reset is off until switched on, and the switch names its own account', async () => {
  const app = await load();
  const value = structuredClone(inspect());
  value.claudeResets = [{ accountId: 'Claude:Work', profileId: 'work', reading: { status: 'ok', observedAt: NOW.getTime(), groups: [] } }];
  const state = { profile: 'work', enabled: false, message: 'Off.', lastReset: null, unconfirmed: false };
  const set = vi.fn(async () => ({ ...state, enabled: true, message: 'On. Waiting for the next check.' }));
  const slot = renderSlot(overview(app), {}, { rpc: {
    'usage.inspection': async () => value, 'claudeReset.status': async () => state, 'claudeReset.set': set,
  } });
  act(() => openUsage());
  const toggle = await slot.findByRole('button', { name: 'Auto-reset for Work · Off' });
  expect(toggle.closest('section')?.getAttribute('aria-label')).toBe('Claude · Work');
  fireEvent.click(toggle);
  expect(set).not.toHaveBeenCalled();
  fireEvent.click(slot.getByRole('button', { name: 'Turn on' }));
  await slot.findByRole('button', { name: 'Auto-reset for Work · On' });
  expect(set).toHaveBeenCalledExactlyOnceWith({ hostId: 'host-one', profileId: 'work', enabled: true });
});

test('Claude auto-reset shows why it could not be switched on, and stays off', async () => {
  const app = await load();
  const value = structuredClone(inspect());
  value.claudeResets = [{ accountId: 'Claude:Work', profileId: 'work', reading: { status: 'ok', observedAt: NOW.getTime(), groups: [] } }];
  const slot = renderSlot(overview(app), {}, { rpc: {
    'usage.inspection': async () => value,
    'claudeReset.status': async () => ({ profile: 'work', enabled: false, message: 'Off.', lastReset: null, unconfirmed: false }),
    'claudeReset.set': async () => { throw new Error('This Claude login has expired or is signed out. Sign in again.'); },
  } });
  act(() => openUsage());
  fireEvent.click(await slot.findByRole('button', { name: 'Auto-reset for Work · Off' }));
  fireEvent.click(slot.getByRole('button', { name: 'Turn on' }));
  expect((await slot.findByRole('alert')).textContent).toContain('Sign in again');
  expect(slot.getByRole('alert').dataset.tone).toBe('critical');
  expect(slot.getByRole('button', { name: 'Auto-reset for Work · Off' })).toBeTruthy();
});

// Two of five hours remain, so 90% used runs out at 12:20. Half the week remains, so 64% used runs out in two days.
const running = [
  { label: '5-hour', period: 'five-hour' as const, usedPercent: 90, resetsAt: hoursFromNow(2), cost: null },
  { label: 'Weekly', period: 'week' as const, usedPercent: 64, resetsAt: hoursFromNow(84), cost: null },
];
const one = (windows: Header['windows']) => inspect({ machines: [{ ...snapshot.machines[0]!, providers: [account('Codex', 'Personal', windows)] }] });

test('a window that will run out is named once, beside the account, and its row shows the reset', async () => {
  const app = await load();
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => one(running) } });
  act(() => openUsage());
  const region = await slot.findByRole('region', { name: 'Codex · Personal' });
  const status = region.querySelector<HTMLElement>('.au-status');
  expect(status?.textContent).toMatch(/^5-hour out \d{1,2}:20( [AP]M)?$/);
  expect(status?.dataset.tone).toBe('critical');
  const row = slot.getByRole('row', { name: /^5-hour: 90% used\. At this pace, out/ });
  expect(row.querySelector('.au-row-detail')?.textContent).toBe('in 2h 0m');
  expect(row.querySelector('.au-row-detail')?.hasAttribute('data-tone')).toBe(false);
});

test('a second window that will run out keeps its run-out time in its own row', async () => {
  const app = await load();
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => one(running) } });
  act(() => openUsage());
  const detail = (await slot.findByRole('row', { name: /^Weekly: 64% used/ })).querySelector<HTMLElement>('.au-row-detail');
  expect(detail?.textContent).toMatch(/^Out \w+/);
  expect(detail?.dataset.tone).toBe('warning');
});

test('a full window says when its account is back', async () => {
  const app = await load();
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => inspect() } });
  act(() => openUsage());
  const status = (await slot.findByRole('region', { name: 'Claude · Work' })).querySelector<HTMLElement>('.au-status');
  expect(status?.textContent).toMatch(/^Weekly limit · back \w+/);
  expect(status?.dataset.tone).toBe('critical');
  expect(slot.getByRole('region', { name: 'Claude · Spare' }).querySelector('.au-status')).toBeNull();
});

test('a stale full reading shows its age and keeps its tone without claiming a limit', async () => {
  const app = await load();
  const value = one([{ label: '5-hour', period: 'five-hour', usedPercent: 100, resetsAt: hoursFromNow(0.4), cost: null }]);
  value.readings[0]!.observedAt = NOW.getTime() - 42 * 60_000;
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => value } });
  act(() => openUsage());
  const region = await slot.findByRole('region', { name: 'Codex · Personal' });
  const status = region.querySelector<HTMLElement>('.au-status');
  expect(status?.textContent).toBe('Read 42m ago');
  expect(status?.dataset.tone).toBe('warning');
  expect(status?.title).toBe(new Date(NOW.getTime() - 42 * 60_000).toLocaleString());
  expect(region.textContent).not.toMatch(/limit|\bout\b/i);
  const meter = region.querySelector<HTMLElement>('.bbp-meter');
  expect(meter?.dataset.tone).toBe('danger');
  expect(meter?.dataset.stale).toBe('true');
});

test('accounts of one provider share one heading', async () => {
  const app = await load();
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => inspect() } });
  act(() => openUsage());
  const provider = await slot.findByRole('region', { name: 'Claude' });
  expect(provider.querySelectorAll('h3')).toHaveLength(1);
  expect(provider.querySelectorAll('section.au-account')).toHaveLength(2);
});

test('an offline machine says why auto-reset cannot change and offers no button', async () => {
  const app = await load();
  const value = structuredClone(inspect());
  value.snapshot.machines[0]!.status = 'disconnected';
  value.claudeResets = [{ accountId: 'Claude:Work', profileId: 'work', reading: { status: 'ok', observedAt: NOW.getTime(), groups: [] } }];
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => value } });
  act(() => openUsage());
  await slot.findByRole('region', { name: 'Codex · Personal' });
  expect(slot.queryByRole('button', { name: /^Auto-reset/ })).toBeNull();
  expect(slot.getAllByText('Connect this machine to change auto-reset.')).toHaveLength(2);
});

test('a paused reset says so before its expiry', async () => {
  const app = await load();
  const value = structuredClone(inspect());
  value.claudeResets = [{ accountId: 'Claude:Work', profileId: 'work', reading: { status: 'ok', observedAt: NOW.getTime(), groups: [
    { label: 'Weekly reset', count: 1, usable: 0, expiresAt: hoursFromNow(220), paused: true },
    { label: 'Full reset', count: 1, usable: 0, expiresAt: null, paused: true },
  ] } }];
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => value } });
  act(() => openUsage());
  const row = await slot.findByRole('row', { name: 'Weekly reset: 1 saved. Expires in 9d 4h. Paused.' });
  expect(row.querySelector('.au-row-detail')?.textContent).toBe('Paused · 9d 4h');
  expect(slot.getByRole('row', { name: /^Full reset/ }).querySelector('.au-row-detail')?.textContent).toBe('Paused · Expiry unavailable');
});

test('the description shows while checking and stays for screen readers afterwards', async () => {
  const app = await load();
  let finish!: (value: Inspection) => void;
  const slot = renderSlot(overview(app), {}, { rpc: {
    'usage.inspection': () => new Promise<Inspection>(resolve => { finish = resolve; }), 'usage.amp': async () => ({ machines: [] }),
  } });
  await act(async () => openUsage());
  expect(slot.getByText('Checking providers…').className).not.toContain('sr-only');
  await act(async () => finish(inspect()));
  expect(slot.getByText('Quotas, resets and credits. Times are local.').className).toContain('sr-only');
  expect(slot.getByRole('button', { name: 'Close' }).title).toBe('Close (Esc or Q)');
});

test('an armed Codex reset shows its trigger in the row, and a failed check opens to its error', async () => {
  const app = await load();
  const status = vi.fn(async () => ({ mode: 'always', trigger: 'blocked', message: 'Armed.', review: false }));
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => inspect(), 'codexReset.status': status } });
  act(() => openUsage());
  const value = await slot.findByRole('button', { name: 'Auto-reset · Always armed' });
  expect(value.closest('.au-auto-reset')?.querySelector('.au-row-detail')?.textContent).toBe('when blocked');
  fireEvent.click(value);
  expect(Array.from(slot.getByRole('combobox', { name: 'Trigger' }).querySelectorAll('option'), option => option.textContent))
    .toEqual(['5-hour or weekly at', 'Codex blocks usage']);
  expect(slot.getByText('Applies to this machine’s Codex CLI login.')).toBeTruthy();
  slot.lifecycle.unmount();
  act(() => closeUsage());
  const failed = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => inspect(),
    'codexReset.status': async () => { throw new Error('Offline'); } } });
  act(() => openUsage());
  fireEvent.click(await failed.findByRole('button', { name: 'Auto-reset · Unavailable' }));
  expect(failed.getByRole('alert').textContent).toBe('Could not read auto-reset on this machine.');
  expect(failed.getByRole('alert').dataset.tone).toBe('critical');
});

test.each(['click', 'timer'] as const)('a %s refresh keeps focus in the dialog, so Q still closes it', async cause => {
  const app = await load();
  let finish: (() => void) | undefined;
  let reads = 0;
  if (cause === 'timer') vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.amp': async () => ({ machines: [] }),
    'usage.inspection': () => ++reads === 1 ? Promise.resolve(inspect()) : new Promise<Inspection>(resolve => { finish = () => resolve(inspect()); }) } });
  await act(async () => openUsage());
  const refresh = slot.getByRole('button', { name: 'Refresh' });
  refresh.focus();
  await act(async () => { if (cause === 'click') fireEvent.click(refresh); else vi.advanceTimersByTime(300_000); });
  expect(refresh.hasAttribute('disabled')).toBe(true);
  expect(document.activeElement).toBe(slot.getByRole('region', { name: 'Usage details' }));
  await act(async () => finish?.());
  fireEvent.keyDown(document.activeElement!, { key: 'q' });
  await waitFor(() => expect(slot.queryByRole('dialog')).toBeNull());
});

test('Q closes the overlay after a pressed control is disabled and the browser drops its focus', async () => {
  const app = await load();
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => inspect() } });
  act(() => openUsage());
  await slot.findByRole('region', { name: 'Codex · Personal' });
  fireEvent.keyDown(document.body, { key: 'q' });
  await waitFor(() => expect(slot.queryByRole('dialog')).toBeNull());
});

test('Amp names its machine at the machines’ heading level when the overlay names machines', async () => {
  const app = await load();
  const amp = { machines: [{ hostId: 'host-one', hostName: 'Laptop', message: null,
    reading: { status: 'ok' as const, text: 'Individual credits: $8.40 remaining', observedAt: NOW.getTime() } }] };
  const first = snapshot.machines[0]!;
  const two: Snapshot = { machines: [first, { ...first, id: 'host-two', displayName: 'Server', status: 'disconnected',
    providers: [{ ...first.providers[0]!, id: 'Codex:Server', accountLabel: 'Server' }] }] };
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => inspect(two), 'usage.amp': async () => amp } });
  await act(async () => openUsage());
  expect((await slot.findByRole('region', { name: 'Amp usage' })).querySelector('.au-account-name')?.textContent).toBe('Laptop');
  expect(slot.getByRole('heading', { name: 'Amp', level: 2 })).toBeTruthy();
  slot.lifecycle.unmount();
  act(() => closeUsage());
  const single = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => inspect(), 'usage.amp': async () => amp } });
  await act(async () => openUsage());
  expect((await single.findByRole('region', { name: 'Amp usage' })).querySelector('.au-account-name')).toBeNull();
  expect(single.getByRole('heading', { name: 'Amp', level: 3 })).toBeTruthy();
});

test('saved-reset notes sit outside their tables, announce collector messages and carry the reading time', async () => {
  const app = await load();
  const value = structuredClone(inspect());
  const observedAt = NOW.getTime() - 51 * 60_000;
  const credits = value.resetCredits[0]!.reading;
  if (credits.status === 'ok') { credits.observedAt = observedAt; credits.message = 'Codex kept the cached reading.'; }
  value.claudeResets = [
    { accountId: 'Claude:Work', profileId: 'work', reading: { status: 'ok', observedAt, message: 'Claude kept the cached reading.',
      groups: [{ label: 'Weekly reset', count: 1, usable: 1, expiresAt: hoursFromNow(200), paused: false }] } },
    { accountId: 'Claude:Spare', profileId: 'spare', reading: { status: 'ok', observedAt: NOW.getTime(), message: 'Nothing read yet.', groups: [] } },
  ];
  const slot = renderSlot(overview(app), {}, { rpc: { 'usage.inspection': async () => value } });
  act(() => openUsage());
  for (const name of ['Codex', 'Claude']) {
    const note = await slot.findByText(`Read 51m ago · ${name} kept the cached reading.`);
    expect(note.getAttribute('role')).toBe('status');
    expect(note.title).toBe(new Date(observedAt).toLocaleString());
    expect(note.closest('[role="table"]')).toBeNull();
  }
  expect(slot.getByText('Nothing read yet.').getAttribute('role')).toBe('status');
  expect(slot.getAllByRole('table', { name: 'Claude saved resets' })).toHaveLength(1);
  fireEvent.click(slot.getByRole('button', { name: /^Expires in/ }));
  const rows = slot.getByRole('table', { name: 'Codex reset credits' }).querySelectorAll('[role="row"]');
  // Every row fills the table's four columns, whether by separate cells or a spanning one.
  expect(Array.from(rows, row => Array.from(row.children).reduce((columns, cell) => columns + Number(cell.getAttribute('aria-colspan') ?? 1), 0)))
    .toEqual([4, 4, 4, 4]);
});
