// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  loadPluginApp,
  renderSlot,
  type CapturedPluginApp,
  type PluginRpcTestHandlers,
} from '@get-bb/plugin-sdk/testing/app';
import type {
  BotCardView,
  BotDetailView,
  BotDraftView,
  BotRunView,
  BotSummaryView,
  ExecutorConnectionView,
  rpcContract,
} from './contracts.ts';
import { BOT_INSPECTOR_TAB } from './src/constants.ts';
import { BotAvatar } from './src/ui/BotAvatar.tsx';
import { parseBotId } from './src/ui/useBotsState.ts';

beforeAll(() => {
  if (typeof HTMLDialogElement !== 'undefined') {
    HTMLDialogElement.prototype.showModal = function showModal() {
      this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function close() {
      this.removeAttribute('open');
    };
  }
});

afterEach(() => {
  cleanup();
});

type NavPanelFixedTab = Extract<
  CapturedPluginApp['tabs'][number],
  { context: { kind: 'nav-panel' }; availability: 'fixed' }
>;

function asNavPanelFixedTab(tab: CapturedPluginApp['tabs'][number]): NavPanelFixedTab {
  if (tab.context.kind !== 'nav-panel' || tab.availability !== 'fixed') {
    throw new Error('Expected fixed nav-panel tab');
  }
  return tab as NavPanelFixedTab;
}

function hasRpcCall(
  calls: ReadonlyArray<{ method: string; input: unknown }>,
  method: string,
  expected?: Record<string, unknown>,
): boolean {
  return calls.some(call => {
    if (call.method !== method) return false;
    if (!expected) return true;
    const input = call.input as Record<string, unknown> | null | undefined;
    if (!input || typeof input !== 'object') return false;
    return Object.entries(expected).every(([k, v]) =>
      typeof v === 'object' && v !== null
        ? JSON.stringify(input[k]) === JSON.stringify(v)
        : input[k] === v,
    );
  });
}

const PERSONAL_CONNECTION: ExecutorConnectionView = {
  id: 'conn_personal',
  name: 'Personal',
  url: 'https://exec.example.test',
  host: 'exec.example.test',
  webUrl: 'https://exec.example.test/connect',
  approvalMode: 'model',
  status: 'signed-in',
  isDefault: true,
  health: {
    state: 'ok',
    checkedAt: 1_700_000_000_000,
    message: null,
    apps: [
      { app: 'Mail', account: 'team@acme.example', ok: true, reason: null },
      { app: 'Calendar', account: 'team@acme.example', ok: true, reason: null },
    ],
    toolCount: 8,
  },
};

const WORK_CONNECTION: ExecutorConnectionView = {
  id: 'conn_work',
  name: 'Acme Desk',
  url: 'https://work-exec.example.test',
  host: 'work-exec.example.test',
  webUrl: 'https://work-exec.example.test/connect',
  approvalMode: 'model',
  status: 'signed-in',
  isDefault: false,
  health: {
    state: 'degraded',
    checkedAt: 1_700_000_000_000,
    message: 'Helpdesk token expired',
    apps: [
      { app: 'Helpdesk', account: 'desk@acme.example', ok: false, reason: 'Token expired' },
    ],
    toolCount: 4,
  },
};

function makeBotSummary(overrides: Partial<BotSummaryView> = {}): BotSummaryView {
  return {
    id: 'bot_followup',
    name: 'Follow-up Watcher',
    status: 'watching',
    threadId: 'thr_followup',
    threadGeneration: 1,
    scheduleLabel: 'Weekdays 09:00',
    cron: '0 9 * * 1-5',
    timezone: 'Europe/London',
    wakeups: [],
    blocker: null,
    statusSummary: null,
    attentionSummary: null,
    attentionAt: null,
    executorChoice: { kind: 'connection', id: 'conn_personal' },
    executorConnectionName: 'Personal',
    pushEnabled: true,
    unreadRunCount: 0,
    hasPendingInteraction: false,
    isRunning: false,
    needsYou: false,
    lastCheckedAt: Date.now() - 5 * 60_000,
    lastAttemptAt: Date.now() - 5 * 60_000,
    lastRunStatus: 'nothing_to_do',
    nextRunAt: Date.now() + 60 * 60_000,
    reviewAt: null,
    onReview: null,
    consecutiveFailures: 0,
    admissions7d: 0,
    updatedAt: Date.now(),
    ...overrides,
  };
}

function makeBotDetail(overrides: Partial<BotDetailView> = {}): BotDetailView {
  return {
    ...makeBotSummary(),
    projectId: 'proj_acme',
    originThreadId: 'thr_origin_1',
    originProjectId: 'proj_acme',
    providerId: 'codex',
    agreement: 'Check Acme Support Ticket #42 weekday mornings and draft a polite follow-up.',
    state: { ticket: '#42', stage: 'waiting' },
    createdAt: Date.now() - 86_400_000,
    ...overrides,
  };
}

function makeDraft(overrides: Partial<BotDraftView> = {}): BotDraftView {
  return {
    id: 'drf_ticket_42',
    botId: 'bot_followup',
    title: 'Chase Acme Support Ticket #42',
    body: 'Hi team, checking in on Acme Support Ticket #42.',
    link: 'https://mail.example.test/tickets/42',
    createdAt: Date.now() - 120_000,
    ...overrides,
  };
}

function makeRun(overrides: Partial<BotRunView> = {}): BotRunView {
  const startedAt = Date.now() - 300_000;
  return {
    id: 'run_quiet_1',
    botId: 'bot_followup',
    trigger: 'schedule',
    kind: 'llm_turn',
    status: 'nothing_to_do',
    summary: null,
    error: null,
    startedAt,
    finishedAt: startedAt + 180,
    ...overrides,
  };
}

function makeBotCard(overrides: Partial<BotCardView> = {}): BotCardView {
  return {
    id: 'bot_followup',
    name: 'Follow-up Watcher',
    status: 'watching',
    statusSummary: 'Waiting for ticket update.',
    attentionSummary: null,
    blocker: null,
    scheduleLabel: 'Weekdays 09:00',
    executorChoice: { kind: 'connection', id: 'conn_personal' },
    executorConnectionName: 'Personal',
    providerId: 'codex',
    model: 'gpt-5',
    needsYou: false,
    lastCheckedAt: Date.now() - 60_000,
    nextRunAt: Date.now() + 3_600_000,
    panelPath: '/plugins/bots/bots/bot_followup',
    readOnlyNote: 'Drafts only',
    ...overrides,
  };
}

function makeRpcHandlers(
  overrides: Partial<PluginRpcTestHandlers<typeof rpcContract>> = {},
): PluginRpcTestHandlers<typeof rpcContract> {
  const defaultBot = makeBotDetail();
  return {
    bootstrap: async () => ({
      bots: [makeBotSummary()],
      needsYouCount: 0,
      executorAvailable: true,
      executorConnections: [PERSONAL_CONNECTION, WORK_CONNECTION],
      notifications: {
        bbPushEnabled: true,
        quietHoursSummary: '22:00-07:30',
      },
      defaultTimezone: 'Europe/London',
    }),
    getBot: async () => ({
      bot: defaultBot,
      runs: [makeRun()],
      threads: [
        {
          threadId: 'thr_prev_1',
          botId: 'bot_followup',
          generation: 1,
          providerId: 'codex',
          createdAt: Date.now() - 7_200_000,
          retiredAt: Date.now() - 3_600_000,
        },
      ],
      threadStatus: 'idle',
      model: 'gpt-5',
      reasoningLevel: 'medium',
    }),
    getBotCard: async () => ({ bot: makeBotCard() }),
    getBotDraft: async () => ({ draft: makeDraft() }),
    listLinkedBots: async () => ({ bots: [], needsYouCount: 0 }),
    createBot: async input => ({
      bot: makeBotSummary({
        id: 'bot_created',
        name: input.name?.trim() || 'New bot',
      }),
    }),
    updateBot: async input => ({
      bot: makeBotDetail({
        id: input.botId,
        name: input.name ?? defaultBot.name,
        agreement: input.agreement ?? defaultBot.agreement,
        pushEnabled: input.pushEnabled ?? defaultBot.pushEnabled,
      }),
    }),
    setExecutor: async ({ botId, executorChoice }) => ({
      bot: makeBotDetail({ id: botId, executorChoice, status: 'checking', blocker: null }),
    }),
    rotateProvider: async ({ botId, providerId }) => ({
      bot: makeBotDetail({ id: botId, providerId, threadGeneration: 2 }),
      previousThreadId: 'thr_followup',
      threadId: 'thr_rotated',
      generation: 2,
    }),
    setBotStatus: async ({ botId, status }) => ({
      bot: makeBotSummary({ id: botId, status }),
    }),
    markBotRead: async () => ({ ok: true as const }),
    markBotUnread: async () => ({ ok: true as const }),
    runBotNow: async () => ({
      runId: 'run_manual_1',
      outcome: 'dispatched',
    }),
    resetBotContext: async () => ({ ok: true as const }),
    recreateBotThread: async ({ botId }) => ({
      bot: makeBotDetail({ id: botId, threadId: 'thr_recreated' }),
    }),
    deleteBot: async () => ({ ok: true as const }),
    listExecutorConnections: async () => ({
      available: true,
      connections: [PERSONAL_CONNECTION, WORK_CONNECTION],
    }),
    testNotify: async () => ({
      policy: { allowed: true, reason: null, deferredUntil: null },
      delivered: ['bb'],
      results: [{ channel: 'bb', status: 'sent', detail: 'Delivered to my-phone' }],
    }),
    ...overrides,
  };
}

describe('BotAvatar deterministic SVG generator', () => {
  it('generates deterministic silhouettes, sizes, and live expression states', () => {
    const first = render(<BotAvatar botId="bot_alpha" status="watching" size="md" label="Alpha" />);
    const avatar1 = first.getByRole('img', { name: 'Alpha' });
    const silhouette1 = avatar1.getAttribute('data-silhouette');
    expect(silhouette1).toBeTruthy();
    expect(avatar1.getAttribute('data-state')).toBe('watching');
    expect(avatar1.style.width).toBe('28px');
    expect(avatar1.querySelector('.bots-avatar-badge')).toBeNull();
    first.unmount();

    // Same ID renders the exact same deterministic silhouette
    const repeat = render(<BotAvatar botId="bot_alpha" status="blocked" size="sm" label="Alpha blocked" />);
    const avatarRepeat = repeat.getByRole('img', { name: 'Alpha blocked' });
    expect(avatarRepeat.getAttribute('data-silhouette')).toBe(silhouette1);
    expect(avatarRepeat.getAttribute('data-state')).toBe('alert');
    expect(avatarRepeat.style.width).toBe('20px');
    expect(avatarRepeat.querySelector('.bots-avatar-badge')).not.toBeNull();
    repeat.unmount();

    // Paused and done states map to sleepy and sparkle expressions
    const doneRender = render(<BotAvatar botId="bot_beta" status="done" size="lg" label="Beta done" />);
    const avatarDone = doneRender.getByRole('img', { name: 'Beta done' });
    expect(avatarDone.getAttribute('data-state')).toBe('done');
    expect(avatarDone.style.width).toBe('32px');
    expect(avatarDone.querySelector('.bots-avatar-sparkle')).not.toBeNull();
    doneRender.unmount();

    const pausedRender = render(<BotAvatar botId="bot_gamma" status="paused" label="Gamma paused" />);
    expect(pausedRender.getByRole('img', { name: 'Gamma paused' }).getAttribute('data-state')).toBe('paused');
  });
});

describe('bb-plugin-bots Stage 3 native UI', () => {
  it('registers navPanel with headerContent, flush fixed tab, cross-thread slots, and zero overlays', async () => {
    const app = await loadPluginApp(() => import('./app.tsx'));

    expect(app.navPanels).toHaveLength(1);
    const panel = app.navPanels[0]!;
    expect(panel.id).toBe('bots');
    expect(panel.headerContent).toBeDefined();
    expect(panel.experimental_sidebar).toBeDefined();
    expect(panel.experimental_usePageTitle).toBeDefined();
    expect(panel.experimental_useBadge).toBeDefined();

    expect(app.tabs).toHaveLength(1);
    const tab = asNavPanelFixedTab(app.tabs[0]!);
    expect(tab.id).toBe(BOT_INSPECTOR_TAB.id);
    expect(tab.layout).toBe('flush');
    expect(tab.useVisible?.({ subPath: '' })).toBe(false);
    expect(tab.useVisible?.({ subPath: 'bot_followup' })).toBe(true);

    expect(app.settingsSections.map(s => s.id)).toEqual(['notifications']);
    expect(app.appOverlays).toHaveLength(0);
    expect(app.messageDirectives.map(d => d.id)).toEqual(['bot-card', 'bot-draft']);
    expect(app.pendingInteractions.map(p => p.id)).toEqual(['bots-confirm-executor']);
    expect(app.threadInfoSections.map(s => s.id)).toEqual(['linked-bots']);
    expect(app.threadContextSegments.map(s => s.id)).toEqual(['linked-bots-attention']);
  });

  it('renders calm sidebar with 3 groups, zero green dots on healthy rows, and keyboard navigation', async () => {
    const app = await loadPluginApp(() => import('./app.tsx'));
    const Sidebar = app.navPanels[0]!.experimental_sidebar!;

    const slot = renderSlot(
      { component: Sidebar },
      { subPath: '' },
      {
        rpc: makeRpcHandlers({
          bootstrap: async () => ({
            bots: [
              makeBotSummary({
                id: 'bot_urgent',
                name: 'Ticket Escalation',
                needsYou: true,
                attentionSummary: 'Draft ready',
                attentionAt: Date.now() - 60_000,
              }),
              makeBotSummary({
                id: 'bot_calm',
                name: 'Status Digest',
                status: 'watching',
                needsYou: false,
                scheduleLabel: 'Daily 08:00',
              }),
              makeBotSummary({
                id: 'bot_paused',
                name: 'Archive Watcher',
                status: 'paused',
                needsYou: false,
              }),
            ],
            needsYouCount: 1,
            executorAvailable: true,
            executorConnections: [PERSONAL_CONNECTION],
            notifications: {
              bbPushEnabled: true,
              quietHoursSummary: null,
            },
            defaultTimezone: 'Europe/London',
          }),
        }),
      },
    );

    await waitFor(() => {
      expect(screen.getByText('Ticket Escalation')).toBeTruthy();
    });

    // No duplicate "Bots" heading
    expect(screen.queryByText('Bots')).toBeNull();
    expect(screen.getByText('Needs you')).toBeTruthy();
    expect(screen.getByText('Watching')).toBeTruthy();
    expect(screen.getByText('Paused & done (1)')).toBeTruthy();

    // Zero status dots on healthy idle row
    const calmRow = screen.getByText('Status Digest').closest('button')!;
    expect(calmRow.querySelector('[data-dot]')).toBeNull();
    // Attention row carries amber dot
    const urgentRow = screen.getByText('Ticket Escalation').closest('button')!;
    expect(urgentRow.querySelector('[data-dot="warn"]')).not.toBeNull();

    // Keyboard navigation: ArrowDown moves to first row, ArrowDown moves to second, Enter navigates
    const aside = screen.getByLabelText('Bots roster');
    fireEvent.keyDown(aside, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(urgentRow);
    fireEvent.keyDown(aside, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(calmRow);
    fireEvent.keyDown(aside, { key: 'Enter' });

    expect(slot.inspection.navigateCalls).toContainEqual({
      method: 'toPluginPanel',
      path: 'bots',
      options: { subPath: 'bot_calm' },
    });
  });

  it('creates a new bot via native experimental_NewThreadComposer and navigates to it', async () => {
    const app = await loadPluginApp(() => import('./app.tsx'));
    const panel = app.navPanels[0]!;

    const slot = renderSlot(
      { component: panel.component },
      { subPath: '' },
      { rpc: makeRpcHandlers() },
    );

    const input = await waitFor(() =>
      screen.getByPlaceholderText('What should a bot keep an eye on?'),
    );
    fireEvent.change(input, {
      target: { value: 'Watch Acme Support Ticket #42 every weekday morning' },
    });
    fireEvent.click(screen.getByTestId('bb-new-thread-composer-submit'));

    await waitFor(() => {
      expect(slot.inspection.navigateCalls).toContainEqual({
        method: 'toPluginPanel',
        path: 'bots',
        options: { subPath: 'bot_created' },
      });
    });

    const createCall = slot.inspection.rpcCalls.find(c => c.method === 'createBot');
    expect(createCall?.input).toMatchObject({
      initialPrompt: 'Watch Acme Support Ticket #42 every weekday morning',
      projectId: 'project-test',
      providerId: 'codex',
      model: 'gpt-5',
      reasoningLevel: 'medium',
      permissionMode: 'auto',
      timezone: 'Europe/London',
    });
  });

  it('keeps healthy header calm (no Executor chip, no Check-now button) and shows Fix chip only when blocked', async () => {
    const app = await loadPluginApp(() => import('./app.tsx'));
    const Header = app.navPanels[0]!.headerContent!;
    const toggleTab = vi.fn(() => true);

    // 1. Healthy view (90% silence)
    const healthySlot = renderSlot(
      { component: Header },
      { subPath: 'bot_followup' },
      {
        rpc: makeRpcHandlers(),
        experimental_panel: { toggleTab },
      },
    );

    const identityBtn = await waitFor(() =>
      screen.getByRole('button', { name: 'Inspect Follow-up Watcher' }),
    );
    expect(screen.getByText('Weekdays 09:00')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Fix /i })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Check now' })).toBeNull();

    // Clicking identity toggles fixed Info tab
    fireEvent.click(identityBtn);
    expect(toggleTab).toHaveBeenCalledWith({ tab: BOT_INSPECTOR_TAB });

    // Overflow menu has Check now, Pause, Clear context, Archive, and 2-step Delete
    fireEvent.click(screen.getByRole('button', { name: 'Bot actions' }));
    expect(screen.getByRole('menuitem', { name: 'Check now' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Pause' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Clear context' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Archive' })).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    expect(screen.getByRole('button', { name: 'Confirm delete' })).toBeTruthy();
    healthySlot.lifecycle.unmount();

    // 2. Blocked view (exception)
    const blockedSlot = renderSlot(
      { component: Header },
      { subPath: 'bot_followup' },
      {
        rpc: makeRpcHandlers({
          getBot: async () => ({
            bot: makeBotDetail({
              status: 'blocked',
              needsYou: true,
              executorChoice: { kind: 'connection', id: 'conn_work' },
              executorConnectionName: 'Acme Desk',
              blocker: {
                code: 'missing_access',
                summary: 'Helpdesk needs reconnection',
                fix: 'switch_account',
              },
            }),
            runs: [],
            threads: [],
            threadStatus: 'idle',
            model: 'gpt-5',
            reasoningLevel: 'medium',
          }),
        }),
      },
    );

    const fixBtn = await waitFor(() =>
      screen.getByRole('button', { name: 'Fix Acme Desk' }),
    );
    fireEvent.click(fixBtn);
    const personalOption = await waitFor(() =>
      screen.getByRole('option', { name: /Personal/i }),
    );
    fireEvent.click(personalOption);

    await waitFor(() => {
      expect(
        hasRpcCall(blockedSlot.inspection.rpcCalls, 'setExecutor', {
          executorChoice: { kind: 'connection', id: 'conn_personal' },
        }),
      ).toBe(true);
    });
  });

  it('auto-clears unread attention on open, pings markDesktopActive, and renders inline ::bot-draft directives', async () => {
    const app = await loadPluginApp(() => import('./app.tsx'));
    const panel = app.navPanels[0]!;

    const slot = renderSlot(
      { component: panel.component },
      { subPath: 'bot_followup' },
      {
        rpc: makeRpcHandlers({
          getBot: async () => ({
            bot: makeBotDetail({
              needsYou: true,
              attentionSummary: 'Chase Acme Support Ticket #42',
              attentionAt: Date.now() - 60_000,
            }),
            runs: [makeRun()],
            threads: [],
            threadStatus: 'idle',
            model: 'gpt-5',
            reasoningLevel: 'medium',
          }),
        }),
      },
    );

    // Opening an unread bot clears unread attention automatically
    await waitFor(() => {
      expect(hasRpcCall(slot.inspection.rpcCalls, 'markBotRead', { botId: 'bot_followup' })).toBe(
        true,
      );
    });
    // Zero buried top-of-thread decision cards or overlapping jump pills
    expect(screen.queryByTestId('bots-pending-decision-card')).toBeNull();
    expect(screen.queryByTestId('bots-attention-jump-pill')).toBeNull();
    slot.lifecycle.unmount();

    // Inline ::bot-draft directive renders inside the message with Copy draft & Open link
    const draftDirective = app.messageDirectives.find(d => d.id === 'bot-draft')!;
    const draftSlot = renderSlot(
      { component: draftDirective.component },
      {
        attributes: { id: 'drf_ticket_42' },
        source: '::bot-draft{id="drf_ticket_42"}',
        message: { id: 'msg_draft', threadId: 'thr_followup', turnId: null, projectId: 'proj_acme' },
        openWorkspaceFile: null,
      },
      {
        rpc: makeRpcHandlers(),
        openUrl: () => true,
      },
    );

    await waitFor(() => {
      expect(screen.getByTestId('bots-draft-directive')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: /Copy draft/i }));
    await waitFor(() => {
      expect(draftSlot.inspection.experimental_clipboardWrites).toContainEqual({
        text: 'Hi team, checking in on Acme Support Ticket #42.',
      });
    });

    fireEvent.click(screen.getByRole('button', { name: /Open link/i }));
    expect(draftSlot.inspection.navigateCalls).toContainEqual({
      method: 'openUrl',
      url: 'https://mail.example.test/tickets/42',
    });
    draftSlot.lifecycle.unmount();

    // Header overflow menu toggles Mark unread on a read bot
    const headerSlot = renderSlot(
      { component: panel.headerContent! },
      { subPath: 'bot_followup' },
      { rpc: makeRpcHandlers() },
    );
    const actionsBtn = await waitFor(() => screen.getByRole('button', { name: 'Bot actions' }));
    fireEvent.click(actionsBtn);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Mark unread' }));
    await waitFor(() => {
      expect(
        hasRpcCall(headerSlot.inspection.rpcCalls, 'markBotUnread', { botId: 'bot_followup' }),
      ).toBe(true);
    });
    headerSlot.lifecycle.unmount();
  });

  it('renders docked Completed bar with 1-click Reopen when bot status is done', async () => {
    const app = await loadPluginApp(() => import('./app.tsx'));
    const panel = app.navPanels[0]!;

    const slot = renderSlot(
      { component: panel.component },
      { subPath: 'bot_followup' },
      {
        rpc: makeRpcHandlers({
          getBot: async () => ({
            bot: makeBotDetail({
              status: 'done',
              needsYou: true,
              statusSummary: 'Filing appeared on the registry.',
              attentionSummary: 'Completed',
              attentionAt: Date.now() - 60_000,
            }),
            runs: [makeRun()],
            threads: [],
            threadStatus: 'idle',
            model: 'gpt-5',
            reasoningLevel: 'medium',
          }),
        }),
      },
    );

    const doneBar = await waitFor(() => screen.getByTestId('bots-done-bar'));
    expect(doneBar.textContent).toContain('Completed');
    expect(doneBar.textContent).toContain('Filing appeared on the registry.');
    fireEvent.click(within(doneBar).getByRole('button', { name: 'Reopen' }));

    await waitFor(() => {
      expect(
        hasRpcCall(slot.inspection.rpcCalls, 'setBotStatus', {
          botId: 'bot_followup',
          status: 'watching',
        }),
      ).toBe(true);
    });
    slot.lifecycle.unmount();
  });

  it('keeps healthy workspace free of docked bars and renders docked blocker bar with Reconnect, Switch account, and Re-run when blocked', async () => {
    const app = await loadPluginApp(() => import('./app.tsx'));
    const panel = app.navPanels[0]!;

    // 1. Healthy bot has zero docked chrome
    const healthy = renderSlot(
      { component: panel.component },
      { subPath: 'bot_followup' },
      { rpc: makeRpcHandlers() },
    );
    await waitFor(() => {
      expect(hasRpcCall(healthy.inspection.rpcCalls, 'getBot')).toBe(true);
    });
    expect(screen.queryByTestId('bots-blocker-card')).toBeNull();
    expect(screen.queryByTestId('bots-done-bar')).toBeNull();
    healthy.lifecycle.unmount();

    // 2. Blocked bot renders docked blocker bar with Reconnect link, Switch account, and Re-run
    const blocked = renderSlot(
      { component: panel.component },
      { subPath: 'bot_followup' },
      {
        rpc: makeRpcHandlers({
          getBot: async () => ({
            bot: makeBotDetail({
              status: 'blocked',
              needsYou: true,
              executorChoice: { kind: 'connection', id: 'conn_work' },
              executorConnectionName: 'Acme Desk',
              blocker: {
                code: 'missing_access',
                summary: 'Helpdesk token expired on Acme Desk',
                missing: ['Helpdesk'],
                fix: 'sign_in',
              },
            }),
            runs: [],
            threads: [],
            threadStatus: 'idle',
            model: 'gpt-5',
            reasoningLevel: 'medium',
          }),
        }),
      },
    );

    const card = await waitFor(() => screen.getByTestId('bots-blocker-card'));
    expect(card.textContent).toContain('Helpdesk token expired on Acme Desk');
    expect(card.textContent).toContain('Helpdesk');
    const reconnect = within(card).getByRole('link', { name: 'Reconnect' });
    expect(reconnect.getAttribute('href')).toBe('https://work-exec.example.test/connect');
    expect(within(card).getByRole('button', { name: 'Switch account' })).toBeTruthy();

    // Re-run button calls runBotNow
    fireEvent.click(within(card).getByRole('button', { name: 'Re-run' }));
    await waitFor(() => {
      expect(hasRpcCall(blocked.inspection.rpcCalls, 'runBotNow')).toBe(true);
    });
    blocked.lifecycle.unmount();
  });

  it('renders slim 3-section Info pane with zero Save buttons, Edit in chat, instant toggles, and provider rotation confirm', async () => {
    const app = await loadPluginApp(() => import('./app.tsx'));
    const inspectorTab = asNavPanelFixedTab(app.tabs[0]!);

    const slot = renderSlot(
      { component: inspectorTab.component },
      { subPath: 'bot_followup' },
      {
        rpc: makeRpcHandlers({
          getBot: async () => ({
            bot: makeBotDetail(),
            runs: [
              makeRun({ id: 'r1', status: 'nothing_to_do' }),
              makeRun({ id: 'r2', status: 'failed', error: 'Connection timed out' }),
            ],
            threads: [
              {
                threadId: 'thr_prev_1',
                botId: 'bot_followup',
                generation: 1,
                providerId: 'codex',
                createdAt: Date.now() - 7_200_000,
                retiredAt: Date.now() - 3_600_000,
              },
            ],
            threadStatus: 'idle',
            model: 'gpt-5',
            reasoningLevel: 'medium',
          }),
        }),
        composer: {
          scope: { kind: 'thread', threadId: 'thr_followup' },
          text: '',
        },
      },
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Schedule & Agreement' })).toBeTruthy();
    });

    // Exactly 3 Info sections and ZERO Save buttons
    expect(screen.getByRole('heading', { name: 'Access & Runtime' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: /Activity & Alerts/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Save/i })).toBeNull();

    // Quiet run + expandable error + collapsed memory
    expect(screen.getByText('Nothing new')).toBeTruthy();
    expect(screen.getByText('Error details')).toBeTruthy();
    expect(screen.getByText('Advanced (Memory)')).toBeTruthy();

    // Edit in chat prefills the active thread composer
    fireEvent.click(screen.getByRole('button', { name: 'Edit in chat' }));
    expect(slot.inspection.composer.text).toContain('Change the agreement: ');
    expect(slot.inspection.composer.focusCount).toBeGreaterThan(0);

    // Notifications instant-save switch
    const pushSwitch = screen.getByRole('switch', { name: 'Notifications' });
    expect(pushSwitch.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(pushSwitch);
    await waitFor(() => {
      expect(hasRpcCall(slot.inspection.rpcCalls, 'updateBot', { pushEnabled: false })).toBe(true);
    });

    // Cross-provider switch shows 1-line confirm then calls rotateProvider
    const providerInput = screen.getByLabelText('Provider ID');
    fireEvent.change(providerInput, { target: { value: 'gemini' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply execution selection' }));

    const confirmRegion = await waitFor(() =>
      screen.getByRole('region', { name: 'Confirm provider switch' }),
    );
    expect(confirmRegion.textContent).toContain('Starts a fresh thread keeping state and history.');
    fireEvent.click(within(confirmRegion).getByRole('button', { name: 'Switch' }));

    await waitFor(() => {
      expect(hasRpcCall(slot.inspection.rpcCalls, 'rotateProvider', { providerId: 'gemini' })).toBe(
        true,
      );
    });
  });

  it('renders ::bot-card directive (with Fix account only when blocked) and exception-only thread context segment', async () => {
    const app = await loadPluginApp(() => import('./app.tsx'));
    const directive = app.messageDirectives[0]!;
    const contextSegment = app.threadContextSegments[0]!;
    const infoSection = app.threadInfoSections[0]!;

    // 1. Healthy ::bot-card hides Fix account
    const healthyCard = renderSlot(
      { component: directive.component },
      {
        attributes: { id: 'bot_followup' },
        source: '::bot-card{id="bot_followup"}',
        message: { id: 'msg_1', threadId: 'thr_origin_1', turnId: null, projectId: 'proj_acme' },
        openWorkspaceFile: null,
      },
      { rpc: makeRpcHandlers() },
    );

    await waitFor(() => {
      expect(screen.getByTestId('bots-card-directive')).toBeTruthy();
    });
    expect(screen.queryByRole('button', { name: 'Fix account' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Open bot/i }));
    expect(healthyCard.inspection.navigateCalls).toContainEqual({
      method: 'toPluginPanel',
      path: 'bots',
      options: { subPath: 'bot_followup' },
    });
    healthyCard.lifecycle.unmount();

    // 2. Blocked ::bot-card shows Fix account
    const blockedCard = renderSlot(
      { component: directive.component },
      {
        attributes: { id: 'bot_followup' },
        source: '::bot-card{id="bot_followup"}',
        message: { id: 'msg_1', threadId: 'thr_origin_1', turnId: null, projectId: 'proj_acme' },
        openWorkspaceFile: null,
      },
      {
        rpc: makeRpcHandlers({
          getBotCard: async () => ({
            bot: makeBotCard({
              status: 'blocked',
              needsYou: true,
              blocker: { code: 'missing_access', summary: 'Needs Helpdesk access', fix: 'switch_account' },
            }),
          }),
        }),
      },
    );
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Fix account' })).toBeTruthy();
    });
    blockedCard.lifecycle.unmount();

    // 3. Exception-only threadContextSegment: false when healthy, true when needsYouCount > 0
    let visibleResult = false;
    function ContextVisibilityProbe({ threadId }: { threadId: string }) {
      visibleResult = contextSegment.useVisible!({ threadId, projectId: 'proj_acme', environment: null });
      return <div data-testid="ctx-vis">{visibleResult ? 'shown' : 'hidden'}</div>;
    }

    const quietCtx = renderSlot(
      { component: ContextVisibilityProbe },
      { threadId: 'thr_origin_1' },
      {
        rpc: makeRpcHandlers({
          listLinkedBots: async () => ({ bots: [makeBotSummary()], needsYouCount: 0 }),
        }),
      },
    );
    await waitFor(() => {
      expect(hasRpcCall(quietCtx.inspection.rpcCalls, 'listLinkedBots')).toBe(true);
    });
    expect(screen.getByTestId('ctx-vis').textContent).toBe('hidden');
    quietCtx.lifecycle.unmount();

    const alertCtx = renderSlot(
      { component: ContextVisibilityProbe },
      { threadId: 'thr_origin_1' },
      {
        rpc: makeRpcHandlers({
          listLinkedBots: async () => ({
            bots: [makeBotSummary({ needsYou: true, status: 'blocked' })],
            needsYouCount: 1,
          }),
        }),
      },
    );
    await waitFor(() => {
      expect(screen.getByTestId('ctx-vis').textContent).toBe('shown');
    });
    alertCtx.lifecycle.unmount();

    // 4. Thread Info section lists linked bots
    const infoSlot = renderSlot(
      { component: infoSection.component },
      { threadId: 'thr_origin_1', projectId: 'proj_acme', environment: null },
      {
        rpc: makeRpcHandlers({
          listLinkedBots: async () => ({ bots: [makeBotSummary()], needsYouCount: 0 }),
        }),
      },
    );
    await waitFor(() => {
      expect(screen.getByText('Follow-up Watcher')).toBeTruthy();
    });
    infoSlot.lifecycle.unmount();
  });

  it('renders global NotificationSettings with policy-aware Send test alert', async () => {
    const app = await loadPluginApp(() => import('./app.tsx'));
    const settingsSlot = app.settingsSections[0]!;

    const slot = renderSlot(
      { component: settingsSlot.component },
      {},
      { rpc: makeRpcHandlers() },
    );

    await waitFor(() => {
      expect(screen.getByText('BB notifications')).toBeTruthy();
    });
    expect(screen.getByText('22:00-07:30')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Send test alert' }));
    await waitFor(() => {
      expect(screen.getByText('Delivered to my-phone')).toBeTruthy();
    });
    expect(screen.getByTestId('bots-notify-policy').textContent).toContain('Allowed');
    expect(slot.inspection.rpcCalls.some(c => c.method === 'testNotify')).toBe(true);
  });

  it('renders ConfirmExecutorInteraction and submits approve or decline', async () => {
    const app = await loadPluginApp(() => import('./app.tsx'));
    const interactionSlot = app.pendingInteractions[0]!;
    const submit = vi.fn(async () => {});
    const cancel = vi.fn(async () => {});

    const slot = renderSlot(
      { component: interactionSlot.component },
      {
        interaction: {
          id: 'int_1',
          threadId: 'thr_origin_1',
          title: 'Bind "Follow-up Watcher" to Executor "Acme Desk"?',
          payload: {
            botName: 'Follow-up Watcher',
            targetConnectionId: 'conn_work',
            targetConnectionName: 'Acme Desk',
            currentConnectionName: 'Personal',
            callerConnectionName: 'Personal',
          },
          createdAt: Date.now(),
          expiresAt: null,
        },
        submit,
        cancel,
      },
      { rpc: makeRpcHandlers() },
    );

    expect(screen.getByTestId('bots-confirm-executor-interaction')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Use Acme Desk' }));
    await waitFor(() => {
      expect(submit).toHaveBeenCalledWith({ approved: true });
    });

    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    await waitFor(() => {
      expect(submit).toHaveBeenCalledWith({ approved: false });
    });
    slot.lifecycle.unmount();
  });

  it('keeps native ThreadChat and NewThreadComposer outside .bots-surface while styling plugin chrome', async () => {
    const app = await loadPluginApp(() => import('./app.tsx'));
    const panel = app.navPanels[0]!;

    // 1. New bot view: composer sits outside .bots-surface; hero carries .bots-surface
    const newSlot = renderSlot(
      { component: panel.component },
      { subPath: '' },
      { rpc: makeRpcHandlers() },
    );
    const composerInput = await waitFor(() =>
      screen.getByPlaceholderText('What should a bot keep an eye on?'),
    );
    expect(composerInput.closest('.bots-surface')).toBeNull();
    expect(screen.getByRole('heading', { name: 'New bot' }).closest('.bots-surface')).not.toBeNull();
    newSlot.lifecycle.unmount();

    // 2. Active bot view: ThreadChat frame sits outside .bots-surface; docked blocker bar carries .bots-surface
    const chatSlot = renderSlot(
      { component: panel.component },
      { subPath: 'bot_followup' },
      {
        rpc: makeRpcHandlers({
          getBot: async () => ({
            bot: makeBotDetail({
              status: 'blocked',
              needsYou: true,
              blocker: {
                code: 'missing_access',
                summary: 'Helpdesk disconnected',
                fix: 'switch_account',
              },
            }),
            runs: [makeRun()],
            threads: [],
            threadStatus: 'idle',
            model: 'gpt-5',
            reasoningLevel: 'medium',
          }),
        }),
      },
    );
    const blockerCard = await waitFor(() => screen.getByTestId('bots-blocker-card'));
    expect(blockerCard.closest('.bots-surface')).not.toBeNull();
    const chatFrame = document.querySelector('.bots-chat-frame');
    expect(chatFrame).not.toBeNull();
    expect(chatFrame?.closest('.bots-surface')).toBeNull();
    chatSlot.lifecycle.unmount();

    // 3. Deleted-thread fallback carries .bots-surface
    const deletedSlot = renderSlot(
      { component: panel.component },
      { subPath: 'bot_followup' },
      {
        rpc: makeRpcHandlers({
          getBot: async () => ({
            bot: makeBotDetail({ threadId: null }),
            runs: [],
            threads: [],
            threadStatus: null,
            model: 'gpt-5',
            reasoningLevel: 'medium',
          }),
        }),
      },
    );
    const recreateBtn = await waitFor(() =>
      screen.getByRole('button', { name: 'Recreate thread' }),
    );
    expect(recreateBtn.closest('.bots-surface')).not.toBeNull();
    deletedSlot.lifecycle.unmount();
  });

  it('parses bot subPath segments safely', () => {
    expect(parseBotId('')).toBeNull();
    expect(parseBotId('/bot_123')).toBe('bot_123');
    expect(parseBotId('bot_123/extra?tab=info')).toBe('bot_123');
  });
});
