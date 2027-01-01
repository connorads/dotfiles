// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, it } from 'vitest';
import { loadPluginApp, renderSlot, type PluginRpcTestHandlers } from '@get-bb/plugin-sdk/testing/app';
import { GRANTS_CHANGED, THREAD_CHANGED, type ActiveGrantRowView, type DraftView, type GatewayHealthView, type GrantSummaryView, type rpcContract } from './contracts.ts';
import { WhatsAppChip } from './chip.tsx';
import { WhatsAppDraftPanel } from './draft-panel.tsx';
import { close, resetStoreForTests, toggle } from './store.ts';

const app = await loadPluginApp(() => import('./app.tsx'));

type WhatsAppRpcHandlers = PluginRpcTestHandlers<typeof rpcContract>;

const onlineHealth = (overrides: Partial<Extract<GatewayHealthView, { online: true }>> = {}): GatewayHealthView => ({
  online: true,
  version: '0.2.0',
  backend: 'sqlite-desktop',
  whatsappDesktopRunning: true,
  ...overrides,
});

function rpcHandlers(overrides: Partial<WhatsAppRpcHandlers>): WhatsAppRpcHandlers {
  return {
    gatewayHealth: () => onlineHealth(),
    openWhatsAppApp: () => ({ ok: true, opened: true }),
    unlockChats: () => ({ ok: true, chats: [] }),
    mintGrant: () => ({ ok: false, code: 'gateway_error', error: 'unexpected mintGrant call' }),
    revokeGrant: () => ({ revoked: false }),
    listAllGrants: () => ({ grants: [], gateway: onlineHealth(), gatewayError: null }),
    revokeGrantById: () => ({ revoked: false }),
    threadState: () => ({
      grant: null,
      gateway: onlineHealth(),
    }),
    listDrafts: () => ({ ok: true, drafts: [] }),
    saveDraft: () => ({ ok: false, conflict: false, error: 'unexpected saveDraft call' }),
    openDraft: () => ({ ok: false, error: 'unexpected openDraft call' }),
    ...overrides,
  };
}

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute('open');
  };
});

afterEach(() => {
  close();
  cleanup();
  resetStoreForTests();
});

const futureExpiry = () => new Date(Date.now() + 45 * 60_000).toISOString();

const sampleGrant = (overrides: Partial<GrantSummaryView> = {}): GrantSummaryView => ({
  grantId: 'gr_1',
  tier: 'read-only',
  allowMedia: true,
  windowDays: 30,
  expiresAt: futureExpiry(),
  chats: [{ handle: 'chat_1', name: 'Alex Morgan', kind: 'dm', canDirectPrefill: true }],
  ...overrides,
});

const sampleActiveGrantRow = (overrides: Partial<ActiveGrantRowView> = {}): ActiveGrantRowView => ({
  grantId: 'gr_1',
  threadId: 'thr_1',
  projectId: null,
  pending: false,
  label: 'bb:thr_1',
  tier: 'read-only',
  allowMedia: true,
  windowDays: 30,
  createdAt: '2026-12-08T01:00:00.000Z',
  expiresAt: null,
  chats: [{ handle: 'chat_1', name: 'Alex Morgan', kind: 'dm', canDirectPrefill: true }],
  ...overrides,
});

const sampleDraft = (overrides: Partial<DraftView> = {}): DraftView => ({
  draftId: 'dr_1',
  chatHandle: 'chat_1',
  chatName: 'Alex Morgan',
  chatKind: 'dm',
  mode: 'dm_prefill',
  text: 'See you at 3pm!',
  revision: 1,
  updatedAt: new Date().toISOString(),
  requiresHumanSend: true,
  ...overrides,
});

const sampleAdminChats = () => [
  {
    jid: '447700900123@s.whatsapp.net',
    name: 'Alex Morgan',
    kind: 'dm' as const,
    lastMessageAt: '2026-12-08T00:10:00.000Z',
    messageCount: 42,
    unreadCount: 2,
    archived: false,
    canDirectPrefill: true,
  },
  {
    jid: '120363044112233445@g.us',
    name: 'Weekend Hiking',
    kind: 'group' as const,
    lastMessageAt: '2026-12-08T00:15:00.000Z',
    messageCount: 15,
    unreadCount: 0,
    archived: false,
    canDirectPrefill: false,
  },
];

it('chip: neutral when Off even if Desktop stopped, active chat/tier when granted, warn when Desktop stopped with grant, and compact countdown in last 5m', async () => {
  let grant: GrantSummaryView | null = null;
  const offSlot = renderSlot<Record<string, never>, typeof rpcContract>(
    {
      component: () => (
        <WhatsAppChip threadId="thr_1" projectId="proj_1" isCompactViewport={false} />
      ),
    },
    {},
    {
      rpc: rpcHandlers({
        threadState: () => ({
          grant,
          gateway: onlineHealth({ whatsappDesktopRunning: false }),
        }),
      }),
    },
  );

  expect(await offSlot.findByText('Off')).toBeTruthy();
  await waitFor(() => {
    const btn = offSlot.container.querySelector('button[data-whatsapp-chip]');
    expect(btn?.getAttribute('title')).toContain('WhatsApp Desktop is not running');
    expect(btn?.getAttribute('data-tone')).toBeNull();
    expect(offSlot.container.querySelector('.bbp-chip-dot')).toBeNull();
  });

  grant = sampleGrant({ tier: 'draft-only', expiresAt: null });
  cleanup();
  resetStoreForTests();

  const warnSlot = renderSlot<Record<string, never>, typeof rpcContract>(
    {
      component: () => (
        <WhatsAppChip threadId="thr_1" projectId="proj_1" isCompactViewport={false} />
      ),
    },
    {},
    {
      rpc: rpcHandlers({
        threadState: () => ({
          grant,
          gateway: onlineHealth({ whatsappDesktopRunning: false }),
        }),
      }),
    },
  );

  expect(await warnSlot.findByText(/Alex Morgan/)).toBeTruthy();
  expect(warnSlot.getByText(/Draft/)).toBeTruthy();

  const chipBtn = warnSlot.container.querySelector('button[data-whatsapp-chip]');
  expect(chipBtn?.getAttribute('data-tone')).toBe('warn');
  expect(chipBtn?.getAttribute('title')).toContain('WhatsApp Desktop is not running');
  expect(chipBtn?.getAttribute('title')).toContain('Until revoked');
  const dot = warnSlot.container.querySelector('.bbp-chip-dot');
  expect(dot?.getAttribute('data-tone')).toBe('warn');

  // Expiring within 5 minutes shows remaining time outside ChipValue so it stays when compact.
  const soonGrant = sampleGrant({
    expiresAt: new Date(Date.now() + 3.5 * 60_000).toISOString(),
    chats: [
      { handle: 'chat_1', name: 'Alex Morgan', kind: 'dm', canDirectPrefill: true },
      { handle: 'chat_2', name: 'Product Sync', kind: 'group', canDirectPrefill: false },
    ],
  });
  cleanup();
  resetStoreForTests();

  const compactSlot = renderSlot<Record<string, never>, typeof rpcContract>(
    {
      component: () => (
        <WhatsAppChip threadId="thr_1" projectId="proj_1" isCompactViewport={true} />
      ),
    },
    {},
    {
      rpc: rpcHandlers({
        threadState: () => ({
          grant: soonGrant,
          gateway: onlineHealth({ whatsappDesktopRunning: true }),
        }),
      }),
    },
  );

  await waitFor(() => {
    const expiry = compactSlot.container.querySelector('.wa-chip-expiry');
    expect(expiry?.textContent).toContain('4m');
    expect(expiry?.closest('.bbp-chip-value')).toBeNull();
    expect(compactSlot.container.querySelector('button[data-whatsapp-chip]')?.getAttribute('data-tone')).toBe('warn');
  });
});

