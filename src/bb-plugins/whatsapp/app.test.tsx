// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, it } from 'vitest';
import { loadPluginApp, renderSlot, type PluginRpcTestHandlers } from '@get-bb/plugin-sdk/testing/app';
import type { ActiveGrantRowView, DraftView, GatewayHealthView, GrantSummaryView, rpcContract } from './contracts.ts';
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

it('chip: shows Off when thread has no grant, active chat/tier when granted, and warn tone when WhatsApp Desktop is not running', async () => {
  let grant: GrantSummaryView | null = null;
  const slot = renderSlot<Record<string, never>, typeof rpcContract>(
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
          gateway: onlineHealth({ whatsappDesktopRunning: true }),
        }),
      }),
    },
  );

  expect(slot.getByText('Off')).toBeTruthy();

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

  // Chip warns when WhatsApp Desktop is not running.
  const chipBtn = await waitFor(() => {
    const el = slot.container.querySelector('button[data-whatsapp-chip]');
    expect(el?.getAttribute('data-tone')).toBe('warn');
    return el as HTMLButtonElement;
  });
  expect(chipBtn.getAttribute('title')).toContain('WhatsApp Desktop is not running');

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

  // Fork A: chats auto-load without clicking any Unlock button.
  const search = await overlay.findByRole('searchbox', { name: 'Filter chats' });
  expect(overlay.queryByRole('button', { name: /Unlock chats/ })).toBeNull();

  // Duration defaults to 7d (10080).
  const durationSelect = overlay.getByRole('combobox', { name: 'Grant duration' }) as HTMLSelectElement;
  expect(durationSelect.value).toBe('10080');

  // Filter chats and select Alex Morgan.
  fireEvent.change(search, { target: { value: 'Alex' } });
  expect(overlay.queryByText('Weekend Hiking')).toBeNull();

  const chatCheckbox = overlay.getByRole('checkbox', { name: /Alex Morgan/ });
  fireEvent.click(chatCheckbox);

  // Switch to Draft-only, 7d window, and Until revoked duration.
  fireEvent.click(overlay.getByRole('radio', { name: 'Draft-only' }));
  fireEvent.change(overlay.getByRole('combobox', { name: 'History window' }), {
    target: { value: '7' },
  });
  fireEvent.change(durationSelect, { target: { value: 'until-revoked' } });

  fireEvent.click(overlay.getByRole('button', { name: 'Grant (Touch ID)' }));

  // Active view shows granted chat, tier, window, Until revoked, and Revoke button.
  expect(await overlay.findByRole('button', { name: 'Revoke' })).toBeTruthy();
  expect(overlay.getByText('Draft-only')).toBeTruthy();
  expect(overlay.getByText('7d window')).toBeTruthy();
  expect(overlay.getByText('Until revoked')).toBeTruthy();
  expect(overlay.getByText('Alex Morgan')).toBeTruthy();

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
      openThreadPanel: (options) => {
        openedPanels.push(options);
        return true;
      },
      rpc: {
        listDrafts: () => ({ ok: true, drafts: [draft] }),
        openDraft: () => ({ ok: true, mode: 'dm_prefill' }),
      },
    },
  );

  expect(await slot.findByText('Alex Morgan')).toBeTruthy();
  expect(slot.getByText('DM')).toBeTruthy();
  expect(slot.getByText('Direct prefill')).toBeTruthy();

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
  expect(openedPanels).toEqual([{ actionId: 'drafts' }]);
});

it('draft side panel saves edits and resolves revision conflicts with Load latest', async () => {
  const initial = sampleDraft({ text: 'First draft', revision: 1 });
  const conflicting = sampleDraft({ text: 'Newer agent draft', revision: 2 });

  const slot = renderSlot<Record<string, never>, typeof rpcContract>(
    { component: () => <WhatsAppDraftPanel threadId="thr_panel" /> },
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

  const box = (await slot.findByRole('textbox', {
    name: 'Draft message for Alex Morgan',
  })) as HTMLTextAreaElement;
  expect(box.value).toBe('First draft');

  fireEvent.change(box, { target: { value: 'My manual edit' } });
  fireEvent.click(slot.getByRole('button', { name: 'Save' }));

  const alert = await slot.findByRole('alert');
  expect(alert.textContent).toContain('revision 2');
  expect(box.value).toBe('My manual edit');

  fireEvent.click(slot.getByRole('button', { name: 'Load latest' }));
  expect(box.value).toBe('Newer agent draft');
});
