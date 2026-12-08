import { useEffect, useMemo, useState } from 'react';
import { ChipPopover } from '@bb-plugins/chip';
import type { AdminChatView, GatewayHealthView, GrantSummaryView, GrantTierView } from './contracts.ts';
import { WhatsAppMark } from './mark.tsx';
import {
  activeGrantOf,
  formatRemaining,
  mintGrant,
  refreshHealth,
  revokeGrant,
  unlockChats,
  useNow,
  visibleChip,
  type Anchor,
} from './store.ts';

type WindowOption = 7 | 30 | 90;

export function WhatsAppPopover({
  threadId,
  grant: rawGrant,
  gateway,
  anchor,
  instant,
  onClose,
}: {
  threadId: string | null;
  grant: GrantSummaryView | null;
  gateway: GatewayHealthView | null;
  anchor: Anchor;
  instant: boolean;
  onClose: () => void;
}) {
  const now = useNow(15_000, rawGrant !== null);
  const activeGrant = activeGrantOf(rawGrant, now);

  const [chats, setChats] = useState<readonly AdminChatView[] | null>(null);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [tier, setTier] = useState<GrantTierView>('read-only');
  const [windowDays, setWindowDays] = useState<WindowOption>(30);
  const [allowMedia, setAllowMedia] = useState(true);
  const [busy, setBusy] = useState<'unlock' | 'grant' | 'revoke' | 'health' | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (activeGrant) {
      setChats(null);
      setSelected(new Set());
      setError(null);
    }
  }, [activeGrant]);

  const selectableChats = useMemo(
    () => (chats ?? []).filter((chat) => chat.kind === 'dm' || chat.kind === 'group'),
    [chats],
  );

  const filteredChats = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return selectableChats;
    return selectableChats.filter((chat) => chat.name.toLowerCase().includes(trimmed));
  }, [selectableChats, query]);

  const handleCheckHealth = async () => {
    setBusy('health');
    setError(null);
    await refreshHealth();
    setBusy(null);
  };

  const handleUnlock = async () => {
    setBusy('unlock');
    setError(null);
    const result = await unlockChats();
    setBusy(null);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setChats(result.chats);
    setSelected(new Set());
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
      chatJids: Array.from(selected),
      tier,
      allowMedia,
      windowDays,
      ttlMinutes: 60,
    });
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
    const revoked = await revokeGrant(threadId, activeGrant.grantId);
    setBusy(null);
    if (!revoked) {
      setError('Could not revoke WhatsApp grant.');
    }
  };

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
      width={400}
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
          onClick={() => void handleCheckHealth()}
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
              <p className="wa-hint">
                WhatsApp access is off by default. Unlock your local chat directory with Touch ID to
                choose exact chats for this thread.
              </p>
              <button
                type="button"
                className="wa-btn-primary"
                disabled={busy !== null}
                onClick={() => void handleUnlock()}
              >
                {busy === 'unlock' ? 'Waiting for Touch ID…' : 'Unlock chats (Touch ID)'}
              </button>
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

                  <label className="wa-checkbox-label">
                    <input
                      type="checkbox"
                      checked={allowMedia}
                      onChange={(event) => setAllowMedia(event.target.checked)}
                    />
                    Allow media &amp; voice transcription
                  </label>
                </div>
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