it('draft composer chip: scopes pending grant by projectId, does not hijack submit, and warns when WhatsApp Desktop is stopped', async () => {
  const action = app.composerCustomizations.find((c) => c.id === 'whatsapp')?.actions?.[0];
  const overlay = app.appOverlays[0];
  if (!action || !overlay) throw new Error('Missing WhatsApp composer surfaces.');
  const Action = action.component;
  const Overlay = overlay.component;

  let formSubmitted = false;
  const slot = renderSlot(
    {
      component: () => (
        <>
          <form
            data-promptbox
            aria-label="New thread"
            onSubmit={(event) => {
              event.preventDefault();
              formSubmitted = true;
            }}
          >
            <div contentEditable role="textbox" aria-label="Prompt" />
            <Action />
          </form>
          <Overlay />
        </>
      ),
    },
    {},
    {
      composer: {
        scope: { kind: 'new-thread', projectId: 'proj_draft' },
        selection: { projectId: 'proj_draft' },
        text: 'Hello',
      },
      rpc: {
        gatewayHealth: () => onlineHealth({ whatsappDesktopRunning: false }),
        listAllGrants: () => ({
          grants: [],
          gateway: onlineHealth({ whatsappDesktopRunning: false }),
          gatewayError: null,
        }),
        unlockChats: () => ({ ok: true, chats: sampleAdminChats() }),
        mintGrant: (input) => {
          const req = input as {
            threadId: string | null;
            projectId?: string | null;
            tier: 'read-only' | 'draft-only';
            allowMedia: boolean;
            windowDays: 7 | 30 | 90;
          };
          return {
            ok: true,
            grant: sampleGrant({
              grantId: 'gr_pending_proj',
              tier: req.tier,
              allowMedia: req.allowMedia,
              windowDays: req.windowDays,
              expiresAt: null,
            }),
          };
        },
      },
    },
  );

  // Chip stays neutral before a grant even when WhatsApp Desktop is not running, keeping the note in title.
  const chipBtn = await waitFor(() => {
    const el = slot.container.querySelector('button[data-whatsapp-chip]');
    expect(el?.getAttribute('title')).toContain('WhatsApp Desktop is not running');
    expect(el?.getAttribute('data-tone')).toBeNull();
    expect(slot.container.querySelector('.bbp-chip-dot')).toBeNull();
    return el as HTMLButtonElement;
  });

  // Open popover from draft chip and mint a pending grant for proj_draft.
  fireEvent.click(chipBtn);
  const chatCheckbox = await slot.findByRole('checkbox', { name: /Alex Morgan/ });
  fireEvent.click(chatCheckbox);
  fireEvent.click(slot.getByRole('button', { name: 'Grant (Touch ID)' }));

  await waitFor(() =>
    expect(slot.rpcCalls.some((call) => call.method === 'mintGrant')).toBe(true),
  );
  expect(slot.rpcCalls.find((call) => call.method === 'mintGrant')?.input).toMatchObject({
    threadId: null,
    projectId: 'proj_draft',
    chatJids: ['447700900123@s.whatsapp.net'],
  });
  await waitFor(() => expect(chipBtn.textContent).toContain('Alex Morgan'));
  expect(chipBtn.getAttribute('aria-label')).toContain('WhatsApp for new thread: Alex Morgan');
  expect(chipBtn.getAttribute('data-tone')).toBe('warn');
  expect(slot.container.querySelector('.bbp-chip-dot')?.getAttribute('data-tone')).toBe('warn');
  expect(slot.getByText('The next new thread in this project gets this access.')).toBeTruthy();

  // Form submit is NOT hijacked (native/executor submit runs freely).
  fireEvent.submit(slot.getByRole('form'));
  expect(formSubmitted).toBe(true);
  expect(slot.inspection.composer.submits).toEqual([]);
});

it('popover: auto-loads chats on open -> filter & select -> Until revoked duration -> grant (Touch ID) -> active view -> revoke', async () => {
  let currentGrant: GrantSummaryView | null = null;

  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      gatewayHealth: () => onlineHealth(),
      threadState: () => ({
        grant: currentGrant,
        gateway: onlineHealth(),
      }),
      unlockChats: () => ({
        ok: true,
        chats: sampleAdminChats(),
      }),
      mintGrant: (input) => {
        const req = input as {
          chatJids: string[];
          tier: 'read-only' | 'draft-only';
          allowMedia: boolean;
          windowDays: 7 | 30 | 90;
          ttlMinutes: number | null;
        };
        currentGrant = sampleGrant({
          tier: req.tier,
          allowMedia: req.allowMedia,
          windowDays: req.windowDays,
          expiresAt: req.ttlMinutes === null ? null : futureExpiry(),
          chats: [{ handle: 'chat_1', name: 'Alex Morgan', kind: 'dm', canDirectPrefill: true }],
        });
        return { ok: true, grant: currentGrant };
      },
      revokeGrant: () => {
        currentGrant = null;
        return { revoked: true };
      },
    },
  });

  act(() => toggle('thr_flow', 'keyboard'));

  // Fork A: chats auto-load without clicking any Unlock button, and healthy gateway has no status pill.
  const search = await overlay.findByRole('searchbox', { name: 'Filter chats' });
  expect(overlay.queryByRole('button', { name: /Unlock chats/ })).toBeNull();
  expect(overlay.queryByText(/Gateway online/)).toBeNull();
  expect(overlay.queryByText('Select at least one chat')).toBeNull();

  // Duration defaults to 7d (10080). Labels read History and Expires while keeping accessible names.
  const durationSelect = overlay.getByRole('combobox', { name: 'Grant duration' }) as HTMLSelectElement;
  expect(durationSelect.value).toBe('10080');
  expect(overlay.getByText('History')).toBeTruthy();
  expect(overlay.getByText('Expires')).toBeTruthy();

  // Filter chats and select Alex Morgan.
  fireEvent.change(search, { target: { value: 'Alex' } });
  expect(overlay.queryByText('Weekend Hiking')).toBeNull();

  const chatCheckbox = overlay.getByRole('checkbox', { name: /Alex Morgan/ });
  fireEvent.click(chatCheckbox);

  // Switch to Draft-only (shows plain read disclosure), 7d window, and Until revoked duration.
  expect(overlay.queryByText('Can also read these chats')).toBeNull();
  fireEvent.click(overlay.getByRole('radio', { name: 'Draft-only' }));
  expect(overlay.getByText('Can also read these chats')).toBeTruthy();
  fireEvent.change(overlay.getByRole('combobox', { name: 'History window' }), {
    target: { value: '7' },
  });
  fireEvent.change(durationSelect, { target: { value: 'until-revoked' } });

  fireEvent.click(overlay.getByRole('button', { name: 'Grant (Touch ID)' }));

  // Active view shows granted chat, tier, window, Until revoked, and Revoke button.
  expect(await overlay.findByRole('button', { name: 'Revoke' })).toBeTruthy();
  expect(overlay.getByText('Draft-only')).toBeTruthy();
  expect(overlay.getByText(/last 7 days/)).toBeTruthy();
  expect(overlay.getByText('Until revoked')).toBeTruthy();
  expect(overlay.getByText('Alex Morgan')).toBeTruthy();
  expect(overlay.queryByText('DM')).toBeNull();

  const mintCall = overlay.rpcCalls.find((call) => call.method === 'mintGrant');
  expect(mintCall?.input).toMatchObject({
    threadId: 'thr_flow',
    chatJids: ['447700900123@s.whatsapp.net'],
    tier: 'draft-only',
    windowDays: 7,
    ttlMinutes: null,
    allowMedia: true,
  });

  // Revoke clears active grant and auto-loads chats immediately.
  fireEvent.click(overlay.getByRole('button', { name: 'Revoke' }));
  expect(await overlay.findByRole('searchbox', { name: 'Filter chats' })).toBeTruthy();
});

it('popover: displays Touch ID denial error alert on Grant (Touch ID)', async () => {
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      gatewayHealth: () => onlineHealth(),
      threadState: () => ({
        grant: null,
        gateway: onlineHealth(),
      }),
      unlockChats: () => ({
        ok: true,
        chats: sampleAdminChats(),
      }),
      mintGrant: () => ({
        ok: false,
        code: 'touch_id_denied',
        error: 'human presence verification denied',
      }),
    },
  });

  act(() => toggle('thr_denied', 'keyboard'));
  const chatCheckbox = await overlay.findByRole('checkbox', { name: /Alex Morgan/ });
  fireEvent.click(chatCheckbox);
  fireEvent.click(overlay.getByRole('button', { name: 'Grant (Touch ID)' }));

  const alert = await overlay.findByRole('alert');
  expect(alert.textContent).toContain('human presence verification denied');
  expect(alert.closest('footer')).not.toBeNull();
});

