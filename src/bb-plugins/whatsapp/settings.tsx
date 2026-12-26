import { useEffect, useMemo, useRef, useState } from 'react';
import {
  experimental_Icon as Icon,
  experimental_useSidebarThreads,
} from '@get-bb/plugin-sdk/app';
import type { ActiveGrantRowView } from './contracts.ts';
import {
  formatRemaining,
  loadAllGrants,
  openWhatsAppApp,
  revokeGrantById,
  useNow,
  useWhatsApp,
} from './store.ts';

function bindingLabel(
  grant: ActiveGrantRowView,
  threadTitles: ReadonlyMap<string, string>,
  projectNames: ReadonlyMap<string, string>,
): string {
  if (grant.threadId) {
    return threadTitles.get(grant.threadId) || `Thread ${grant.threadId}`;
  }
  if (grant.pending) {
    if (grant.projectId) {
      const projectName = projectNames.get(grant.projectId) || grant.projectId;
      return `Pending new thread (${projectName})`;
    }
    return 'Pending new thread';
  }
  return grant.label || grant.grantId;
}

export function WhatsAppSettings() {
  const { gateway, allGrants, allGrantsError } = useWhatsApp();
  const sidebar = experimental_useSidebarThreads();
  const threadTitles = useMemo(
    () => new Map(sidebar.threads.map((thread) => [thread.id, thread.displayTitle])),
    [sidebar.threads],
  );
  const projectNames = useMemo(
    () => new Map(sidebar.projects.map((project) => [project.id, project.name])),
    [sidebar.projects],
  );
  const [refreshing, setRefreshing] = useState(false);
  const [openingApp, setOpeningApp] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const refreshingRef = useRef(false);
  const openingAppRef = useRef(false);
  const revokingRef = useRef<string | null>(null);

  const hasExpiringGrant = Boolean(allGrants?.some((item) => item.expiresAt !== null));
  const now = useNow(15_000, hasExpiringGrant);

  useEffect(() => {
    void loadAllGrants();
  }, []);

  const handleRefresh = async () => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    setActionError(null);
    await loadAllGrants();
    refreshingRef.current = false;
    setRefreshing(false);
  };

  const handleOpenWhatsApp = async () => {
    if (openingAppRef.current) return;
    openingAppRef.current = true;
    setOpeningApp(true);
    setActionError(null);
    const res = await openWhatsAppApp();
    openingAppRef.current = false;
    setOpeningApp(false);
    if (!res.ok) {
      setActionError(res.error);
      return;
    }
    await loadAllGrants();
  };

  const handleRevoke = async (grant: ActiveGrantRowView) => {
    if (revokingRef.current !== null) return;
    revokingRef.current = grant.grantId;
    setRevokingId(grant.grantId);
    setActionError(null);
    const revoked = await revokeGrantById(grant.grantId, grant.threadId);
    revokingRef.current = null;
    setRevokingId(null);
    if (!revoked) {
      setActionError('Could not revoke WhatsApp grant.');
    }
  };

  const desktopStopped = gateway !== null && gateway.online && !gateway.whatsappDesktopRunning;

  return (
    <div className="wa-settings">
      {gateway && !gateway.online && (
        <div className="wa-settings-notice wa-inline-error" role="alert">
          <span>{gateway.error}</span>
          <button
            type="button"
            className="wa-btn-ghost"
            aria-disabled={refreshing}
            onClick={() => void handleRefresh()}
          >
            Try again
          </button>
        </div>
      )}

      {desktopStopped && (
        <div className="wa-settings-notice" role="status">
          <span className="wa-desktop-notice-text">WhatsApp Desktop is not running</span>
          <button
            type="button"
            className="wa-btn-ghost"
            data-busy={openingApp ? 'true' : undefined}
            aria-disabled={openingApp}
            onClick={() => void handleOpenWhatsApp()}
          >
            {openingApp ? 'Opening…' : 'Open WhatsApp'}
          </button>
        </div>
      )}

      {actionError && (
        <div className="wa-inline-error" role="alert">
          {actionError}
        </div>
      )}

      <section className="wa-settings-card" aria-label="Active grants">
        <div className="wa-settings-head">
          <div className="wa-settings-title-group">
            <h3 className="wa-settings-heading">Active grants</h3>
            <p className="wa-hint">Grants end when their thread is archived or deleted.</p>
          </div>
          <div className="wa-settings-head-right">
            {allGrants !== null && (
              <span className="wa-settings-count">{allGrants.length} active</span>
            )}
            <button
              type="button"
              className="bbp-icon-button"
              aria-label="Refresh"
              title="Refresh"
              aria-disabled={refreshing}
              onClick={() => void handleRefresh()}
            >
              <Icon name="ArrowReloadHorizontal" className="size-4" />
            </button>
          </div>
        </div>

        {allGrantsError && gateway?.online && (
          <div className="wa-panel-error" role="alert">
            <span className="wa-offline-text">{allGrantsError}</span>
            {allGrants === null && (
              <button
                type="button"
                className="wa-btn-ghost"
                aria-disabled={refreshing}
                onClick={() => void handleRefresh()}
              >
                Try again
              </button>
            )}
          </div>
        )}

        {allGrants === null ? (
          refreshing || (!allGrantsError && gateway?.online !== false) ? (
            <p className="wa-hint" role="status">
              Loading active grants…
            </p>
          ) : null
        ) : allGrants.length === 0 ? (
          <p className="wa-empty">
            No active WhatsApp grants. Press ⌥M in any thread to grant scoped chat access.
          </p>
        ) : (
          <ul className="wa-settings-grants" aria-label="Active WhatsApp grants">
            {allGrants.map((grant) => {
              const isRevoking = revokingId === grant.grantId;
              const chatNames = grant.chats.map((chat) => chat.name).join(', ') || 'No chats';
              const grantNameId = `wa-grant-name-${grant.grantId}`;
              return (
                <li key={grant.grantId} className="wa-settings-grant-row">
                  <div className="wa-settings-grant-main">
                    <div id={grantNameId} className="wa-settings-grant-names" title={chatNames}>
                      {chatNames}
                    </div>
                    <div className="wa-grant-summary">
                      {grant.tier === 'draft-only' ? 'Draft-only' : 'Read-only'}
                      {' · '}last {grant.windowDays} days
                      {' · '}
                      {grant.allowMedia ? 'media' : 'no media'}
                      {' · '}
                      <span className="wa-nowrap">{formatRemaining(grant.expiresAt, now)}</span>
                    </div>
                    <div className="wa-settings-grant-sub" title={grant.grantId}>
                      {bindingLabel(grant, threadTitles, projectNames)}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="wa-btn-danger"
                    data-busy={isRevoking ? 'true' : undefined}
                    aria-describedby={grantNameId}
                    title={`Revoke ${chatNames}`}
                    aria-disabled={revokingId !== null}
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
