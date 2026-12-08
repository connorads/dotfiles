import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChipPopover } from '@bb-plugins/chip';
import type { AdminChatView, GatewayHealthView, GrantSummaryView, GrantTierView } from './contracts.ts';
import { WhatsAppMark } from './mark.tsx';
import {
  activeGrantOf,
  formatRemaining,
  mintGrant,
  openWhatsAppApp,
  refreshHealth,
  revokeGrant,
  unlockChats,
  useNow,
  visibleChip,
  type Anchor,
} from './store.ts';

type WindowOption = 7 | 30 | 90;
type DurationOption = 60 | 1440 | 10080 | 43200 | null;

function durationToValue(ttlMinutes: DurationOption): string {
  return ttlMinutes === null ? 'until-revoked' : String(ttlMinutes);
}

function parseDurationValue(raw: string): DurationOption {
  if (raw === 'until-revoked') return null;
  const parsed = Number(raw);
  if (parsed === 60 || parsed === 1440 || parsed === 10080 || parsed === 43200) {
    return parsed;
  }
  return 10080;
}

export function WhatsAppPopover({
  threadId,
  projectId,
  grant: rawGrant,
  gateway,
  anchor,
  instant,
  onClose,
}: {
  threadId: string | null;
  projectId: string | null;
  grant: GrantSummaryView | null;
  gateway: GatewayHealthView | null;
  anchor: Anchor;
  instant: boolean;
  onClose: () => void;
}) {
  const now = useNow(15_000, rawGrant !== null && rawGrant.expiresAt !== null);
  const activeGrant = activeGrantOf(rawGrant, now);

  const [chats, setChats] = useState<readonly AdminChatView[] | null>(null);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [tier, setTier] = useState<GrantTierView>('read-only');
  const [windowDays, setWindowDays] = useState<WindowOption>(30);
  const [ttlMinutes, setTtlMinutes] = useState<DurationOption>(10080);
  const [allowMedia, setAllowMedia] = useState(true);
  const [busy, setBusy] = useState<'load' | 'grant' | 'revoke' | 'health' | 'open-app' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const attemptedLoadRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadChats = useCallback(async () => {
    setBusy('load');
    setError(null);
    const result = await unlockChats();
    if (!mountedRef.current) return;
    setBusy(null);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setChats(result.chats);
    setSelected((prev) => {
      const available = new Set(result.chats.map((chat) => chat.jid));
      const next = new Set<string>();
      for (const jid of prev) {
        if (available.has(jid)) next.add(jid);
      }
      return next;
    });
  }, []);

  useEffect(() => {
    if (activeGrant) {
      attemptedLoadRef.current = false;
      setChats(null);
      setSelected(new Set());
      setError(null);
    }
  }, [activeGrant]);

  const gatewayOnline = gateway?.online === true;

  // Automatically load the local chat directory as soon as the popover opens while online.
  useEffect(() => {
    if (!gatewayOnline) {
      attemptedLoadRef.current = false;
      return;
    }
    if (activeGrant !== null || chats !== null || attemptedLoadRef.current) return;
    attemptedLoadRef.current = true;
    void loadChats();
  }, [activeGrant, gatewayOnline, chats, loadChats]);

  const selectableChats = useMemo(
    () => (chats ?? []).filter((chat) => chat.kind === 'dm' || chat.kind === 'group'),
    [chats],
  );

  const filteredChats = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return selectableChats;
    return selectableChats.filter((chat) => chat.name.toLowerCase().includes(trimmed));
  }, [selectableChats, query]);

  const handleRefresh = async () => {
    setBusy('health');
    setError(null);
    const nextHealth = await refreshHealth();
    if (!mountedRef.current) return;
    setBusy(null);
    if (nextHealth?.online && activeGrant === null) {
      attemptedLoadRef.current = true;
      await loadChats();
    }
  };

  const handleOpenWhatsApp = async () => {
    setBusy('open-app');
    setError(null);
    const result = await openWhatsAppApp();
    if (!mountedRef.current) return;
    setBusy(null);
    if (!result.ok) {
      setError(result.error);
    }
  };

  const toggleChat = (jid: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(jid)) next.delete(jid);
      else next.add(jid);
      return next;
    });
  };

  const handleGrant = async () => {
    if (selected.size === 0) return;
    setBusy('grant');
    setError(null);
    const result = await mintGrant({
      threadId,
      ...(threadId === null ? { projectId } : {}),
      chatJids: Array.from(selected),
      tier,
      allowMedia,
      windowDays,
      ttlMinutes,
    });
    if (!mountedRef.current) return;
    setBusy(null);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setChats(null);
    setSelected(new Set());
  };

  const handleRevoke = async () => {
    if (!activeGrant) return;
    setBusy('revoke');
    setError(null);
    const revoked = await revokeGrant(threadId, activeGrant.grantId, projectId);
    if (!mountedRef.current) return;
    setBusy(null);
    if (!revoked) {
      setError('Could not revoke WhatsApp grant.');
    }
  };

  const desktopStopped = gateway !== null && gateway.online && !gateway.whatsappDesktopRunning;
  const statusText =
    gateway === null
      ? 'Checking…'
      : gateway.online
        ? `Gateway online (${gateway.version})`
        : 'Gateway offline';

  return (
    <ChipPopover
      aria-label="WhatsApp access"
      trigger={visibleChip}
      anchor={anchor}
      width={420}
      instant={instant}
      panelClassName="wa-panel"
      onClose={onClose}
    >
      <header className="wa-header">
        <div className="wa-title-row">
          <WhatsAppMark />
          <strong>WhatsApp</strong>
          <span
            className="wa-status-pill"
            data-state={gateway === null ? 'checking' : gateway.online ? 'online' : 'offline'}
          >
            {statusText}
          </span>
        </div>
        <button
          type="button"
          className="wa-btn-ghost"
          disabled={busy !== null}
          onClick={() => void handleRefresh()}
          aria-label="Refresh gateway status"
        >
          Refresh
        </button>
      </header>

      {gateway && !gateway.online && (
        <div className="wa-alert" role="alert">
          {gateway.error}
        </div>
      )}

      {desktopStopped && (
        <div className="wa-warn-banner" role="status">
          <span>WhatsApp Desktop is not running. Messages may be stale until it opens.</span>
          <button
            type="button"
            className="wa-btn-warn"
            disabled={busy !== null}
            onClick={() => void handleOpenWhatsApp()}
          >
            {busy === 'open-app' ? 'Opening…' : 'Open WhatsApp'}
          </button>
        </div>
      )}

      {error && (
        <div className="wa-alert" role="alert">
          {error}
        </div>
      )}

      {activeGrant ? (
        <div className="wa-active">
          <div className="wa-meta-row">
            <span className="wa-badge" data-tier={activeGrant.tier}>
              {activeGrant.tier === 'draft-only' ? 'Draft-only' : 'Read-only'}
            </span>
            <span className="wa-meta-item">{activeGrant.windowDays}d window</span>
            <span className="wa-meta-item">{activeGrant.allowMedia ? 'Media on' : 'Media off'}</span>
            <span className="wa-meta-item wa-expiry">{formatRemaining(activeGrant.expiresAt, now)}</span>
          </div>

          <ul className="wa-chat-list wa-granted-list" aria-label="Granted WhatsApp chats">
            {activeGrant.chats.map((chat) => (
              <li key={chat.handle} className="wa-granted-row">
                <span className="wa-chat-name">{chat.name}</span>
                <span className="wa-kind-badge" data-kind={chat.kind}>
                  {chat.kind === 'dm' ? 'DM' : 'Group'}
                </span>
              </li>
            ))}
          </ul>

          <p className="wa-hint">
            {threadId === null
              ? 'Applies to this new thread when you send your first message. Subthreads stay Off.'
              : 'Scoped to this thread only. Agents never see phone numbers and cannot send messages.'}
          </p>

          <footer className="wa-footer">
            <button
              type="button"
              className="wa-btn-danger"
              disabled={busy !== null}
              onClick={() => void handleRevoke()}
            >
              {busy === 'revoke' ? 'Revoking…' : 'Revoke'}
            </button>
          </footer>
        </div>
      ) : (
        <div className="wa-setup">
          {chats === null ? (
            <div className="wa-unlock-box">
              {busy === 'load' || gateway === null ? (
                <p className="wa-hint" role="status">
                  Loading WhatsApp chats…
                </p>
              ) : (
                <>
                  <p className="wa-hint">
                    {gateway.online
                      ? 'Could not load your local WhatsApp chat directory.'
                      : 'Start local wa-gateway to choose chats for this thread.'}
                  </p>
                  <button
                    type="button"
                    className="wa-btn-ghost"
                    disabled={busy !== null}
                    onClick={() => void handleRefresh()}
                  >
                    Try again
                  </button>
                </>
              )}
            </div>
          ) : (
            <>
              <div className="wa-search-wrap">
                <input
                  type="search"
                  className="wa-search"
                  aria-label="Filter chats"
                  placeholder="Filter chats…"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </div>

              <div className="wa-chat-list" role="group" aria-label="Select WhatsApp chats">
                {filteredChats.length === 0 ? (
                  <p className="wa-empty">No matching chats.</p>
                ) : (
                  filteredChats.map((chat) => {
                    const checked = selected.has(chat.jid);
                    return (
                      <label key={chat.jid} className="wa-chat-option">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleChat(chat.jid)}
                        />
                        <span className="wa-chat-main">
                          <span className="wa-chat-name">{chat.name}</span>
                          <span className="wa-chat-sub">
                            {chat.messageCount} msgs{chat.unreadCount > 0 ? ` · ${chat.unreadCount} unread` : ''}
                          </span>
                        </span>
                        <span className="wa-kind-badge" data-kind={chat.kind}>
                          {chat.kind === 'dm' ? 'DM' : 'Group'}
                        </span>
                      </label>
                    );
                  })
                )}
              </div>

              <div className="wa-controls">
                <fieldset className="wa-fieldset">
                  <legend>Tier</legend>
                  <div className="wa-radio-row">
                    <label className="wa-radio-label">
                      <input
                        type="radio"
                        name="wa-tier"
                        value="read-only"
                        checked={tier === 'read-only'}
                        onChange={() => setTier('read-only')}
                      />
                      Read-only
                    </label>
                    <label className="wa-radio-label">
                      <input
                        type="radio"
                        name="wa-tier"
                        value="draft-only"
                        checked={tier === 'draft-only'}
                        onChange={() => setTier('draft-only')}
                      />
                      Draft-only
                    </label>
                  </div>
                </fieldset>

                <div className="wa-inline-controls">
                  <label className="wa-select-label">
                    <span>Window</span>
                    <select
                      aria-label="History window"
                      value={String(windowDays)}
                      onChange={(event) => {
                        const value = Number(event.target.value);
                        if (value === 7 || value === 30 || value === 90) setWindowDays(value);
                      }}
                    >
                      <option value="7">7d</option>
                      <option value="30">30d</option>
                      <option value="90">90d</option>
                    </select>
                  </label>

                  <label className="wa-select-label">
                    <span>Duration</span>
                    <select
                      aria-label="Grant duration"
                      value={durationToValue(ttlMinutes)}
                      onChange={(event) => setTtlMinutes(parseDurationValue(event.target.value))}
                    >
                      <option value="60">1h</option>
                      <option value="1440">24h</option>
                      <option value="10080">7d</option>
                      <option value="43200">30d</option>
                      <option value="until-revoked">Until revoked</option>
                    </select>
                  </label>
                </div>

                <label className="wa-checkbox-label">
                  <input
                    type="checkbox"
                    checked={allowMedia}
                    onChange={(event) => setAllowMedia(event.target.checked)}
                  />
                  Allow media &amp; voice transcription
                </label>

                <p className="wa-hint">
                  One Touch ID tap confirms the exact chats, tier, and duration.
                </p>
              </div>

              <footer className="wa-footer">
                <span className="wa-selection-count">
                  {selected.size === 0
                    ? 'Select at least one chat'
                    : `${selected.size} chat${selected.size === 1 ? '' : 's'} selected`}
                </span>
                <button
                  type="button"
                  className="wa-btn-primary"
                  disabled={selected.size === 0 || busy !== null}
                  onClick={() => void handleGrant()}
                >
                  {busy === 'grant' ? 'Waiting for Touch ID…' : 'Grant (Touch ID)'}
                </button>
              </footer>
            </>
          )}
        </div>
      )}
    </ChipPopover>
  );
}