it('popover: names selected chats beside Grant even when hidden by filter, guards double-click Grant with aria-disabled, and allows Revoke offline', async () => {
  let resolveMint: ((value: { ok: true; grant: GrantSummaryView }) => void) | null = null;
  let mintCount = 0;
  let revokeCount = 0;
  const threeChats = [
    ...sampleAdminChats(),
    {
      jid: '447700900456@s.whatsapp.net',
      name: 'Jordan Lee',
      kind: 'dm' as const,
      lastMessageAt: '2026-12-08T00:05:00.000Z',
      messageCount: 10,
      unreadCount: 0,
      archived: false,
      canDirectPrefill: true,
    },
  ];
  let gateway: GatewayHealthView = onlineHealth();
  let currentGrant: GrantSummaryView | null = null;

  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      gatewayHealth: () => gateway,
      threadState: () => ({ grant: currentGrant, gateway }),
      unlockChats: () => ({ ok: true, chats: threeChats }),
      mintGrant: () => {
        mintCount += 1;
        return new Promise((resolve) => {
          resolveMint = resolve;
        });
      },
      revokeGrant: () => {
        revokeCount += 1;
        currentGrant = null;
        return { revoked: true };
      },
    },
  });

  act(() => toggle('thr_guard', 'keyboard'));
  const search = await overlay.findByRole('searchbox', { name: 'Filter chats' });
  expect(document.activeElement).toBe(search);

  fireEvent.click(overlay.getByRole('checkbox', { name: /Alex Morgan/ }));
  fireEvent.click(overlay.getByRole('checkbox', { name: /Weekend Hiking/ }));
  fireEvent.click(overlay.getByRole('checkbox', { name: /Jordan Lee/ }));

  // Filter hides Weekend Hiking and Jordan Lee, but footer scope still reflects all 3 selected chats.
  fireEvent.change(search, { target: { value: 'Alex' } });
  const scopeEl = overlay.container.querySelector('.wa-selection-scope');
  expect(scopeEl?.textContent).toContain('Alex Morgan, Weekend Hiking');
  expect(scopeEl?.textContent).toContain('+1');
  expect(scopeEl?.getAttribute('title')).toBe('Alex Morgan, Weekend Hiking, Jordan Lee');
  expect(scopeEl?.getAttribute('title')).not.toContain('@');

  // Double-clicking Grant while busy fires mintGrant only once, using aria-disabled (not disabled).
  const grantBtn = overlay.getByRole('button', { name: 'Grant (Touch ID)' });
  fireEvent.click(grantBtn);
  fireEvent.click(grantBtn);
  expect(mintCount).toBe(1);
  expect(grantBtn.getAttribute('aria-disabled')).toBe('true');
  expect(grantBtn.hasAttribute('disabled')).toBe(false);

  // Resolve mint, then go offline and verify Revoke is still enabled and works.
  const granted = sampleGrant();
  currentGrant = granted;
  gateway = { online: false, error: 'wa-gateway unreachable' };
  await act(async () => {
    resolveMint?.({ ok: true, grant: granted });
  });
  const revokeBtn = await overlay.findByRole('button', { name: 'Revoke' });
  fireEvent.click(overlay.getByRole('button', { name: 'Refresh gateway status' }));
  await overlay.findByText('wa-gateway unreachable');

  expect(revokeBtn.getAttribute('aria-disabled')).toBe('false');
  fireEvent.click(revokeBtn);
  await waitFor(() => expect(revokeCount).toBe(1));
});

it('popover: offline state reports once with one Try again button, and expiry while open shows Access expired', async () => {
  const offlineOverlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      gatewayHealth: () => ({ online: false, error: 'Cannot reach local wa-gateway' }),
      threadState: () => ({
        grant: null,
        gateway: { online: false, error: 'Cannot reach local wa-gateway' },
      }),
    },
  });

  act(() => toggle('thr_off', 'keyboard'));
  await offlineOverlay.findByText('Cannot reach local wa-gateway');
  expect(offlineOverlay.getAllByText('Cannot reach local wa-gateway')).toHaveLength(1);
  expect(offlineOverlay.getAllByRole('button', { name: 'Try again' })).toHaveLength(1);
  expect(offlineOverlay.queryByText(/Gateway offline/)).toBeNull();

  cleanup();
  resetStoreForTests();

  const expiredGrant = sampleGrant({
    expiresAt: new Date(Date.now() - 1000).toISOString(),
  });
  const expiredOverlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      gatewayHealth: () => onlineHealth(),
      threadState: () => ({
        grant: expiredGrant,
        gateway: onlineHealth(),
      }),
      unlockChats: () => ({ ok: true, chats: sampleAdminChats() }),
    },
  });

  act(() => toggle('thr_exp', 'keyboard'));
  expect(await expiredOverlay.findByText('Access expired')).toBeTruthy();
  expect(await expiredOverlay.findByRole('searchbox', { name: 'Filter chats' })).toBeTruthy();
});

it('popover: does not steal focus when focus has moved or pointer is coarse', async () => {
  let resolveChats: ((v: { ok: true; chats: ReturnType<typeof sampleAdminChats> }) => void) | null = null;
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      gatewayHealth: () => onlineHealth(),
      threadState: () => ({ grant: null, gateway: onlineHealth() }),
      unlockChats: () => new Promise((resolve) => { resolveChats = resolve; }),
    },
  });

  act(() => toggle('thr_focus', 'keyboard'));
  const refreshBtn = await overlay.findByRole('button', { name: 'Refresh gateway status' });
  refreshBtn.focus();
  expect(document.activeElement).toBe(refreshBtn);

  await act(async () => {
    resolveChats?.({ ok: true, chats: sampleAdminChats() });
  });
  await overlay.findByRole('searchbox', { name: 'Filter chats' });
  expect(document.activeElement).toBe(refreshBtn);

  cleanup();
  resetStoreForTests();

  const originalMatchMedia = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query === '(pointer: coarse)',
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;

  try {
    const coarseOverlay = renderSlot(app.appOverlays[0]!, {}, {
      rpc: {
        gatewayHealth: () => onlineHealth(),
        threadState: () => ({ grant: null, gateway: onlineHealth() }),
        unlockChats: () => ({ ok: true, chats: sampleAdminChats() }),
      },
    });
    act(() => toggle('thr_coarse', 'keyboard'));
    const search = await coarseOverlay.findByRole('searchbox', { name: 'Filter chats' });
    expect(document.activeElement).not.toBe(search);
  } finally {
    window.matchMedia = originalMatchMedia;
  }
});

it('popover: shows yellow warning banner and Open WhatsApp button when WhatsApp Desktop is not running', async () => {
  let desktopRunning = false;
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      gatewayHealth: () => onlineHealth({ whatsappDesktopRunning: desktopRunning }),
      threadState: () => ({
        grant: null,
        gateway: onlineHealth({ whatsappDesktopRunning: desktopRunning }),
      }),
      unlockChats: () => ({
        ok: true,
        chats: sampleAdminChats(),
      }),
      openWhatsAppApp: () => {
        desktopRunning = true;
        return { ok: true, opened: true };
      },
    },
  });

  act(() => toggle('thr_stale', 'keyboard'));
  const openBtn = await overlay.findByRole('button', { name: 'Open WhatsApp' });
  expect(overlay.getByText(/WhatsApp Desktop is not running/)).toBeTruthy();

  fireEvent.click(openBtn);
  await waitFor(() =>
    expect(overlay.rpcCalls.some((call) => call.method === 'openWhatsAppApp')).toBe(true),
  );
  await waitFor(() => expect(overlay.queryByRole('button', { name: 'Open WhatsApp' })).toBeNull());
});

