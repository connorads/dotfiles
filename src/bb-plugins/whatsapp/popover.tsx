import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { experimental_Icon as Icon } from '@get-bb/plugin-sdk/app';
import { ChipPopover } from '@bb-plugins/chip';
import type { AdminChatView, GatewayHealthView, GrantSummaryView, GrantTierView } from './contracts.ts';
import {
  activeGrantOf,
  formatChatTime,
  formatRemaining,
  formatSelectedChats,
  mintGrant,
  openWhatsAppApp,
  pendingBucketKey,
  refreshHealth,
  revokeGrant,
  unlockChats,
  useNow,
  useWhatsApp,
  visibleChip,
  type Anchor,
} from './store.ts';

type WindowOption = 7 | 30 | 90;
type DurationOption = 60 | 1440 | 10080 | 43200 | null;
type BusyState = 'load' | 'grant' | 'health' | 'open-app' | null;

const MAX_GRANT_CHATS = 50;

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

function isCoarsePointer(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(pointer: coarse)').matches
  );
}

export function WhatsAppPopover({
  threadId,
  projectId,
  pendingProjectId,
  grant: rawGrant,
  gateway,
  anchor,
  instant,
  onClose,
}: {
  threadId: string | null;
  projectId: string | null;
  pendingProjectId?: string | null;
  grant: GrantSummaryView | null;
  gateway: GatewayHealthView | null;
  anchor: Anchor;
  instant: boolean;
  onClose: () => void;
}) {
  const effectivePendingProjectId = pendingProjectId !== undefined ? pendingProjectId : projectId;
  const { minting, mintingRequest } = useWhatsApp();
  const matchingMint =
    mintingRequest !== null &&
    (threadId !== null
      ? mintingRequest.threadId === threadId
      : mintingRequest.threadId === null &&
        pendingBucketKey(mintingRequest.projectId) === pendingBucketKey(effectivePendingProjectId))
      ? mintingRequest
      : null;
  const now = useNow(15_000, rawGrant !== null && rawGrant.expiresAt !== null);
  const activeGrant = activeGrantOf(rawGrant, now);
  const rawExpired = rawGrant !== null && activeGrant === null;
  const scopeSrId = useId();
  const scopeExpandedId = useId();

  const [expiredNotice, setExpiredNotice] = useState(rawExpired);
  const [chats, setChats] = useState<readonly AdminChatView[] | null>(null);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set(matchingMint?.chatJids ?? []));
  const [scopeExpanded, setScopeExpanded] = useState(false);
  const [tier, setTier] = useState<GrantTierView>(() => matchingMint?.tier ?? 'read-only');
  const [windowDays, setWindowDays] = useState<WindowOption>(() => matchingMint?.windowDays ?? 30);
  const [ttlMinutes, setTtlMinutes] = useState<DurationOption>(() => {
    if (!matchingMint) return 10080;
    const ttl = matchingMint.ttlMinutes;
    return ttl === null || ttl === 60 || ttl === 1440 || ttl === 10080 || ttl === 43200 ? ttl : 10080;
  });
  const [allowMedia, setAllowMedia] = useState(() => matchingMint?.allowMedia ?? true);
  const [busy, setBusy] = useState<BusyState>(null);
  const [revoking, setRevoking] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [openAppError, setOpenAppError] = useState<string | null>(null);
  const [grantError, setGrantError] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  const busyRef = useRef<BusyState>(null);
  const mintingRef = useRef(minting);
  mintingRef.current = minting;
  const revokingRef = useRef(false);
  const lastActiveGrantRef = useRef<GrantSummaryView | null>(activeGrant);
  const revokedByUserRef = useRef(false);
  const setBusyState = useCallback((next: BusyState) => {
    busyRef.current = next;
    setBusy(next);
  }, []);
  const setRevokingState = useCallback((next: boolean) => {
    revokingRef.current = next;
    setRevoking(next);
  }, []);

  const dialogRef = useRef<HTMLDialogElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const initialFocusRef = useRef<Element | null>(null);
  const didAutoFocusRef = useRef(false);
  const attemptedLoadRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    initialFocusRef.current = document.activeElement;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (activeGrant !== null) {
      lastActiveGrantRef.current = activeGrant;
      revokedByUserRef.current = false;
      setExpiredNotice(false);
      return;
    }
    if (rawExpired) {
      lastActiveGrantRef.current = null;
      setExpiredNotice(true);
      return;
    }
    const prev = lastActiveGrantRef.current;
    if (prev !== null) {
      lastActiveGrantRef.current = null;
      if (
        !revokedByUserRef.current &&
        prev.expiresAt !== null &&
        Date.parse(prev.expiresAt) <= Date.now() + 5_000
      ) {
        setExpiredNotice(true);
      }
    }
  }, [activeGrant, rawExpired]);

  const loadChats = useCallback(async () => {
    setBusyState('load');
    setLoadFailed(false);
    setLoadError(null);
    const result = await unlockChats();
    if (!mountedRef.current) return;
    setBusyState(null);
    if (!result.ok) {
      if (result.code !== 'offline') {
        setLoadFailed(true);
        setLoadError(result.error);
      }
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
  }, [setBusyState]);

  useEffect(() => {
    if (activeGrant) {
      attemptedLoadRef.current = false;
      didAutoFocusRef.current = false;
      setChats(null);
      setQuery('');
      setSelected(new Set());
      setScopeExpanded(false);
      setTier('read-only');
      setLoadFailed(false);
      setLoadError(null);
      setGrantError(null);
      setRevokeError(null);
    }
  }, [activeGrant]);

  useEffect(() => {
    if (selected.size === 0) {
      setScopeExpanded(false);
    }
  }, [selected.size]);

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

  // Focus the filter input when chats arrive unless focus moved or the pointer is coarse.
  useEffect(() => {
    if (activeGrant !== null || chats === null) {
      didAutoFocusRef.current = false;
      return;
    }
    if (didAutoFocusRef.current) return;
    didAutoFocusRef.current = true;
    if (isCoarsePointer()) return;
    const active = document.activeElement;
    const focusMoved =
      active !== null &&
      active !== document.body &&
      active !== dialogRef.current &&
      active !== initialFocusRef.current;
    if (!focusMoved) {
      searchRef.current?.focus({ preventScroll: true });
    }
  }, [activeGrant, chats]);

  const chatListNow = useMemo(() => Date.now(), [chats]);

  const selectableChats = useMemo(
    () => (chats ?? []).filter((chat) => chat.kind === 'dm' || chat.kind === 'group'),
    [chats],
  );

  const filteredChats = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return selectableChats;
    return selectableChats.filter((chat) => chat.name.toLowerCase().includes(trimmed));
  }, [selectableChats, query]);

  const selectionSummary = useMemo(
    () => formatSelectedChats(selectableChats, selected),
    [selectableChats, selected],
  );

  const isGranting = busy === 'grant' || minting;
  const anyBusy = busy !== null || minting || revoking;

  const handleRefresh = async () => {
    if (busyRef.current !== null || mintingRef.current || revokingRef.current) return;
    setBusyState('health');
    setLoadFailed(false);
    setLoadError(null);
    setOpenAppError(null);
    const nextHealth = await refreshHealth();
    if (!mountedRef.current) return;
    setBusyState(null);
    if (nextHealth?.online && activeGrant === null && !revokingRef.current && !mintingRef.current) {
      attemptedLoadRef.current = true;
      await loadChats();
    }
  };

  const handleOpenWhatsApp = async () => {
    if (busyRef.current !== null || mintingRef.current || revokingRef.current) return;
    setBusyState('open-app');
    setOpenAppError(null);
    const result = await openWhatsAppApp();
    if (!mountedRef.current) return;
    setBusyState(null);
    if (!result.ok) {
      setOpenAppError(result.error);
    }
  };

  const toggleChat = (jid: string) => {
    if (busyRef.current === 'grant' || mintingRef.current) return;
    if (!selected.has(jid) && selected.size >= MAX_GRANT_CHATS) {
      setGrantError(`Select at most ${MAX_GRANT_CHATS} chats per grant.`);
      return;
    }
    setGrantError(null);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(jid)) next.delete(jid);
      else next.add(jid);
      return next;
    });
  };

  const handleGrant = async () => {
    if (selected.size === 0 || busyRef.current !== null || mintingRef.current || revokingRef.current) return;
    setBusyState('grant');
    setGrantError(null);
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
    setBusyState(null);
    if (!result.ok) {
      if (result.code !== 'offline') {
        setGrantError(result.error);
      }
      return;
    }
    setChats(null);
    setSelected(new Set());
    setScopeExpanded(false);
  };

  const handleRevoke = async () => {
    if (!activeGrant || revokingRef.current) return;
    setRevokingState(true);
    setRevokeError(null);
    revokedByUserRef.current = true;
    const revoked = await revokeGrant(threadId, activeGrant.grantId, effectivePendingProjectId);
    if (!mountedRef.current) return;
    setRevokingState(false);
    if (!revoked) {
      revokedByUserRef.current = false;
      setRevokeError('Could not revoke WhatsApp grant.');
    }
  };

  const desktopStopped = gateway !== null && gateway.online && !gateway.whatsappDesktopRunning;
  const gatewayOffline = gateway !== null && !gateway.online;
  const expiringSoon =
    activeGrant !== null &&
    activeGrant.expiresAt !== null &&
    Date.parse(activeGrant.expiresAt) - now < 5 * 60_000;
  const showExpired = activeGrant === null && (rawExpired || expiredNotice);

  return (
    <ChipPopover
      ref={dialogRef}
      aria-label="WhatsApp access"
      trigger={visibleChip}
      anchor={anchor}
      width={400}
      instant={instant}
      panelClassName="wa-panel"
      onClose={onClose}
    >
      <header className="bbp-head">
        <h2 className="bbp-title">WhatsApp</h2>
        {activeGrant && (
          <span className="wa-head-expiry" data-warn={expiringSoon || undefined}>
            {formatRemaining(activeGrant.expiresAt, now)}
          </span>
        )}
        <button
          type="button"
          className="bbp-icon-button"
          aria-label="Refresh gateway status"
          title="Refresh gateway status"
          aria-disabled={anyBusy}
          onClick={() => void handleRefresh()}
        >
          <Icon name="ArrowReloadHorizontal" className="size-4" />
        </button>
      </header>

      {gatewayOffline && (
        <div className="wa-offline" role="alert">
          <span className="wa-offline-text">{gateway.error}</span>
          <button
            type="button"
            className="wa-btn-ghost"
            aria-disabled={anyBusy}
            onClick={() => void handleRefresh()}
          >
            Try again
          </button>
        </div>
      )}

      {activeGrant ? (
        <div className="wa-active">
          <ul className="wa-chat-list wa-granted-list" aria-label="Granted WhatsApp chats">
            {activeGrant.chats.map((chat) => (
              <li key={chat.handle} className="wa-granted-row">
                <span className="wa-chat-name" title={chat.name}>
                  {chat.name}
                </span>
                {chat.kind === 'group' && <span className="wa-chat-kind">Group</span>}
              </li>
            ))}
          </ul>

          <div className="wa-active-foot">
            <p className="wa-grant-summary">
              <span className="wa-grant-tier">
                {activeGrant.tier === 'draft-only' ? 'Draft-only' : 'Read-only'}
              </span>
              {' · '}
              <span>last {activeGrant.windowDays} days</span>
              {' · '}
              <span>{activeGrant.allowMedia ? 'media' : 'no media'}</span>
            </p>

            {threadId === null && (
              <p className="wa-hint">
                {effectivePendingProjectId === null
                  ? 'The next new thread in any project gets this access.'
                  : 'The next new thread in this project gets this access.'}
              </p>
            )}

            <div className="wa-active-actions">
              {revokeError && (
                <span className="wa-inline-error wa-active-error" role="alert">
                  {revokeError}
                </span>
              )}
              <button
                type="button"
                className="wa-btn-danger"
                data-busy={revoking ? 'true' : undefined}
                aria-disabled={revoking}
                onClick={() => void handleRevoke()}
              >
                {revoking ? 'Revoking…' : 'Revoke'}
              </button>
            </div>
          </div>
        </div>
      ) : gatewayOffline && !showExpired ? null : (
        <div className="wa-setup">
          {showExpired && (
            <p className="wa-expired-notice" role="status">
              Access expired
            </p>
          )}

          {gatewayOffline ? null : chats === null ? (
            !loadFailed ? (
              <p className="wa-status-note" role="status">
                Loading WhatsApp chats…
              </p>
            ) : (
              <div className="wa-offline" role="alert">
                <span className="wa-offline-text">
                  {loadError ?? 'Could not load your local WhatsApp chat directory.'}
                </span>
                <button
                  type="button"
                  className="wa-btn-ghost"
                  aria-disabled={anyBusy}
                  onClick={() => void handleRefresh()}
                >
                  Try again
                </button>
              </div>
            )
          ) : (
            <>
              <div className="wa-search-wrap">
                <input
                  ref={searchRef}
                  type="search"
                  className="wa-search"
                  aria-label="Filter chats"
                  placeholder="Filter chats…"
                  disabled={isGranting}
                  value={query}
                  onChange={(event) => {
                    if (busyRef.current === 'grant' || mintingRef.current) return;
                    setQuery(event.target.value);
                  }}
                />
              </div>

              <div className="wa-chat-list" role="group" aria-label="Select WhatsApp chats">
                {filteredChats.length === 0 ? (
                  <p className="wa-empty">
                    {selectableChats.length === 0 ? 'No WhatsApp chats found.' : 'No matching chats.'}
                  </p>
                ) : (
                  filteredChats.map((chat) => {
                    const checked = selected.has(chat.jid);
                    const timeLabel = formatChatTime(chat.lastMessageAt, chatListNow);
                    return (
                      <label key={chat.jid} className="wa-chat-option">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={isGranting}
                          onChange={() => toggleChat(chat.jid)}
                        />
                        <span className="wa-chat-name" title={chat.name}>
                          {chat.name}
                        </span>
                        {chat.kind === 'group' && <span className="wa-chat-kind">Group</span>}
                        {timeLabel && <span className="wa-chat-time">{timeLabel}</span>}
                      </label>
                    );
                  })
                )}
              </div>

              <div className="wa-controls">
                <fieldset className="wa-fieldset" disabled={isGranting}>
                  <legend className="wa-sr-only">Tier</legend>
                  <div className="wa-radio-row">
                    <label className="wa-radio-label">
                      <input
                        type="radio"
                        name="wa-tier"
                        value="read-only"
                        checked={tier === 'read-only'}
                        disabled={isGranting}
                        onChange={() => {
                          if (busyRef.current === 'grant' || mintingRef.current) return;
                          setTier('read-only');
                        }}
                      />
                      <span>Read-only</span>
                    </label>
                    <label className="wa-radio-label">
                      <input
                        type="radio"
                        name="wa-tier"
                        value="draft-only"
                        checked={tier === 'draft-only'}
                        disabled={isGranting}
                        onChange={() => {
                          if (busyRef.current === 'grant' || mintingRef.current) return;
                          setTier('draft-only');
                        }}
                      />
                      <span>Draft-only</span>
                    </label>
                  </div>
                </fieldset>

                {tier === 'draft-only' && (
                  <p className="wa-tier-note">Can also read these chats</p>
                )}

                <div className="wa-inline-controls">
                  <label className="wa-select-label">
                    <span>History</span>
                    <select
                      aria-label="History window"
                      disabled={isGranting}
                      value={String(windowDays)}
                      onChange={(event) => {
                        if (busyRef.current === 'grant' || mintingRef.current) return;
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
                    <span>Expires</span>
                    <select
                      aria-label="Grant duration"
                      disabled={isGranting}
                      value={durationToValue(ttlMinutes)}
                      onChange={(event) => {
                        if (busyRef.current === 'grant' || mintingRef.current) return;
                        setTtlMinutes(parseDurationValue(event.target.value));
                      }}
                    >
                      <option value="60">1h</option>
                      <option value="1440">24h</option>
                      <option value="10080">7d</option>
                      <option value="43200">30d</option>
                      <option value="until-revoked">Until revoked</option>
                    </select>
                  </label>

                  <label className="wa-checkbox-label" title="Allow media and voice transcription">
                    <input
                      type="checkbox"
                      checked={allowMedia}
                      disabled={isGranting}
                      onChange={(event) => {
                        if (busyRef.current === 'grant' || mintingRef.current) return;
                        setAllowMedia(event.target.checked);
                      }}
                    />
                    <span>Media</span>
                  </label>
                </div>
              </div>

              <footer className="wa-footer">
                <div className="wa-footer-row">
                  <div className="wa-footer-meta">
                    {selectionSummary && (
                      <button
                        type="button"
                        className="wa-selection-scope"
                        aria-expanded={scopeExpanded}
                        aria-controls={scopeExpanded ? scopeExpandedId : undefined}
                        aria-label={`Selected chats: ${selectionSummary.fullTitle}`}
                        title={selectionSummary.fullTitle}
                        onClick={() => setScopeExpanded((prev) => !prev)}
                      >
                        <span className="wa-selection-names">{selectionSummary.names}</span>
                        {selectionSummary.extra > 0 && (
                          <span className="wa-selection-extra"> +{selectionSummary.extra}</span>
                        )}
                      </button>
                    )}
                    {grantError && (
                      <span className="wa-inline-error" role="alert">
                        {grantError}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    className="wa-btn-primary"
                    data-busy={isGranting ? 'true' : undefined}
                    title={selected.size === 0 && !isGranting ? 'Select at least one chat' : undefined}
                    aria-describedby={selectionSummary ? scopeSrId : undefined}
                    aria-disabled={selected.size === 0 || anyBusy}
                    onClick={() => void handleGrant()}
                  >
                    {isGranting ? 'Waiting for Touch ID…' : 'Grant (Touch ID)'}
                  </button>
                </div>
                {selectionSummary && (
                  <span id={scopeSrId} className="wa-sr-only">
                    Selected chats: {selectionSummary.fullTitle}
                  </span>
                )}
                {selectionSummary && scopeExpanded && (
                  <p id={scopeExpandedId} className="wa-selection-expanded">
                    {selectionSummary.fullTitle}
                  </p>
                )}
                <span className="wa-sr-only" role="status">
                  {isGranting ? 'Waiting for Touch ID…' : ''}
                </span>
              </footer>
            </>
          )}
        </div>
      )}

      {desktopStopped && (
        <div className="wa-desktop-notice" role="status">
          <div className="wa-desktop-notice-row">
            <span className="wa-desktop-notice-text">WhatsApp Desktop is not running</span>
            <button
              type="button"
              className="wa-btn-ghost"
              data-busy={busy === 'open-app' ? 'true' : undefined}
              aria-disabled={anyBusy}
              onClick={() => void handleOpenWhatsApp()}
            >
              {busy === 'open-app' ? 'Opening…' : 'Open WhatsApp'}
            </button>
          </div>
          {openAppError && (
            <span className="wa-inline-error" role="alert">
              {openAppError}
            </span>
          )}
        </div>
      )}
    </ChipPopover>
  );
}
