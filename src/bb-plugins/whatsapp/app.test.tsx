// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, it } from 'vitest';
import { loadPluginApp, renderSlot, type PluginRpcTestHandlers } from '@get-bb/plugin-sdk/testing/app';
import type { DraftView, GrantSummaryView, rpcContract } from './contracts.ts';
import { WhatsAppChip } from './chip.tsx';
import { WhatsAppDraftPanel } from './draft-panel.tsx';
import { close, resetStoreForTests, toggle } from './store.ts';

const app = await loadPluginApp(() => import('./app.tsx'));

type WhatsAppRpcHandlers = PluginRpcTestHandlers<typeof rpcContract>;

function rpcHandlers(overrides: Partial<WhatsAppRpcHandlers>): WhatsAppRpcHandlers {
  return {
    gatewayHealth: () => ({ online: true, version: '0.1.0', backend: 'sqlite-desktop' }),
    unlockChats: () => ({ ok: true, chats: [] }),
    mintGrant: () => ({ ok: false, code: 'gateway_error', error: 'unexpected mintGrant call' }),
    revokeGrant: () => ({ revoked: false }),
    threadState: () => ({
      grant: null,
      gateway: { online: true, version: '0.1.0', backend: 'sqlite-desktop' },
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

it('chip: shows Off when thread has no grant, then shows active chat and tier when granted', async () => {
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
          gateway: { online: true, version: '0.1.0', backend: 'sqlite-desktop' },
        }),
      }),
    },
  );

  expect(slot.getByText('Off')).toBeTruthy();

  grant = sampleGrant({ tier: 'draft-only' });
  cleanup();
  resetStoreForTests();

  const activeSlot = renderSlot<Record<string, never>, typeof rpcContract>(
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
          gateway: { online: true, version: '0.1.0', backend: 'sqlite-desktop' },
        }),
      }),
    },
  );

  expect(await activeSlot.findByText(/Alex Morgan/)).toBeTruthy();
  expect(activeSlot.getByText(/Draft/)).toBeTruthy();
});

it('popover: unlock chats -> filter & select -> grant (Touch ID) -> active view -> revoke', async () => {
  let currentGrant: GrantSummaryView | null = null;

  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      gatewayHealth: () => ({ online: true, version: '0.1.0', backend: 'sqlite-desktop' }),
      threadState: () => ({
        grant: currentGrant,
        gateway: { online: true, version: '0.1.0', backend: 'sqlite-desktop' },
      }),
      unlockChats: () => ({
        ok: true,
        chats: [
          {
            jid: '447700900123@s.whatsapp.net',
            name: 'Alex Morgan',
            kind: 'dm',
            lastMessageAt: '2026-12-08T00:10:00.000Z',
            messageCount: 42,
            unreadCount: 2,
            archived: false,
            canDirectPrefill: true,
          },
          {
            jid: '120363044112233445@g.us',
            name: 'Weekend Hiking',
            kind: 'group',
            lastMessageAt: '2026-12-08T00:15:00.000Z',
            messageCount: 15,
            unreadCount: 0,
            archived: false,
            canDirectPrefill: false,
          },
        ],
      }),
      mintGrant: (input) => {
        const req = input as {
          chatJids: string[];
          tier: 'read-only' | 'draft-only';
          allowMedia: boolean;
          windowDays: 7 | 30 | 90;
        };
        currentGrant = sampleGrant({
          tier: req.tier,
          allowMedia: req.allowMedia,
          windowDays: req.windowDays,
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

  const unlockBtn = await overlay.findByRole('button', { name: 'Unlock chats (Touch ID)' });
  fireEvent.click(unlockBtn);

  // Filter chats and select Alex Morgan.
  const search = await overlay.findByRole('searchbox', { name: 'Filter chats' });
  fireEvent.change(search, { target: { value: 'Alex' } });
  expect(overlay.queryByText('Weekend Hiking')).toBeNull();

  const chatCheckbox = overlay.getByRole('checkbox', { name: /Alex Morgan/ });
  fireEvent.click(chatCheckbox);

  // Switch to Draft-only and 7d window.
  fireEvent.click(overlay.getByRole('radio', { name: 'Draft-only' }));
  fireEvent.change(overlay.getByRole('combobox', { name: 'History window' }), {
    target: { value: '7' },
  });

  fireEvent.click(overlay.getByRole('button', { name: 'Grant (Touch ID)' }));

  // Active view shows granted chat, tier, window, and Revoke button.
  expect(await overlay.findByRole('button', { name: 'Revoke' })).toBeTruthy();
  expect(overlay.getByText('Draft-only')).toBeTruthy();
  expect(overlay.getByText('7d window')).toBeTruthy();
  expect(overlay.getByText('Alex Morgan')).toBeTruthy();

  const mintCall = overlay.rpcCalls.find((call) => call.method === 'mintGrant');
  expect(mintCall?.input).toMatchObject({
    threadId: 'thr_flow',
    chatJids: ['447700900123@s.whatsapp.net'],
    tier: 'draft-only',
    windowDays: 7,
    allowMedia: true,
  });

  // Revoke clears active grant and returns to unlock view.
  fireEvent.click(overlay.getByRole('button', { name: 'Revoke' }));
  expect(await overlay.findByRole('button', { name: 'Unlock chats (Touch ID)' })).toBeTruthy();
});

it('popover: displays Touch ID denial error alert', async () => {
  const overlay = renderSlot(app.appOverlays[0]!, {}, {
    rpc: {
      gatewayHealth: () => ({ online: true, version: '0.1.0', backend: 'sqlite-desktop' }),
      threadState: () => ({
        grant: null,
        gateway: { online: true, version: '0.1.0', backend: 'sqlite-desktop' },
      }),
      unlockChats: () => ({
        ok: false,
        code: 'touch_id_denied',
        error: 'human presence verification denied',
      }),
    },
  });

  act(() => toggle('thr_denied', 'keyboard'));
  fireEvent.click(await overlay.findByRole('button', { name: 'Unlock chats (Touch ID)' }));
  const alert = await overlay.findByRole('alert');
  expect(alert.textContent).toContain('human presence verification denied');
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