it('settings: displays gateway status, Open WhatsApp button, active grants list, and 1-click Revoke', async () => {
  let desktopRunning = false;
  let grants: ActiveGrantRowView[] = [
    sampleActiveGrantRow({
      grantId: 'gr_alpha',
      threadId: 'thr_alpha',
      tier: 'read-only',
      expiresAt: null,
    }),
    sampleActiveGrantRow({
      grantId: 'gr_beta',
      threadId: null,
      projectId: 'proj_beta',
      pending: true,
      tier: 'draft-only',
      chats: [{ handle: 'chat_1', name: 'Weekend Hiking', kind: 'group', canDirectPrefill: false }],
    }),
  ];

  const section = app.settingsSections.find((item) => item.id === 'grants');
  if (!section) throw new Error('Missing grants settingsSection registration');

  const slot = renderSlot(section, {}, {
    rpc: {
      gatewayHealth: () => onlineHealth({ whatsappDesktopRunning: desktopRunning }),
      listAllGrants: () => ({
        grants,
        gateway: onlineHealth({ whatsappDesktopRunning: desktopRunning }),
        gatewayError: null,
      }),
      openWhatsAppApp: () => {
        desktopRunning = true;
        return { ok: true, opened: true };
      },
      revokeGrantById: (input) => {
        const { grantId } = input as { grantId: string };
        grants = grants.filter((item) => item.grantId !== grantId);
        return { revoked: true };
      },
    },
  });

  expect(await slot.findByText('Alex Morgan')).toBeTruthy();
  expect(slot.getByText('Weekend Hiking')).toBeTruthy();
  expect(slot.getByText('Thread thr_alpha')).toBeTruthy();
  expect(slot.getByText('Pending new thread (proj_beta)')).toBeTruthy();
  expect(slot.container.querySelectorAll('.wa-status-pill')).toHaveLength(0);
  expect(slot.getByText('Grants end when their thread is archived or deleted.')).toBeTruthy();
  expect(slot.queryByText('gr_alpha')).toBeNull();
  expect(slot.getByText('Thread thr_alpha').closest('[title="gr_alpha"]')).not.toBeNull();

  // Open WhatsApp banner button works in Settings too.
  fireEvent.click(slot.getByRole('button', { name: 'Open WhatsApp' }));
  await waitFor(() =>
    expect(slot.rpcCalls.some((call) => call.method === 'openWhatsAppApp')).toBe(true),
  );
  await waitFor(() => expect(slot.queryByRole('button', { name: 'Open WhatsApp' })).toBeNull());

  // 1-click Revoke removes gr_alpha via revokeGrantById.
  const revokeButtons = slot.getAllByRole('button', { name: 'Revoke' });
  expect(revokeButtons.length).toBe(2);
  fireEvent.click(revokeButtons[0]!);

  await waitFor(() =>
    expect(slot.rpcCalls.some((call) => call.method === 'revokeGrantById')).toBe(true),
  );
  expect(slot.rpcCalls.find((call) => call.method === 'revokeGrantById')?.input).toEqual({
    grantId: 'gr_alpha',
    threadId: 'thr_alpha',
  });
  await waitFor(() => expect(slot.queryByText('Alex Morgan')).toBeNull());
  expect(slot.getByText('Weekend Hiking')).toBeTruthy();
});

it('::whatsapp-draft directive card copies text, opens in WhatsApp, and opens side panel', async () => {
  const registration = app.messageDirectives.find((item) => item.id === 'whatsapp-draft');
  if (!registration) throw new Error('Missing whatsapp-draft directive registration');

  const openedPanels: unknown[] = [];
  const draft = sampleDraft();

  const slot = renderSlot(
    registration,
    {
      attributes: { id: 'dr_1' },
      source: '::whatsapp-draft{id="dr_1"}',
      message: {
        id: 'msg_1',
        threadId: 'thr_draft',
        turnId: 'turn_1',
        projectId: 'proj_1',
      },
      openWorkspaceFile: null,
    },
    {
      experimental_panel: {
        openTab: (options) => {
          openedPanels.push(options);
          return true;
        },
      },
      rpc: {
        listDrafts: () => ({ ok: true, drafts: [draft] }),
        openDraft: () => ({ ok: true, mode: 'dm_prefill' }),
      },
    },
  );

  expect(await slot.findByText('Alex Morgan')).toBeTruthy();
  expect(slot.queryByText('DM')).toBeNull();
  expect(slot.queryByText('Direct prefill')).toBeNull();
  expect(slot.getByRole('status').textContent).toBe('');
  expect(slot.queryByText(/rev \d+/)).toBeNull();
  expect(slot.getByRole('button', { name: 'Open in WhatsApp' }).getAttribute('title')).toBe('Direct prefill');

  fireEvent.click(slot.getByRole('button', { name: 'Copy' }));
  await waitFor(() =>
    expect(slot.experimental_clipboardWrites).toEqual([{ text: 'See you at 3pm!' }]),
  );

  fireEvent.click(slot.getByRole('button', { name: 'Open in WhatsApp' }));
  await waitFor(() =>
    expect(slot.rpcCalls.some((call) => call.method === 'openDraft')).toBe(true),
  );
  expect(slot.rpcCalls.find((call) => call.method === 'openDraft')?.input).toEqual({
    threadId: 'thr_draft',
    draftId: 'dr_1',
  });
  expect(slot.getByRole('status').textContent).toContain('Opened in WhatsApp');

  fireEvent.click(slot.getByRole('button', { name: 'Open side panel' }));
  expect(openedPanels).toEqual([{
    tab: { id: 'drafts', context: { kind: 'thread' }, availability: 'action' },
    title: 'WhatsApp drafts',
  }]);
});

it('draft side panel saves edits, reports failures as alerts, and resolves revision conflicts with Load latest or Keep mine', async () => {
  const initial = sampleDraft({ text: 'First draft', revision: 1 });
  const conflicting = sampleDraft({ text: 'Newer agent draft', revision: 2 });
  const savedCalls: Array<{ text: string; revision: number }> = [];

  const slot = renderSlot<Record<string, never>, typeof rpcContract>(
    { component: () => <WhatsAppDraftPanel threadId="thr_panel" /> },
    {},
    {
      rpc: rpcHandlers({
        listDrafts: () => ({ ok: true, drafts: [initial] }),
        saveDraft: (input) => {
          savedCalls.push({ text: input.text, revision: input.revision });
          if (input.revision === 1) {
            return {
              ok: false,
              conflict: true,
              draft: conflicting,
              error: 'revision conflict',
            };
          }
          if (input.text === 'Force error') {
            return { ok: false, conflict: false, error: 'gateway busy' };
          }
          return {
            ok: true,
            draft: sampleDraft({ text: input.text, revision: input.revision + 1 }),
          };
        },
      }),
    },
  );

  const box = (await slot.findByRole('textbox', {
    name: 'Draft message for Alex Morgan',
  })) as HTMLTextAreaElement;
  expect(box.value).toBe('First draft');
  expect(slot.getByRole('status').textContent).toBe('');

  fireEvent.change(box, { target: { value: 'My manual edit' } });
  fireEvent.click(slot.getByRole('button', { name: 'Save' }));

  const alert = await slot.findByRole('alert');
  expect(alert.textContent).toContain('revision 2');
  expect(box.value).toBe('My manual edit');

  // Keep mine saves local text on top of the conflict revision (2).
  fireEvent.click(slot.getByRole('button', { name: 'Keep mine' }));
  await waitFor(() => expect(slot.queryByRole('alert')).toBeNull());
  expect(savedCalls.at(-1)).toEqual({ text: 'My manual edit', revision: 2 });
  expect(box.value).toBe('My manual edit');

  // Save error renders as an alert (not status).
  fireEvent.change(box, { target: { value: 'Force error' } });
  fireEvent.click(slot.getByRole('button', { name: 'Save' }));
  const errAlert = await slot.findByRole('alert');
  expect(errAlert.textContent).toContain('gateway busy');

  // Load latest still replaces local text on a conflict.
  cleanup();
  resetStoreForTests();
  const slot2 = renderSlot<Record<string, never>, typeof rpcContract>(
    { component: () => <WhatsAppDraftPanel threadId="thr_panel_2" /> },
    {},
    {
      rpc: rpcHandlers({
        listDrafts: () => ({ ok: true, drafts: [initial] }),
        saveDraft: () => ({
          ok: false,
          conflict: true,
          draft: conflicting,
          error: 'revision conflict',
        }),
      }),
    },
  );
  const box2 = (await slot2.findByRole('textbox', {
    name: 'Draft message for Alex Morgan',
  })) as HTMLTextAreaElement;
  fireEvent.change(box2, { target: { value: 'Discard me' } });
  fireEvent.click(slot2.getByRole('button', { name: 'Save' }));
  await slot2.findByRole('alert');
  fireEvent.click(slot2.getByRole('button', { name: 'Load latest' }));
  expect(box2.value).toBe('Newer agent draft');
});

