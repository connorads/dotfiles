import { useEffect, useState } from 'react';
import type { ActiveGrantRowView } from './contracts.ts';
import {
  formatRemaining,
  loadAllGrants,
  openWhatsAppApp,
  revokeGrantById,
  useNow,
  useWhatsApp,
} from './store.ts';

function bindingLabel(grant: ActiveGrantRowView): string {
  if (grant.threadId) return `Thread ${grant.threadId}`;
  if (grant.pending) {
    return grant.projectId ? `Pending new thread (${grant.projectId})` : 'Pending new thread';
  }
  return grant.label || grant.grantId;
}

export function WhatsAppSettings() {
  const { gateway, allGrants, allGrantsError } = useWhatsApp();
  const [refreshing, setRefreshing] = useState(false);
  const [openingApp, setOpeningApp] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const hasExpiringGrant = Boolean(allGrants?.some((item) => item.expiresAt !== null));
  const now = useNow(15_000, hasExpiringGrant);

  useEffect(() => {
    void loadAllGrants();
  }, []);

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    setActionError(null);
    await loadAllGrants();
    setRefreshing(false);
  };

  const handleOpenWhatsApp = async () => {
    if (openingApp) return;
    setOpeningApp(true);
    setActionError(null);
    const res = await openWhatsAppApp();
    setOpeningApp(false);
    if (!res.ok) {
      setActionError(res.error);
      return;
    }
    await loadAllGrants();
  };

  const handleRevoke = async (grant: ActiveGrantRowView) => {
    if (revokingId !== null) return;
    setRevokingId(grant.grantId);
    setActionError(null);
    const revoked = await revokeGrantById(grant.grantId, grant.threadId);
    setRevokingId(null);
    if (!revoked) {
      setActionError(`Could not revoke grant ${grant.grantId}.`);
    }
  };

  const desktopStopped = gateway !== null && gateway.online && !gateway.whatsappDesktopRunning;
  const gatewayStatusText =
    gateway === null
      ? 'Checking…'
      : gateway.online
        ? `Gateway online (${gateway.version})`
        : 'Gateway offline';

  return (
    <div className="wa-settings">
      <section className="wa-settings-card" aria-label="WhatsApp gateway status">
        <div className="wa-settings-head">
          <div className="wa-settings-title-group">
            <h3 className="wa-settings-heading">Gateway &amp; WhatsApp Desktop</h3>
            <div className="wa-settings-pills">
              <span
                className="wa-status-pill"
                data-state={gateway === null ? 'checking' : gateway.online ? 'online' : 'offline'}
              >
                {gatewayStatusText}
              </span>
              {gateway?.online && (
                <span
                  className="wa-status-pill"
                  data-state={gateway.whatsappDesktopRunning ? 'online' : 'warn'}
                >
                  {gateway.whatsappDesktopRunning
                    ? 'WhatsApp Desktop running'
                    : 'WhatsApp Desktop not running'}
                </span>
              )}
            </div>
          </div>
          <button
            type="button"
            className="wa-btn-ghost"
            disabled={refreshing}
            onClick={() => void handleRefresh()}
          >
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>

        {gateway && !gateway.online && (
          <div className="wa-alert" role="alert">
            {gateway.error}
          </div>
        )}

        {desktopStopped && (
          <div className="wa-warn-banner" role="status">
            <span>
              WhatsApp Desktop is not running on this Mac. Messages may be stale until it opens.
            </span>
            <button
              type="button"
              className="wa-btn-warn"
              disabled={openingApp}
              onClick={() => void handleOpenWhatsApp()}
            >
              {openingApp ? 'Opening…' : 'Open WhatsApp'}
            </button>
          </div>
        )}

        {actionError && (
          <div className="wa-alert" role="alert">
            {actionError}
          </div>
        )}
      </section>

      <section className="wa-settings-card" aria-label="Active grants">
        <div className="wa-settings-head">
          <div>
            <h3 className="wa-settings-heading">Active grants</h3>
            <p className="wa-hint">
              Scoped WhatsApp grants bound to BB threads or active in local wa-gateway. Grants
              auto-revoke when their thread is archived or deleted.
            </p>
          </div>
          {allGrants !== null && (
            <span className="wa-meta-item">
              {allGrants.length} active
            </span>
          )}
        </div>

        {allGrantsError && gateway?.online && (
          <div className="wa-alert" role="alert">
            {allGrantsError}
          </div>
        )}

        {allGrants === null ? (
          <p className="wa-hint" role="status">
            Loading active grants…
          </p>
        ) : allGrants.length === 0 ? (
          <p className="wa-empty">
            No active WhatsApp grants. Press ⌥M in any thread to grant scoped chat access.
          </p>
        ) : (
          <ul className="wa-settings-grants" aria-label="Active WhatsApp grants">
            {allGrants.map((grant) => {
              const isRevoking = revokingId === grant.grantId;
              const chatNames = grant.chats.map((chat) => chat.name).join(', ') || 'No chats';
              return (
                <li key={grant.grantId} className="wa-settings-grant-row">
                  <div className="wa-settings-grant-main">
                    <div className="wa-settings-grant-top">
                      <strong className="wa-chat-name">{chatNames}</strong>
                      <span className="wa-badge" data-tier={grant.tier}>
                        {grant.tier === 'draft-only' ? 'Draft-only' : 'Read-only'}
                      </span>
                      <span className="wa-meta-item">{grant.windowDays}d window</span>
                      <span className="wa-meta-item">
                        {grant.allowMedia ? 'Media on' : 'Media off'}
                      </span>
                      <span className="wa-meta-item">
                        {formatRemaining(grant.expiresAt, now)}
                      </span>
                    </div>
                    <div className="wa-settings-grant-sub">
                      <span>{bindingLabel(grant)}</span>
                      <span> · </span>
                      <span>{grant.grantId}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="wa-btn-danger"
                    disabled={revokingId !== null}
                    onClick={() => void handleRevoke(grant)}
                  >
                    {isRevoking ? 'Revoking…' : 'Revoke'}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
