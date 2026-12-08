import { useEffect, useRef, type KeyboardEvent } from 'react';
import {
  experimental_Icon as Icon,
  useBbNavigate,
  type PluginNavPanelProps,
} from '@get-bb/plugin-sdk/app';
import type { BotSummaryView } from '../../contracts.ts';
import { BotAvatar } from './BotAvatar.tsx';
import { PhasePulseDot, ShimmerText } from './ShimmerText.tsx';
import {
  formatNextConsequence,
  formatRelativeTime,
  isProvisionalSetup,
  parseBotId,
  registerBotsNavigator,
  useBotsBootstrap,
  useNow,
} from './useBotsState.ts';

function resolveAttentionDot(bot: BotSummaryView): 'danger' | 'warn' | 'running' | null {
  if (bot.needsYou || bot.status === 'blocked') {
    if (
      bot.status !== 'blocked' &&
      !bot.hasPendingInteraction &&
      bot.attentionSummary === 'Last check failed'
    ) {
      return 'danger';
    }
    return 'warn';
  }
  if (bot.isRunning || bot.status === 'checking') {
    return 'running';
  }
  // Zero green dots on healthy idle bots
  return null;
}

interface BotSidebarRowProps {
  bot: BotSummaryView;
  selected: boolean;
  nowMs: number;
  onSelect: (botId: string) => void;
}

function BotSidebarRow({ bot, selected, nowMs, onSelect }: BotSidebarRowProps) {
  const consequence = formatNextConsequence(bot);
  const dot = resolveAttentionDot(bot);
  const relativeTime = formatRelativeTime(bot.lastCheckedAt, nowMs);
  const settingUp = isProvisionalSetup(bot);

  return (
    <button
      type="button"
      className={`bots-row${selected ? ' bots-row-selected' : ''}`}
      aria-current={selected ? 'page' : undefined}
      onClick={() => onSelect(bot.id)}
      data-bot-id={bot.id}
      data-sidebar-row="true"
    >
      <BotAvatar
        botId={bot.id}
        status={bot.status}
        needsYou={bot.needsYou}
        isRunning={bot.isRunning}
        size="md"
      />

      <div className="bots-row-body">
        <div className="bots-row-top">
          <span className="bots-row-name">
            {settingUp ? <ShimmerText text={bot.name} active /> : bot.name}
          </span>
          {relativeTime && <span className="bots-row-time">{relativeTime}</span>}
        </div>
        <div className="bots-row-bottom">
          <span
            className="bots-row-sub"
            data-tone={consequence.tone === 'warn' || consequence.tone === 'danger' ? consequence.tone : undefined}
          >
            {consequence.tone === 'shimmer' ? (
              <ShimmerText text={consequence.text} active />
            ) : (
              consequence.text
            )}
          </span>
        </div>
      </div>

      <span className="bots-row-seat" aria-hidden="true">
        {dot && <PhasePulseDot tone={dot} />}
      </span>
    </button>
  );
}

export function BotsSidebar({ subPath }: PluginNavPanelProps) {
  const navigate = useBbNavigate();
  const { data, loading, error, refresh } = useBotsBootstrap();
  const nowMs = useNow();
  const activeBotId = parseBotId(subPath);
  const asideRef = useRef<HTMLElement>(null);

  useEffect(
    () =>
      registerBotsNavigator(nextSubPath => {
        navigate.toPluginPanel('bots', nextSubPath ? { subPath: nextSubPath } : { subPath: '' });
      }),
    [navigate],
  );

  const bots = data?.bots ?? [];
  const needsYouBots = bots.filter(bot => bot.needsYou || bot.status === 'blocked');
  const watchingBots = bots.filter(
    bot => !bot.needsYou && bot.status !== 'blocked' && (bot.status === 'watching' || bot.status === 'checking'),
  );
  const inactiveBots = bots.filter(
    bot => !bot.needsYou && (bot.status === 'paused' || bot.status === 'done'),
  );

  function selectBot(botId: string) {
    navigate.toPluginPanel('bots', { subPath: botId });
  }

  function handleKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Enter') return;
    const rows = Array.from(
      asideRef.current?.querySelectorAll<HTMLButtonElement>('[data-sidebar-row="true"]') ?? [],
    ).filter(row => row.closest('details') === null || row.closest('details')?.open);
    if (rows.length === 0) return;

    const currentIndex = rows.findIndex(el => el === document.activeElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const next = currentIndex < 0 ? rows[0] : rows[(currentIndex + 1) % rows.length];
      next?.focus({ preventScroll: true });
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      const prev =
        currentIndex < 0
          ? rows[rows.length - 1]
          : rows[(currentIndex - 1 + rows.length) % rows.length];
      prev?.focus({ preventScroll: true });
      return;
    }
    if (event.key === 'Enter' && currentIndex >= 0) {
      event.preventDefault();
      const id = rows[currentIndex]?.dataset['botId'];
      if (id) selectBot(id);
    }
  }

  return (
    <aside
      ref={asideRef}
      className="bots-surface bots-sidebar"
      aria-label="Bots roster"
      onKeyDown={handleKeyDown}
    >
      <div className="bots-sidebar-bar">
        <button
          type="button"
          className="bots-new-btn"
          aria-label="New bot"
          title="New bot"
          onClick={() => navigate.toPluginPanel('bots', { subPath: '' })}
        >
          <Icon name="Plus" className="bots-btn-icon" aria-hidden="true" />
          <span>New bot</span>
        </button>
      </div>

      <div className="bots-sidebar-scroll bots-scroll">
        {loading && !data && <p className="bots-sidebar-empty">Loading bots…</p>}

        {error && !data && (
          <div className="bots-sidebar-error">
            <p className="bots-inline-error" role="alert">
              {error}
            </p>
            <button type="button" className="bots-btn" onClick={() => void refresh()}>
              Retry
            </button>
          </div>
        )}

        {!loading && !error && bots.length === 0 && (
          <p className="bots-sidebar-empty">No bots yet.</p>
        )}

        {needsYouBots.length > 0 && (
          <section className="bots-sidebar-section" aria-label="Needs you">
            <div className="bots-section-head bots-section-head-warn">Needs you</div>
            <div className="bots-row-list">
              {needsYouBots.map(bot => (
                <BotSidebarRow
                  key={bot.id}
                  bot={bot}
                  selected={bot.id === activeBotId}
                  nowMs={nowMs}
                  onSelect={selectBot}
                />
              ))}
            </div>
          </section>
        )}

        {watchingBots.length > 0 && (
          <section className="bots-sidebar-section" aria-label="Watching">
            <div className="bots-section-head">Watching</div>
            <div className="bots-row-list">
              {watchingBots.map(bot => (
                <BotSidebarRow
                  key={bot.id}
                  bot={bot}
                  selected={bot.id === activeBotId}
                  nowMs={nowMs}
                  onSelect={selectBot}
                />
              ))}
            </div>
          </section>
        )}

        {inactiveBots.length > 0 && (
          <details className="bots-sidebar-details">
            <summary className="bots-section-head bots-section-summary">
              Paused &amp; done ({inactiveBots.length})
            </summary>
            <div className="bots-row-list">
              {inactiveBots.map(bot => (
                <BotSidebarRow
                  key={bot.id}
                  bot={bot}
                  selected={bot.id === activeBotId}
                  nowMs={nowMs}
                  onSelect={selectBot}
                />
              ))}
            </div>
          </details>
        )}
      </div>
    </aside>
  );
}