it('draft composer chip: hydrates pending grants on mount and GRANTS_CHANGED, and states default-bucket scope accurately', async () => {
  const action = app.composerCustomizations.find((c) => c.id === 'whatsapp')?.actions?.[0];
  const overlay = app.appOverlays[0];
  if (!action || !overlay) throw new Error('Missing WhatsApp composer surfaces.');
  const Action = action.component;
  const Overlay = overlay.component;

  let grants: ActiveGrantRowView[] = [
    sampleActiveGrantRow({
      grantId: 'gr_pending_reload',
      threadId: null,
      projectId: 'proj_reload',
      pending: true,
      chats: [{ handle: 'chat_1', name: 'Alex Morgan', kind: 'dm', canDirectPrefill: true }],
    }),
  ];

  const slot = renderSlot(
    {
      component: () => (
        <>
          <Action />
          <Overlay />
        </>
      ),
    },
    {},
    {
      composer: {
        scope: { kind: 'new-thread', projectId: 'proj_reload' },
        selection: { projectId: 'proj_reload' },
        text: '',
      },
      rpc: {
        gatewayHealth: () => onlineHealth(),
        listAllGrants: () => ({ grants, gateway: onlineHealth(), gatewayError: null }),
        unlockChats: () => ({ ok: true, chats: sampleAdminChats() }),
      },
    },
  );

  // Hydrates pre-existing project pending grant on mount instead of reading Off.
  const chipBtn = await waitFor(() => {
    const el = slot.container.querySelector('button[data-whatsapp-chip]') as HTMLButtonElement | null;
    expect(el?.textContent).toContain('Alex Morgan');
    return el!;
  });

  fireEvent.click(chipBtn);
  expect(await slot.findByText('The next new thread in this project gets this access.')).toBeTruthy();

  // Switching server state to a default-bucket pending grant (projectId: null) updates via GRANTS_CHANGED
  // and tells the user it applies to any project.
  grants = [
    sampleActiveGrantRow({
      grantId: 'gr_pending_default',
      threadId: null,
      projectId: null,
      pending: true,
      chats: [{ handle: 'chat_1', name: 'Weekend Hiking', kind: 'group', canDirectPrefill: false }],
    }),
  ];
  await slot.emitRealtime(GRANTS_CHANGED, {});

  await waitFor(() => {
    expect(chipBtn.textContent).toContain('Weekend Hiking');
  });
  expect(await slot.findByText('The next new thread in any project gets this access.')).toBeTruthy();
});

it('popover: surfaces thrown unlockChats and mintGrant RPC errors and enforces the 50-chat selection limit', async () => {
  const loadFailOverlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      gatewayHealth: () => onlineHealth(),
      threadState: () => ({ grant: null, gateway: onlineHealth() }),
      unlockChats: () => {
        throw new Error('Plugin reloaded mid-load');
      },
    },
  });

  act(() => toggle('thr_load_throw', 'keyboard'));
  const loadAlert = await loadFailOverlay.findByRole('alert');
  expect(loadAlert.textContent).toContain('Plugin reloaded mid-load');

  cleanup();
  resetStoreForTests();

  const manyChats = Array.from({ length: 51 }, (_, index) => ({
    jid: `447700900${String(index).padStart(3, '0')}@s.whatsapp.net`,
    name: `Contact ${index + 1}`,
    kind: 'dm' as const,
    lastMessageAt: '2026-12-08T00:10:00.000Z',
    messageCount: 1,
    unreadCount: 0,
    archived: false,
    canDirectPrefill: true,
  }));

  const mintFailOverlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      gatewayHealth: () => onlineHealth(),
      threadState: () => ({ grant: null, gateway: onlineHealth() }),
      unlockChats: () => ({ ok: true, chats: manyChats }),
      mintGrant: () => {
        throw new Error('RPC connection dropped');
      },
    },
  });

  act(() => toggle('thr_mint_throw', 'keyboard'));
  await mintFailOverlay.findByRole('searchbox', { name: 'Filter chats' });
  const checkboxes = mintFailOverlay.getAllByRole('checkbox').filter((el) => !el.closest('.wa-checkbox-label'));
  for (let i = 0; i < 51; i++) {
    fireEvent.click(checkboxes[i]!);
  }
  const limitAlert = await mintFailOverlay.findByRole('alert');
  expect(limitAlert.textContent).toContain('50');

  fireEvent.click(mintFailOverlay.getByRole('button', { name: 'Grant (Touch ID)' }));
  const mintAlert = await mintFailOverlay.findByRole('alert');
  expect(mintAlert.textContent).toContain('RPC connection dropped');
});

it('popover: allows Revoke while Refresh or Open WhatsApp is still pending', async () => {
  let revokeCount = 0;
  let currentGrant: GrantSummaryView | null = sampleGrant();

  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      gatewayHealth: () => new Promise<GatewayHealthView>(() => {}),
      openWhatsAppApp: () => new Promise(() => {}),
      threadState: () => ({
        grant: currentGrant,
        gateway: onlineHealth({ whatsappDesktopRunning: false }),
      }),
      unlockChats: () => ({ ok: true, chats: sampleAdminChats() }),
      revokeGrant: () => {
        revokeCount += 1;
        currentGrant = null;
        return { revoked: true };
      },
    },
  });

  act(() => toggle('thr_revoke_race', 'keyboard'));
  const revokeBtn = await overlay.findByRole('button', { name: 'Revoke' });
  const openBtn = await overlay.findByRole('button', { name: 'Open WhatsApp' });

  // Start a hung Open WhatsApp request; Revoke must still work immediately.
  fireEvent.click(openBtn);
  expect(revokeBtn.getAttribute('aria-disabled')).toBe('false');
  fireEvent.click(revokeBtn);

  await waitFor(() => expect(revokeCount).toBe(1));
});

it('popover: shows Access expired when server clears an expired grant first, resets tier to Read-only, distinguishes empty directory, and places Desktop notice below the list', async () => {
  const soonExpiring = sampleGrant({
    tier: 'draft-only',
    expiresAt: new Date(Date.now() + 2_000).toISOString(),
  });
  let currentGrant: GrantSummaryView | null = soonExpiring;
  let chats = sampleAdminChats();

  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      gatewayHealth: () => onlineHealth({ whatsappDesktopRunning: false }),
      threadState: () => ({
        grant: currentGrant,
        gateway: onlineHealth({ whatsappDesktopRunning: false }),
      }),
      unlockChats: () => ({ ok: true, chats }),
      revokeGrant: () => {
        currentGrant = null;
        return { revoked: true };
      },
      mintGrant: () => {
        currentGrant = sampleGrant({ tier: 'draft-only', expiresAt: null });
        return { ok: true, grant: currentGrant };
      },
    },
  });

  act(() => toggle('thr_exp_race', 'keyboard'));
  await overlay.findByRole('button', { name: 'Revoke' });

  // Server clears the expiring grant before the 15s UI tick.
  currentGrant = null;
  await overlay.emitRealtime(THREAD_CHANGED, { threadId: 'thr_exp_race' });

  expect(await overlay.findByText('Access expired')).toBeTruthy();
  const listEl = await overlay.findByRole('group', { name: 'Select WhatsApp chats' });
  const noticeEl = overlay.container.querySelector('.wa-desktop-notice');
  expect(noticeEl).not.toBeNull();
  expect(noticeEl?.textContent).toContain('WhatsApp Desktop is not running');
  expect(noticeEl?.textContent).not.toContain('Messages may be stale');
  expect(listEl.compareDocumentPosition(noticeEl!) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);

  // Grant Draft-only, then Revoke while popover stays open -> Tier resets to Read-only.
  fireEvent.click(overlay.getByRole('checkbox', { name: /Alex Morgan/ }));
  fireEvent.click(overlay.getByRole('radio', { name: 'Draft-only' }));
  fireEvent.click(overlay.getByRole('button', { name: 'Grant (Touch ID)' }));
  await overlay.findByRole('button', { name: 'Revoke' });

  chats = [];
  fireEvent.click(overlay.getByRole('button', { name: 'Revoke' }));
  const readOnlyRadio = (await overlay.findByRole('radio', { name: 'Read-only' })) as HTMLInputElement;
  expect(readOnlyRadio.checked).toBe(true);
  expect(overlay.getByText('No WhatsApp chats found.')).toBeTruthy();
  expect(overlay.queryByText('No matching chats.')).toBeNull();
});

