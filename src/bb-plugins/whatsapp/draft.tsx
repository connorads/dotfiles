import { useEffect } from 'react';
import { useComposer, useRpc } from '@get-bb/plugin-sdk/app';
import { Chip, ChipDot, ChipValue, type ChipTone, type DotTone } from '@bb-plugins/chip';
import type { rpcContract } from './contracts.ts';
import { WhatsAppMark } from './mark.tsx';
import {
  activeGrantOf,
  clearPendingGrant,
  formatRemaining,
  pendingBucketKey,
  refreshHealth,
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
  const { pendingGrants, gateway, open } = useWhatsApp();
  const rawGrant = pendingGrants.get(pendingBucketKey(projectId)) ?? null;
  const now = useNow(15_000, rawGrant !== null && rawGrant.expiresAt !== null);
  const grant = activeGrantOf(rawGrant, now);

  useEffect(() => {
    void refreshHealth();
  }, []);

  useEffect(() => {
    return composer.onSubmitted(() => clearPendingGrant(projectId));
  }, [composer, projectId]);

  const offline = gateway !== null && !gateway.online;
  const desktopStopped = gateway !== null && gateway.online && !gateway.whatsappDesktopRunning;
  const expiringSoon =
    grant !== null && grant.expiresAt !== null && Date.parse(grant.expiresAt) - now < 5 * 60_000;

  let chipTone: ChipTone | undefined;
  let dotTone: DotTone | null = null;
  if (grant && offline) {
    chipTone = 'danger';
    dotTone = 'danger';
  } else if (desktopStopped) {
    chipTone = 'warn';
    dotTone = 'warn';
  } else if (grant) {
    if (expiringSoon) {
      chipTone = 'warn';
      dotTone = 'warn';
    } else {
      dotTone = 'ok';
    }
  }

  const chatSummary = grant ? summarizeGrantChats(grant) : null;
  const tierLabel = grant ? (grant.tier === 'draft-only' ? 'Draft-only' : 'Read-only') : null;
  const baseLabel = grant
    ? `WhatsApp for new thread: ${chatSummary} (${tierLabel}, ${formatRemaining(grant.expiresAt, now)})${offline ? ', gateway offline' : ''}`
    : 'WhatsApp is off for this new thread';
  const label = desktopStopped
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
        {!grant && <span className="wa-chip-off">Off</span>}
        {grant && (
          <ChipValue>
            {chatSummary}
            {grant.tier === 'draft-only' && <span className="wa-chip-tier"> · Draft</span>}
          </ChipValue>
        )}
        {dotTone && <ChipDot tone={dotTone} />}
      </Chip>
    </span>
  );
}
