import { useEffect, useRef, useState } from 'react';
import {
  ThreadChat,
  UrlLink,
  experimental_Icon as Icon,
  experimental_NewThreadComposer as NewThreadComposer,
  experimental_useAppPanel as useAppPanel,
  useBbNavigate,
  useRpc,
  type NewThreadRequest,
  type PluginNavPanelProps,
} from '@get-bb/plugin-sdk/app';
import { Chip, ChipPopover, ChipValue } from '@bb-plugins/chip';
import { toast } from 'sonner';
import type { ExecutorConnectionView, rpcContract } from '../../contracts.ts';
import { BOT_INSPECTOR_TAB } from '../constants.ts';
import { BotAvatar } from './BotAvatar.tsx';
import { ExecutorPicker } from './ExecutorPicker.tsx';
import { ShimmerText } from './ShimmerText.tsx';
import {
  errorMessage,
  extractPromptAndOrigin,
  formatUnifiedSchedule,
  isProvisionalSetup,
  openExecutorPickerForBot,
  parseBotId,
  registerBotsNavigator,
  subscribeExecutorPicker,
  useBotDetail,
  useBotsBootstrap,
} from './useBotsState.ts';

function resolveActiveConnection(
  choice: { kind: string; id?: string },
  connections: readonly ExecutorConnectionView[],
): ExecutorConnectionView | null {
  if (choice.kind === 'connection' && choice.id) {
    return connections.find(conn => conn.id === choice.id) ?? null;
  }
  return null;
}