it('draft editor: flushes unsaved edits on unmount, autosaves edits typed during a slow save, and waits for latest edits before Open in WhatsApp', async () => {
  const saved: Array<{ text: string; revision: number }> = [];

  // 1) Unmounting within 600ms flushes the pending edit immediately.
  const unmountSlot = renderSlot<Record<string, never>, typeof rpcContract>(
    { component: () => <WhatsAppDraftPanel threadId="thr_unmount" /> },
    {},
    {
      rpc: rpcHandlers({
        listDrafts: () => ({ ok: true, drafts: [sampleDraft({ text: 'Initial', revision: 1 })] }),
        saveDraft: (input) => {
          saved.push({ text: input.text, revision: input.revision });
          return { ok: true, draft: sampleDraft({ text: input.text, revision: input.revision + 1 }) };
        },
      }),
    },
  );
  const unmountBox = (await unmountSlot.findByRole('textbox', {
    name: 'Draft message for Alex Morgan',
  })) as HTMLTextAreaElement;
  fireEvent.change(unmountBox, { target: { value: 'Quick edit before close' } });
  unmountSlot.unmount();

  await waitFor(() =>
    expect(saved).toEqual([{ text: 'Quick edit before close', revision: 1 }]),
  );

  cleanup();
  resetStoreForTests();

  // 2) Typing during a slow save schedules a follow-up autosave and Open in WhatsApp waits for it.
  const slowCalls: Array<{ text: string; revision: number }> = [];
  let resolveFirstSave: ((res: { ok: true; draft: DraftView }) => void) | null = null;
  let openCalls = 0;

  const slowSlot = renderSlot<Record<string, never>, typeof rpcContract>(
    { component: () => <WhatsAppDraftPanel threadId="thr_slow" /> },
    {},
    {
      rpc: rpcHandlers({
        listDrafts: () => ({ ok: true, drafts: [sampleDraft({ text: 'Start', revision: 1 })] }),
        saveDraft: (input) => {
          slowCalls.push({ text: input.text, revision: input.revision });
          if (slowCalls.length === 1) {
            return new Promise((resolve) => {
              resolveFirstSave = resolve;
            });
          }
          return { ok: true, draft: sampleDraft({ text: input.text, revision: input.revision + 1 }) };
        },
        openDraft: () => {
          openCalls += 1;
          return { ok: true, mode: 'dm_prefill' };
        },
      }),
    },
  );

  const slowBox = (await slowSlot.findByRole('textbox', {
    name: 'Draft message for Alex Morgan',
  })) as HTMLTextAreaElement;
  fireEvent.change(slowBox, { target: { value: 'Version 1' } });
  fireEvent.click(slowSlot.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(slowCalls).toHaveLength(1));

  // Type again while Save 1 is in flight.
  fireEvent.change(slowBox, { target: { value: 'Version 2' } });
  await act(async () => {
    resolveFirstSave?.({ ok: true, draft: sampleDraft({ text: 'Version 1', revision: 2 }) });
  });

  // Follow-up autosave must run with Version 2 on revision 2.
  await waitFor(
    () => expect(slowCalls).toEqual([
      { text: 'Version 1', revision: 1 },
      { text: 'Version 2', revision: 2 },
    ]),
    { timeout: 2500 },
  );

  // Open in WhatsApp must save newer text typed during an in-flight save before opening.
  let resolveOpenSave1: ((res: { ok: true; draft: DraftView }) => void) | null = null;
  slowCalls.length = 0;
  cleanup();
  resetStoreForTests();

  const openSlot = renderSlot<Record<string, never>, typeof rpcContract>(
    { component: () => <WhatsAppDraftPanel threadId="thr_open_race" /> },
    {},
    {
      rpc: rpcHandlers({
        listDrafts: () => ({ ok: true, drafts: [sampleDraft({ text: 'Start', revision: 1 })] }),
        saveDraft: (input) => {
          slowCalls.push({ text: input.text, revision: input.revision });
          if (slowCalls.length === 1) {
            return new Promise((resolve) => {
              resolveOpenSave1 = resolve;
            });
          }
          return { ok: true, draft: sampleDraft({ text: input.text, revision: input.revision + 1 }) };
        },
        openDraft: () => {
          openCalls += 1;
          return { ok: true, mode: 'dm_prefill' };
        },
      }),
    },
  );

  const openBox = (await openSlot.findByRole('textbox', {
    name: 'Draft message for Alex Morgan',
  })) as HTMLTextAreaElement;
  fireEvent.change(openBox, { target: { value: 'Before open' } });
  fireEvent.click(openSlot.getByRole('button', { name: 'Open in WhatsApp' }));
  await waitFor(() => expect(slowCalls).toHaveLength(1));

  // User types extra text before Save 1 returns.
  fireEvent.change(openBox, { target: { value: 'Before open + extra' } });
  await act(async () => {
    resolveOpenSave1?.({ ok: true, draft: sampleDraft({ text: 'Before open', revision: 2 }) });
  });

  await waitFor(() => expect(openCalls).toBe(1));
  expect(slowCalls).toEqual([
    { text: 'Before open', revision: 1 },
    { text: 'Before open + extra', revision: 2 },
  ]);
});

