import { useEffect } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import { Chip, ChipDot, ChipValue } from '@bb-plugins/chip';
import type { ThreadHeaderChipProps } from '@bb-plugins/chip/header';
import type { rpcContract } from './contracts.ts';
import { WhatsAppMark } from './mark.tsx';
import {
  activeGrantOf,
  deriveChipState,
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
  const { grants, threadLoadErrors, gateway, open } = useWhatsApp();
  const loaded = grants.has(threadId);
  const loadFailed = !loaded && threadLoadErrors.has(threadId);
  const rawGrant = grants.get(threadId) ?? null;
  const now = useNow(15_000, rawGrant !== null && rawGrant.expiresAt !== null);
  const grant = activeGrantOf(rawGrant, now);

  useEffect(() => {
    void loadThreadState(threadId);
  }, [threadId]);

  const { chipTone, dotTone, expiringSoonText, offline, desktopStopped } = deriveChipState(
    grant,
    gateway,
    now,
  );

  const chatSummary = grant ? summarizeGrantChats(grant) : null;
  const tierLabel = grant ? (grant.tier === 'draft-only' ? 'Draft-only' : 'Read-only') : null;
  const baseLabel = grant
    ? `WhatsApp: ${chatSummary} (${tierLabel}, ${formatRemaining(grant.expiresAt, now)})${offline ? ', gateway offline' : ''}`
    : loaded
      ? 'WhatsApp is off for this thread'
      : loadFailed
        ? 'WhatsApp: could not check access'
        : 'WhatsApp: checking access';
  const label =
    desktopStopped && (loaded || grant)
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
      {!grant && loaded && <span className="wa-chip-off">Off</span>}
      {grant && !isCompactViewport && (
        <ChipValue>
          {chatSummary}
          {grant.tier === 'draft-only' && <span className="wa-chip-tier"> · Draft</span>}
        </ChipValue>
      )}
      {grant && expiringSoonText && (
        <span className="wa-chip-expiry">
          {!isCompactViewport && (
            <span className="wa-chip-expiry-sep" aria-hidden="true">
              ·{' '}
            </span>
          )}
          {expiringSoonText}
        </span>
      )}
      {dotTone && <ChipDot tone={dotTone} />}
    </Chip>
  );
}