export function BotHeaderContent({ subPath }: PluginNavPanelProps) {
  const botId = parseBotId(subPath);
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const panel = useAppPanel();
  const { data: bootstrap } = useBotsBootstrap();
  const { data, refresh } = useBotDetail(botId);

  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [execOpen, setExecOpen] = useState(false);
  const [execInstant, setExecInstant] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const menuBtnRef = useRef<HTMLButtonElement>(null);
  const fixBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setMenuOpen(false);
    setConfirmDelete(false);
    setExecOpen(false);
  }, [botId]);

  useEffect(() => {
    if (!botId) return;
    return subscribeExecutorPicker(targetBotId => {
      if (targetBotId !== botId) return;
      setExecInstant(true);
      setExecOpen(true);
    });
  }, [botId]);

  if (!botId || !data) return null;

  const { bot } = data;
  const isSettingUp = isProvisionalSetup(bot);
  const isBlocked = bot.status === 'blocked' || bot.blocker !== null;
  const hasUnreadAttention = bot.attentionAt !== null;
  const connections = bootstrap?.executorConnections ?? [];
  const activeConn = resolveActiveConnection(bot.executorChoice, connections);
  const fixAccountLabel =
    bot.executorConnectionName ?? activeConn?.name ?? 'Account';
  const canPause =
    bot.status === 'watching' || bot.status === 'checking' || bot.status === 'blocked';
  const subtitle = isBlocked
    ? (bot.blocker?.summary || 'Needs access')
    : formatUnifiedSchedule(bot);

  async function runAction(
    key: string,
    work: () => Promise<void>,
  ) {
    if (busyAction !== null) return;
    setBusyAction(key);
    try {
      await work();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <div className="bots-surface bots-header-controls">
      <button
        type="button"
        className="bots-header-identity"
        aria-label={`Inspect ${bot.name}`}
        onClick={() => panel.toggleTab({ tab: BOT_INSPECTOR_TAB })}
      >
        <BotAvatar
          botId={bot.id}
          status={bot.status}
          needsYou={bot.needsYou}
          isRunning={bot.isRunning}
          size="sm"
        />
        <span
          className="bots-header-sub"
          data-tone={isBlocked ? 'warn' : undefined}
        >
          {isSettingUp ? <ShimmerText text={subtitle} active /> : subtitle}
        </span>
        <Icon name="ChevronRight" className="bots-header-chevron" aria-hidden="true" />
      </button>

      {isBlocked && (
        <span ref={fixBtnRef as React.RefObject<HTMLSpanElement>}>
          <Chip
            tone="warn"
            icon={<Icon name="Zap" className="bots-btn-icon" aria-hidden="true" />}
            expanded={execOpen}
            aria-label={`Fix ${fixAccountLabel}`}
            onClick={() => {
              setExecInstant(false);
              setExecOpen(true);
            }}
          >
            <ChipValue>Fix {fixAccountLabel}</ChipValue>
          </Chip>
        </span>
      )}

      <button
        ref={menuBtnRef}
        type="button"
        className="bots-icon-btn"
        aria-label="Bot actions"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={() => {
          setConfirmDelete(false);
          setMenuOpen(prev => !prev);
        }}
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="currentColor"
          className="bots-btn-icon"
          aria-hidden="true"
        >
          <circle cx="3.5" cy="8" r="1.25" />
          <circle cx="8" cy="8" r="1.25" />
          <circle cx="12.5" cy="8" r="1.25" />
        </svg>
      </button>

      {menuOpen && (
        <ChipPopover
          aria-label="Bot actions"
          trigger={() => menuBtnRef.current}
          anchor={menuBtnRef.current?.getBoundingClientRect() ?? null}
          width={220}
          className="bots-popover-dialog"
          panelClassName="bots-popover-panel"
          onClose={() => {
            setConfirmDelete(false);
            setMenuOpen(false);
          }}
        >
          <div className="bots-menu-list" role="menu" aria-label="Bot actions">
            <button
              type="button"
              role="menuitem"
              className="bots-menu-item"
              disabled={busyAction !== null || bot.isRunning || !bot.threadId}
              onClick={() =>
                void runAction('run', async () => {
                  const res = await rpc.call('runBotNow', { botId: bot.id });
                  await refresh();
                  setMenuOpen(false);
                  if (res.outcome === 'busy' || res.outcome === 'skipped_busy') {
                    toast('Already running');
                  } else if (res.outcome === 'failed') {
                    toast.error('Check failed');
                  } else {
                    toast.success('Check started');
                  }
                })
              }
            >
              Check now
            </button>

            <button
              type="button"
              role="menuitem"
              className="bots-menu-item"
              disabled={busyAction !== null}
              onClick={() =>
                void runAction('read-toggle', async () => {
                  if (hasUnreadAttention) {
                    await rpc.call('markBotRead', { botId: bot.id });
                    await refresh();
                    setMenuOpen(false);
                    toast.success('Marked read');
                  } else {
                    await rpc.call('markBotUnread', { botId: bot.id });
                    await refresh();
                    setMenuOpen(false);
                    toast.success('Marked unread');
                  }
                })
              }
            >
              {hasUnreadAttention ? 'Mark read' : 'Mark unread'}
            </button>

            <button
              type="button"
              role="menuitem"
              className="bots-menu-item"
              disabled={busyAction !== null}
              onClick={() =>
                void runAction('pause', async () => {
                  const next = canPause ? 'paused' : 'watching';
                  await rpc.call('setBotStatus', { botId: bot.id, status: next });
                  await refresh();
                  setMenuOpen(false);
                  toast.success(next === 'paused' ? 'Bot paused' : 'Bot resumed');
                })
              }
            >
              {canPause ? 'Pause' : 'Resume'}
            </button>

            <button
              type="button"
              role="menuitem"
              className="bots-menu-item"
              disabled={busyAction !== null || !bot.threadId}
              onClick={() =>
                void runAction('clear', async () => {
                  await rpc.call('resetBotContext', { botId: bot.id });
                  await refresh();
                  setMenuOpen(false);
                  toast.success('Context cleared');
                })
              }
            >
              Clear context
            </button>

            <button
              type="button"
              role="menuitem"
              className="bots-menu-item"
              disabled={busyAction !== null}
              onClick={() =>
                void runAction('archive', async () => {
                  await rpc.call('setBotStatus', { botId: bot.id, status: 'archived' });
                  setMenuOpen(false);
                  toast.success('Bot archived');
                  navigate.toPluginPanel('bots', { subPath: '' });
                })
              }
            >
              Archive
            </button>

            <div className="bots-popover-divider" role="separator" />

            {!confirmDelete ? (
              <button
                type="button"
                role="menuitem"
                className="bots-menu-item bots-menu-item-danger"
                disabled={busyAction !== null}
                onClick={() => setConfirmDelete(true)}
              >
                Delete
              </button>
            ) : (
              <div className="bots-menu-confirm" role="group" aria-label="Confirm delete">
                <span className="bots-menu-confirm-label">Delete this bot?</span>
                <div className="bots-menu-confirm-actions">
                  <button
                    type="button"
                    className="bots-btn bots-btn-danger"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runAction('delete', async () => {
                        await rpc.call('deleteBot', { botId: bot.id, archiveThread: true });
                        setMenuOpen(false);
                        toast.success('Bot deleted');
                        navigate.toPluginPanel('bots', { subPath: '' });
                      })
                    }
                  >
                    Confirm delete
                  </button>
                  <button
                    type="button"
                    className="bots-btn bots-btn-ghost"
                    disabled={busyAction !== null}
                    onClick={() => setConfirmDelete(false)}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>
        </ChipPopover>
      )}

      {execOpen && (
        <ExecutorPicker
          botId={bot.id}
          currentChoice={bot.executorChoice}
          connections={connections}
          available={bootstrap?.executorAvailable ?? false}
          trigger={() => fixBtnRef.current ?? menuBtnRef.current}
          anchor={(fixBtnRef.current ?? menuBtnRef.current)?.getBoundingClientRect() ?? null}
          instant={execInstant}
          onClose={() => setExecOpen(false)}
          onUpdated={refresh}
        />
      )}
    </div>
  );
}

function NewBotComposerWorkspace() {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const { data } = useBotsBootstrap();

  useEffect(
    () =>
      registerBotsNavigator(nextSubPath => {
        navigate.toPluginPanel('bots', nextSubPath ? { subPath: nextSubPath } : { subPath: '' });
      }),
    [navigate],
  );

  async function handleSubmit(request: NewThreadRequest) {
    const { initialPrompt, originThreadId } = extractPromptAndOrigin(request.input);
    if (!initialPrompt) {
      toast.error('Describe what the bot should keep an eye on.');
      throw new Error('Prompt is empty');
    }
    try {
      const res = await rpc.call('createBot', {
        initialPrompt,
        projectId: request.projectId,
        providerId: request.providerId,
        model: request.model,
        reasoningLevel: request.reasoningLevel,
        ...(request.serviceTier ? { serviceTier: request.serviceTier } : {}),
        permissionMode: request.permissionMode,
        ...(data?.defaultTimezone ? { timezone: data.defaultTimezone } : {}),
        ...(originThreadId ? { originThreadId } : {}),
      });
      navigate.toPluginPanel('bots', { subPath: res.bot.id });
    } catch (err) {
      toast.error(errorMessage(err));
      throw err;
    }
  }

  return (
    <div className="bots-root bots-new-root">
      <div className="bots-new-stage">
        <div className="bots-surface bots-new-hero">
          <BotAvatar botId="new-bot-welcome" size="lg" />
          <h1 className="bots-new-title">New bot</h1>
        </div>
        <NewThreadComposer
          placeholder="What should a bot keep an eye on?"
          layout="contained"
          draftKey="bots-new"
          className="bots-new-composer"
          onSubmit={handleSubmit}
        />
      </div>
    </div>
  );
}

function BotConversationWorkspace({ botId }: { botId: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const { data: bootstrap } = useBotsBootstrap();
  const { data, loading, error, refresh } = useBotDetail(botId);

  const [recreating, setRecreating] = useState(false);
  const [rerunning, setRerunning] = useState(false);
  const [reopening, setReopening] = useState(false);
  const [blockerExecOpen, setBlockerExecOpen] = useState(false);

  const switchBtnRef = useRef<HTMLButtonElement>(null);
  const lastAutoReadBotIdRef = useRef<string | null>(null);

  useEffect(
    () =>
      registerBotsNavigator(nextSubPath => {
        navigate.toPluginPanel('bots', nextSubPath ? { subPath: nextSubPath } : { subPath: '' });
      }),
    [navigate],
  );

  // Clear unread attention once when opening a bot (manual "Mark unread" stays unread until next visit)
  useEffect(() => {
    if (!data?.bot || data.bot.id !== botId) return;
    if (lastAutoReadBotIdRef.current === botId) return;
    lastAutoReadBotIdRef.current = botId;
    if (data.bot.attentionAt !== null) {
      void rpc.call('markBotRead', { botId }).catch(() => {
        // Ignore transient network errors.
      });
    }
  }, [botId, data?.bot, rpc]);

  // ⌥E keyboard shortcut opens the instant-save Executor picker
  useEffect(() => {
    function onKeyDown(event: globalThis.KeyboardEvent) {
      if (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && event.key.toLowerCase() === 'e') {
        event.preventDefault();
        openExecutorPickerForBot(botId);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [botId]);

  const bot = data?.bot ?? null;
  const isBlocked = Boolean(bot && (bot.status === 'blocked' || bot.blocker !== null));
  const isDone = Boolean(bot && bot.status === 'done');

  if (loading && !data) {
    return (
      <div className="bots-surface bots-root bots-state-center">
        <p className="bots-muted-text">Loading bot…</p>
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="bots-surface bots-root bots-state-center">
        <p className="bots-inline-error" role="alert">
          {error}
        </p>
        <div className="bots-state-actions">
          <button type="button" className="bots-btn" onClick={() => void refresh()}>
            Retry
          </button>
          <button
            type="button"
            className="bots-btn bots-btn-ghost"
            onClick={() => navigate.toPluginPanel('bots', { subPath: '' })}
          >
            Back to Bots
          </button>
        </div>
      </div>
    );
  }

  if (!data || !bot) {
    return (
      <div className="bots-surface bots-root bots-state-center">
        <p className="bots-muted-text">Bot not found.</p>
        <button
          type="button"
          className="bots-btn"
          onClick={() => navigate.toPluginPanel('bots', { subPath: '' })}
        >
          Back to Bots
        </button>
      </div>
    );
  }

  const connections = bootstrap?.executorConnections ?? [];
  const activeConn = resolveActiveConnection(bot.executorChoice, connections);
  const showReconnect = Boolean(
    activeConn?.webUrl &&
      (activeConn.health.state === 'degraded' ||
        activeConn.health.state === 'reauth' ||
        activeConn.status === 'signed-out' ||
        bot.blocker?.fix === 'sign_in'),
  );

  async function handleRerun() {
    if (rerunning || !bot?.threadId) return;
    setRerunning(true);
    try {
      const res = await rpc.call('runBotNow', { botId: bot.id });
      await refresh();
      if (res.outcome === 'busy' || res.outcome === 'skipped_busy') {
        toast('Already running');
      } else if (res.outcome === 'failed') {
        toast.error('Re-run failed');
      } else {
        toast.success('Re-running check…');
      }
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setRerunning(false);
    }
  }

  async function handleReopen() {
    if (reopening || !bot) return;
    setReopening(true);
    try {
      await rpc.call('setBotStatus', { botId: bot.id, status: 'watching' });
      await refresh();
      toast.success('Bot reopened');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setReopening(false);
    }
  }

  async function handleRecreateThread() {
    if (recreating || !bot) return;
    setRecreating(true);
    try {
      await rpc.call('recreateBotThread', { botId: bot.id });
      await refresh();
      toast.success('Thread recreated');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setRecreating(false);
    }
  }

  return (
    <div className="bots-root bots-conversation-root">
      {isBlocked && (
        <section
          className="bots-surface bots-docked-bar bots-docked-bar-warn"
          aria-label="Bot needs access"
          data-testid="bots-blocker-card"
        >
          <div className="bots-docked-copy">
            <strong className="bots-blocker-title">Needs access</strong>
            <span className="bots-docked-summary">
              {bot.blocker?.summary || 'This bot is blocked and cannot verify its sources.'}
              {bot.blocker?.missing && bot.blocker.missing.length > 0
                ? ` (${bot.blocker.missing.join(', ')})`
                : ''}
            </span>
          </div>
          <div className="bots-blocker-actions">
            {showReconnect && activeConn?.webUrl && (
              <UrlLink className="bots-btn bots-btn-primary" href={activeConn.webUrl}>
                Reconnect
              </UrlLink>
            )}
            <button
              ref={switchBtnRef}
              type="button"
              className={showReconnect ? 'bots-btn' : 'bots-btn bots-btn-primary'}
              onClick={() => setBlockerExecOpen(true)}
            >
              Switch account
            </button>
            <button
              type="button"
              className="bots-btn bots-btn-ghost"
              disabled={rerunning || bot.isRunning || !bot.threadId}
              onClick={() => void handleRerun()}
            >
              {rerunning ? 'Running…' : 'Re-run'}
            </button>
          </div>
        </section>
      )}

      {!isBlocked && isDone && (
        <section
          className="bots-surface bots-docked-bar"
          aria-label="Bot completed"
          data-testid="bots-done-bar"
        >
          <div className="bots-docked-copy">
            <strong className="bots-docked-label">Completed</strong>
            {bot.statusSummary && <span className="bots-docked-summary">{bot.statusSummary}</span>}
          </div>
          <div className="bots-blocker-actions">
            <button
              type="button"
              className="bots-btn"
              disabled={reopening}
              onClick={() => void handleReopen()}
            >
              {reopening ? 'Reopening…' : 'Reopen'}
            </button>
          </div>
        </section>
      )}

      {blockerExecOpen && (
        <ExecutorPicker
          botId={bot.id}
          currentChoice={bot.executorChoice}
          connections={connections}
          available={bootstrap?.executorAvailable ?? false}
          trigger={() => switchBtnRef.current}
          anchor={switchBtnRef.current?.getBoundingClientRect() ?? null}
          onClose={() => setBlockerExecOpen(false)}
          onUpdated={refresh}
        />
      )}

      {bot.threadId ? (
        <div className="bots-chat-frame">
          <ThreadChat
            key={bot.threadId}
            threadId={bot.threadId}
            variant="full"
            layout="contained"
            permissionPolicy="editable"
            className="bots-chat"
          />
        </div>
      ) : (
        <div className="bots-surface bots-state-center">
          <p className="bots-muted-text">This bot&apos;s thread was deleted.</p>
          <button
            type="button"
            className="bots-btn bots-btn-primary"
            disabled={recreating}
            onClick={() => void handleRecreateThread()}
          >
            {recreating ? 'Recreating…' : 'Recreate thread'}
          </button>
        </div>
      )}
    </div>
  );
}

export function BotsWorkspace({ subPath }: PluginNavPanelProps) {
  const botId = parseBotId(subPath);
  if (!botId) {
    return <NewBotComposerWorkspace />;
  }
  return <BotConversationWorkspace key={botId} botId={botId} />;
}