it('draft editor: does not retry a failed autosave in a loop, preserves conflicted text across remount, preserves focus when Save or conflict disappears, and Open in WhatsApp waits for an in-flight autosave', async () => {
  // 1) M1: A failed delayed save runs once per edit, never in an endless retry loop.
  let failSaveCount = 0;
  let shouldFail = true;
  const failSlot = renderSlot<Record<string, never>, typeof rpcContract>(
    { component: () => <WhatsAppDraftPanel threadId="thr_m1" /> },
    {},
    {
      rpc: rpcHandlers({
        listDrafts: () => ({ ok: true, drafts: [sampleDraft({ text: 'Initial', revision: 1 })] }),
        saveDraft: async (input) => {
          failSaveCount += 1;
          await new Promise((resolve) => setTimeout(resolve, 30));
          if (shouldFail) {
            return { ok: false, conflict: false, error: 'gateway down' };
          }
          return { ok: true, draft: sampleDraft({ text: input.text, revision: input.revision + 1 }) };
        },
      }),
    },
  );
  const failBox = (await failSlot.findByRole('textbox', {
    name: 'Draft message for Alex Morgan',
  })) as HTMLTextAreaElement;
  fireEvent.change(failBox, { target: { value: 'Rescue me' } });
  await failSlot.findByRole('alert');
  expect(failSaveCount).toBe(1);
  // Wait longer than two 600ms autosave intervals; save count must stay at 1.
  await new Promise((resolve) => setTimeout(resolve, 1350));
  expect(failSaveCount).toBe(1);

  // Editing again resumes autosave cleanly.
  shouldFail = false;
  fireEvent.change(failBox, { target: { value: 'Rescue me now' } });
  await waitFor(() => expect(failSaveCount).toBe(2), { timeout: 1500 });

  cleanup();
  resetStoreForTests();

  // 2) M3: Unmounting and remounting during an unresolved conflict keeps local text and conflict alert.
  const initial = sampleDraft({ text: 'Start', revision: 1 });
  const agentDraft = sampleDraft({ text: 'Agent words', revision: 2 });
  const m3Rpc = rpcHandlers({
    listDrafts: () => ({ ok: true, drafts: [agentDraft] }),
    saveDraft: (input) => {
      if (input.revision === 1) {
        return { ok: false, conflict: true, draft: agentDraft, error: 'revision conflict' };
      }
      return { ok: true, draft: sampleDraft({ text: input.text, revision: input.revision + 1 }) };
    },
  });
  const conflictSlot1 = renderSlot<Record<string, never>, typeof rpcContract>(
    { component: () => <WhatsAppDraftPanel threadId="thr_m3" /> },
    {},
    {
      rpc: {
        ...m3Rpc,
        listDrafts: () => ({ ok: true, drafts: [initial] }),
      },
    },
  );
  const conflictBox1 = (await conflictSlot1.findByRole('textbox', {
    name: 'Draft message for Alex Morgan',
  })) as HTMLTextAreaElement;
  fireEvent.change(conflictBox1, { target: { value: 'My unsaved words' } });
  fireEvent.click(conflictSlot1.getByRole('button', { name: 'Save' }));
  await conflictSlot1.findByRole('alert');
  conflictSlot1.unmount();

  const conflictSlot2 = renderSlot<Record<string, never>, typeof rpcContract>(
    { component: () => <WhatsAppDraftPanel threadId="thr_m3" /> },
    {},
    { rpc: m3Rpc },
  );
  const conflictBox2 = (await conflictSlot2.findByRole('textbox', {
    name: 'Draft message for Alex Morgan',
  })) as HTMLTextAreaElement;
  expect(conflictBox2.value).toBe('My unsaved words');
  const remountAlert = await conflictSlot2.findByRole('alert');
  expect(remountAlert.textContent).toContain('revision 2');

  // M4 (conflict resolution): Clicking Keep mine while focused does not drop focus to document.body.
  const keepMineBtn = conflictSlot2.getByRole('button', { name: 'Keep mine' });
  keepMineBtn.focus();
  expect(document.activeElement).toBe(keepMineBtn);
  fireEvent.click(keepMineBtn);
  await waitFor(() => expect(conflictSlot2.queryByRole('alert')).toBeNull());
  expect(document.activeElement).not.toBe(document.body);
  expect(conflictSlot2.container.contains(document.activeElement)).toBe(true);

  cleanup();
  resetStoreForTests();

  // 3) M4: Focus does not fall to document.body after clicking Save or when autosave finishes while Save has focus.
  let resolveSlowSave: ((res: { ok: true; draft: DraftView }) => void) | null = null;
  let openCount = 0;
  let saveCallIndex = 0;
  const focusSlot = renderSlot<Record<string, never>, typeof rpcContract>(
    { component: () => <WhatsAppDraftPanel threadId="thr_m4" /> },
    {},
    {
      rpc: rpcHandlers({
        listDrafts: () => ({ ok: true, drafts: [sampleDraft({ text: 'Hello', revision: 1 })] }),
        saveDraft: (input) => {
          saveCallIndex += 1;
          if (saveCallIndex === 2) {
            return new Promise((resolve) => {
              resolveSlowSave = resolve;
            });
          }
          return { ok: true, draft: sampleDraft({ text: input.text, revision: input.revision + 1 }) };
        },
        openDraft: () => {
          openCount += 1;
          return { ok: true, mode: 'dm_prefill' };
        },
      }),
    },
  );
  const focusBox = (await focusSlot.findByRole('textbox', {
    name: 'Draft message for Alex Morgan',
  })) as HTMLTextAreaElement;
  fireEvent.change(focusBox, { target: { value: 'Hello 2' } });
  const saveBtn1 = focusSlot.getByRole('button', { name: 'Save' });
  saveBtn1.focus();
  expect(document.activeElement).toBe(saveBtn1);
  fireEvent.click(saveBtn1);
  await waitFor(() => expect(focusSlot.queryByRole('button', { name: 'Save' })).toBeNull());
  expect(document.activeElement).not.toBe(document.body);
  expect(focusSlot.container.contains(document.activeElement)).toBe(true);

  // L14 + M4: Autosave in flight while Save has focus and user clicks Open in WhatsApp.
  fireEvent.change(focusBox, { target: { value: 'Hello 3' } });
  const saveBtn2 = focusSlot.getByRole('button', { name: 'Save' });
  saveBtn2.focus();
  await waitFor(() => expect(saveCallIndex).toBe(2), { timeout: 1500 });
  const openBtn = focusSlot.getByRole('button', { name: 'Open in WhatsApp' });
  expect(openBtn.getAttribute('aria-disabled')).toBe('false');
  fireEvent.click(openBtn);
  expect(openBtn.textContent).toBe('Opening…');
  expect(openBtn.getAttribute('data-busy')).toBe('true');

  await act(async () => {
    resolveSlowSave?.({ ok: true, draft: sampleDraft({ text: 'Hello 3', revision: 3 }) });
  });
  await waitFor(() => expect(openCount).toBe(1));
  expect(document.activeElement).not.toBe(document.body);
});

it('popover: locks selection and controls during Touch ID, keeps busy contrast and live announcement, blocks second mint after close/reopen, expands scope, sets row titles, and avoids premature load alert', async () => {
  let resolveMint: ((value: { ok: true; grant: GrantSummaryView }) => void) | null = null;
  const chatResolvers: Array<(value: { ok: true; chats: ReturnType<typeof sampleAdminChats> }) => void> = [];
  let mintCount = 0;
  const threeChats = [
    ...sampleAdminChats(),
    {
      jid: '447700900456@s.whatsapp.net',
      name: 'Product Sync and Launch Planning',
      kind: 'group' as const,
      lastMessageAt: '2026-12-08T00:05:00.000Z',
      messageCount: 10,
      unreadCount: 0,
      archived: false,
      canDirectPrefill: false,
    },
  ];

  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      gatewayHealth: () => onlineHealth(),
      threadState: () => ({ grant: null, gateway: onlineHealth() }),
      unlockChats: () =>
        new Promise((resolve) => {
          chatResolvers.push(resolve);
        }),
      mintGrant: () => {
        mintCount += 1;
        return new Promise((resolve) => {
          resolveMint = resolve;
        });
      },
    },
  });

  // L12: Opening while gateway is online must not insert a load-error alert before load finishes.
  act(() => toggle('thr_touch_lock', 'keyboard'));
  expect(overlay.queryByRole('alert')).toBeNull();
  expect(overlay.getByText('Loading WhatsApp chats…')).toBeTruthy();

  await waitFor(() => expect(chatResolvers.length).toBeGreaterThanOrEqual(1));
  expect(overlay.queryByRole('alert')).toBeNull();
  await act(async () => {
    chatResolvers.shift()?.({ ok: true, chats: threeChats });
  });
  await overlay.findByRole('searchbox', { name: 'Filter chats' });

  // L4: Chat names carry full name in title (never JID).
  const longNameEl = overlay.getByText('Product Sync and Launch Planning');
  expect(longNameEl.getAttribute('title')).toBe('Product Sync and Launch Planning');

  // L5/L6/L7: Scope button stays single-line, exposes full list in aria-label and title, and expands on click.
  fireEvent.click(overlay.getByRole('checkbox', { name: /Alex Morgan/ }));
  fireEvent.click(overlay.getByRole('checkbox', { name: /Weekend Hiking/ }));
  fireEvent.click(overlay.getByRole('checkbox', { name: /Product Sync and Launch Planning/ }));
  const scopeBtn = overlay.container.querySelector('button.wa-selection-scope') as HTMLButtonElement;
  expect(scopeBtn).not.toBeNull();
  expect(scopeBtn.getAttribute('aria-expanded')).toBe('false');
  expect(scopeBtn.getAttribute('aria-label')).toContain('Product Sync and Launch Planning');
  fireEvent.click(scopeBtn);
  expect(scopeBtn.getAttribute('aria-expanded')).toBe('true');
  expect(overlay.container.querySelector('.wa-selection-expanded')?.textContent).toBe(
    'Alex Morgan, Weekend Hiking, Product Sync and Launch Planning',
  );
  fireEvent.click(scopeBtn);
  expect(overlay.container.querySelector('.wa-selection-expanded')).toBeNull();

  // M2 + L1: Start Touch ID wait -> all inputs are locked and Waiting for Touch ID has data-busy="true" + live status.
  const grantBtn = overlay.getByRole('button', { name: 'Grant (Touch ID)' });
  fireEvent.click(grantBtn);
  expect(mintCount).toBe(1);
  expect(grantBtn.textContent).toBe('Waiting for Touch ID…');
  expect(grantBtn.getAttribute('data-busy')).toBe('true');
  expect(overlay.getAllByRole('status').some((el) => el.textContent === 'Waiting for Touch ID…')).toBe(true);

  const alexCheckbox = overlay.getByRole('checkbox', { name: /Alex Morgan/ }) as HTMLInputElement;
  const draftRadio = overlay.getByRole('radio', { name: 'Draft-only' }) as HTMLInputElement;
  const historySelect = overlay.getByRole('combobox', { name: 'History window' }) as HTMLSelectElement;
  const durationSelect = overlay.getByRole('combobox', { name: 'Grant duration' }) as HTMLSelectElement;
  const mediaCheckbox = overlay.getByRole('checkbox', { name: 'Media' }) as HTMLInputElement;
  expect(alexCheckbox.disabled).toBe(true);
  expect(draftRadio.disabled).toBe(true);
  expect(historySelect.disabled).toBe(true);
  expect(durationSelect.disabled).toBe(true);
  expect(mediaCheckbox.disabled).toBe(true);

  fireEvent.click(alexCheckbox);
  expect(alexCheckbox.checked).toBe(true);
  expect(scopeBtn.getAttribute('title')).toBe(
    'Alex Morgan, Weekend Hiking, Product Sync and Launch Planning',
  );

  // L3 + L12: Closing and reopening while gateway is already online must not flash a load alert,
  // still shows Waiting for Touch ID, and prevents a second mintGrant.
  act(() => close());
  act(() => toggle('thr_touch_lock', 'keyboard'));
  expect(overlay.queryByRole('alert')).toBeNull();
  await waitFor(() => expect(chatResolvers.length).toBeGreaterThanOrEqual(1));
  await act(async () => {
    chatResolvers.shift()?.({ ok: true, chats: threeChats });
  });
  const reopenedGrantBtn = await overlay.findByRole('button', { name: 'Waiting for Touch ID…' });
  expect(reopenedGrantBtn.getAttribute('data-busy')).toBe('true');
  expect(reopenedGrantBtn.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(reopenedGrantBtn);
  expect(mintCount).toBe(1);

  await act(async () => {
    resolveMint?.({
      ok: true,
      grant: sampleGrant({
        chats: [
          { handle: 'chat_1', name: 'Product Sync and Launch Planning', kind: 'group', canDirectPrefill: false },
        ],
      }),
    });
  });
  const activeChatName = await overlay.findByText('Product Sync and Launch Planning');
  expect(activeChatName.getAttribute('title')).toBe('Product Sync and Launch Planning');
});

