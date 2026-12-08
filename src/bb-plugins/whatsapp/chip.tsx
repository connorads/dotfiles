import { useEffect } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import { Chip, ChipDot, ChipValue, type ChipTone, type DotTone } from '@bb-plugins/chip';
import type { ThreadHeaderChipProps } from '@bb-plugins/chip/header';
import type { rpcContract } from './contracts.ts';
import { WhatsAppMark } from './mark.tsx';
import {
  activeGrantOf,
  formatRemaining,
  loadThreadState,
  setClient,
  summarizeGrantChats,
  toggle,
  useNow,
  useWhatsApp,
} from './store.ts';

export function WhatsAppChip({ threadId, projectId, isCompactViewport }: ThreadHeaderChipProps) {
  setClient(useRpc<typeof rpcContract>());
  const { grants, gateway, open } = useWhatsApp();
  const rawGrant = grants.get(threadId) ?? null;
  const now = useNow(15_000, rawGrant !== null && rawGrant.expiresAt !== null);
  const grant = activeGrantOf(rawGrant, now);

  useEffect(() => {
    void loadThreadState(threadId);
  }, [threadId]);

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
    ? `WhatsApp: ${chatSummary} (${tierLabel}, ${formatRemaining(grant.expiresAt, now)})${offline ? ', gateway offline' : ''}`
    : 'WhatsApp is off for this thread';
  const label = desktopStopped
    ? `${baseLabel}. WhatsApp Desktop is not running; messages may be stale`
    : baseLabel;

  return (
    <Chip
      data-whatsapp-chip
      expanded={open?.threadId === threadId}
      tone={chipTone}
      aria-label={label}
      title={`${label} (⌥M)`}
      onClick={(event) =>
        toggle(threadId, event.detail === 0 ? 'keyboard' : 'pointer', event.currentTarget, projectId)
      }
      icon={<WhatsAppMark />}
    >
      {!grant && <span className="wa-chip-off">Off</span>}
      {grant && !isCompactViewport && (
        <ChipValue>
          {chatSummary}
          {grant.tier === 'draft-only' && <span className="wa-chip-tier"> · Draft</span>}
        </ChipValue>
      )}
      {dotTone && <ChipDot tone={dotTone} />}
    </Chip>
  );
}
