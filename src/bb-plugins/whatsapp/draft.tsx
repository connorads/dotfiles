import { useEffect } from 'react';
import { useComposer, useRpc } from '@get-bb/plugin-sdk/app';
import { Chip, ChipDot, ChipValue } from '@bb-plugins/chip';
import type { rpcContract } from './contracts.ts';
import { WhatsAppMark } from './mark.tsx';
import {
  activeGrantOf,
  clearPendingGrant,
  deriveChipState,
  formatRemaining,
  loadAllGrants,
  resolvePendingGrant,
  setClient,
  summarizeGrantChats,
  toggle,
  useNow,
  useWhatsApp,
} from './store.ts';

/**
 * Composer chip for new threads. Pending grants are stored per project and
 * claimed automatically at `message.dispatch` without hijacking form submit.
 */
export function DraftWhatsApp() {
  setClient(useRpc<typeof rpcContract>());
  const composer = useComposer();
  const projectId = composer.selection?.projectId ?? null;
  const { pendingGrants, allGrants, allGrantsError, gateway, open } = useWhatsApp();
  const resolvedPending = resolvePendingGrant(pendingGrants, projectId);
  const rawGrant = resolvedPending?.grant ?? null;
  const bucketProjectId = resolvedPending ? resolvedPending.bucketProjectId : projectId;
  const now = useNow(15_000, rawGrant !== null && rawGrant.expiresAt !== null);
  const grant = activeGrantOf(rawGrant, now);
  const loaded = allGrants !== null || grant !== null;
  const loadFailed = !loaded && allGrantsError !== null;

  useEffect(() => {
    void loadAllGrants();
  }, []);

  useEffect(() => {
    return composer.onSubmitted(() => clearPendingGrant(bucketProjectId));
  }, [composer, bucketProjectId]);

  const { chipTone, dotTone, expiringSoonText, offline, desktopStopped } = deriveChipState(
    grant,
    gateway,
    now,
  );

  const chatSummary = grant ? summarizeGrantChats(grant) : null;
  const tierLabel = grant ? (grant.tier === 'draft-only' ? 'Draft-only' : 'Read-only') : null;
  const baseLabel = grant
    ? `WhatsApp for new thread: ${chatSummary} (${tierLabel}, ${formatRemaining(grant.expiresAt, now)})${offline ? ', gateway offline' : ''}`
    : loaded
      ? 'WhatsApp is off for this new thread'
      : loadFailed
        ? 'WhatsApp for new thread: could not check access'
        : 'WhatsApp for new thread: checking access';
  const label =
    desktopStopped && (loaded || grant)
      ? `${baseLabel}. WhatsApp Desktop is not running; messages may be stale`
      : baseLabel;

  return (
    <span className="wa-draft-chip">
      <Chip
        data-whatsapp-chip
        expanded={open !== null && open.threadId === null && open.projectId === projectId}
        tone={chipTone}
        aria-label={label}
        title={`${label} (⌥M)`}
        onClick={(event) =>
          toggle(null, event.detail === 0 ? 'keyboard' : 'pointer', event.currentTarget, projectId)
        }
        icon={<WhatsAppMark />}
      >
        {!grant && loaded && <span className="wa-chip-off">Off</span>}
        {grant && (
          <ChipValue>
            {chatSummary}
            {grant.tier === 'draft-only' && <span className="wa-chip-tier"> · Draft</span>}
          </ChipValue>
        )}
        {grant && expiringSoonText && (
          <span className="wa-chip-expiry">
            <span className="wa-chip-expiry-sep" aria-hidden="true">
              ·{' '}
            </span>
            {expiringSoonText}
          </span>
        )}
        {dotTone && <ChipDot tone={dotTone} />}
      </Chip>
    </span>
  );
}