it('chip, settings, draft panel and directive: report honest loading/error states, resolve thread/project names in Settings, and reject missing directive id', async () => {
  // L2: Chip does not claim Off before load or after a failed load.
  let rejectThreadState: ((err: Error) => void) | null = null;
  const chipSlot = renderSlot<Record<string, never>, typeof rpcContract>(
    { component: () => <WhatsAppChip threadId="thr_l2" projectId="proj_1" isCompactViewport={false} /> },
    {},
    {
      rpc: rpcHandlers({
        threadState: () =>
          new Promise((_, reject) => {
            rejectThreadState = reject;
          }),
      }),
    },
  );
  const chipBtn = chipSlot.container.querySelector('button[data-whatsapp-chip]')!;
  expect(chipSlot.queryByText('Off')).toBeNull();
  expect(chipBtn.getAttribute('aria-label')).toBe('WhatsApp: checking access');

  await act(async () => {
    rejectThreadState?.(new Error('rpc timeout'));
  });
  await waitFor(() =>
    expect(chipBtn.getAttribute('aria-label')).toBe('WhatsApp: could not check access'),
  );
  expect(chipSlot.queryByText('Off')).toBeNull();

  cleanup();
  resetStoreForTests();

  // L9: Settings stops showing Loading active grants after a failed first load.
  const section = app.settingsSections.find((item) => item.id === 'grants')!;
  const failedSettings = renderSlot(section, {}, {
    rpc: {
      gatewayHealth: () => onlineHealth(),
      listAllGrants: () => {
        throw new Error('gateway disconnected');
      },
    },
  });
  const settingsAlert = await failedSettings.findByRole('alert');
  expect(settingsAlert.textContent).toContain('gateway disconnected');
  expect(failedSettings.queryByText('Loading active grants…')).toBeNull();

  cleanup();
  resetStoreForTests();

  // L17: Settings shows human-readable thread displayTitle and project name when sidebar threads exist.
  const namedSettings = renderSlot(section, {}, {
    sidebarThreads: {
      threads: [
        {
          id: 'thr_named',
          projectId: 'proj_named',
          title: 'Plan weekend hike',
          titleFallback: null,
          displayTitle: 'Plan weekend hike',
          parentThreadId: null,
          lifecycleOwnerThreadId: null,
          sourceThreadId: null,
          sectionId: null,
          originKind: null,
          originPluginId: null,
          providerId: 'claude-code',
          status: 'idle',
          runtimeStatus: 'idle',
          queuedWork: 'none',
          hasPendingInteraction: false,
          activity: {
            workflows: 0,
            backgroundAgents: 0,
            backgroundCommands: 0,
            planMode: 0,
          },
          indicator: 'none',
          indicatorLabel: null,
          isUnread: false,
          isArchived: false,
          archivedAt: null,
          href: '/threads/thr_named',
          isPinned: false,
          pinnedAt: null,
          pinSortKey: null,
          isHidden: false,
          environment: null,
          host: null,
          createdAt: 1,
          updatedAt: 1,
          lastReadAt: null,
          latestAttentionAt: 0,
          parentNotifications: 'auto',
          experimental_workEnvironmentIds: [],
          experimental_statusChangedAt: 1,
        },
      ],
      projects: [
        {
          id: 'proj_named',
          name: 'Outdoor Club',
          isPersonal: false,
          href: '/projects/proj_named',
          settingsHref: '/projects/proj_named/settings',
        },
      ],
    },
    rpc: {
      gatewayHealth: () => onlineHealth(),
      listAllGrants: () => ({
        grants: [
          sampleActiveGrantRow({ grantId: 'gr_named_1', threadId: 'thr_named' }),
          sampleActiveGrantRow({
            grantId: 'gr_named_2',
            threadId: null,
            projectId: 'proj_named',
            pending: true,
          }),
        ],
        gateway: onlineHealth(),
        gatewayError: null,
      }),
    },
  });
  expect(await namedSettings.findByText('Plan weekend hike')).toBeTruthy();
  expect(namedSettings.getByText('Pending new thread (Outdoor Club)')).toBeTruthy();
  expect(namedSettings.queryByText('Thread thr_named')).toBeNull();

  cleanup();
  resetStoreForTests();

  // L10: Drafts panel shows loading state while fetching, and omits empty copy after a failed load.
  let resolveDrafts: ((res: { ok: false; error: string }) => void) | null = null;
  const panelSlot = renderSlot<Record<string, never>, typeof rpcContract>(
    { component: () => <WhatsAppDraftPanel threadId="thr_l10" /> },
    {},
    {
      rpc: rpcHandlers({
        listDrafts: () =>
          new Promise((resolve) => {
            resolveDrafts = resolve;
          }),
      }),
    },
  );
  expect(panelSlot.getByText('Loading WhatsApp drafts…')).toBeTruthy();
  await act(async () => {
    resolveDrafts?.({ ok: false, error: 'drafts unavailable' });
  });
  const panelAlert = await panelSlot.findByRole('alert');
  expect(panelAlert.textContent).toContain('drafts unavailable');
  expect(panelSlot.queryByText(/No WhatsApp drafts for this thread yet/)).toBeNull();

  cleanup();
  resetStoreForTests();

  // L13: Directive without an id shows an alert and never falls back to the first draft.
  const registration = app.messageDirectives.find((item) => item.id === 'whatsapp-draft')!;
  const missingIdSlot = renderSlot(
    registration,
    {
      attributes: {},
      source: '::whatsapp-draft',
      message: {
        id: 'msg_bad',
        threadId: 'thr_bad',
        turnId: 'turn_1',
        projectId: 'proj_1',
      },
      openWorkspaceFile: null,
    },
    {
      rpc: {
        listDrafts: () => ({ ok: true, drafts: [sampleDraft()] }),
      },
    },
  );
  const badAlert = await missingIdSlot.findByRole('alert');
  expect(badAlert.textContent).toContain('missing a draft id');
  expect(missingIdSlot.queryByText('Alex Morgan')).toBeNull();
});
