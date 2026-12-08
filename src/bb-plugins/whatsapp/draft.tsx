import { useEffect, useRef, useState } from 'react';
import { useComposer, useRpc } from '@get-bb/plugin-sdk/app';
import { Chip, ChipDot, ChipValue, type ChipTone, type DotTone } from '@bb-plugins/chip';
import type { rpcContract } from './contracts.ts';
import { WhatsAppMark } from './mark.tsx';
import {
  activeGrantOf,
  clearPendingGrant,
  describeCause,
  formatRemaining,
  getPendingGrantId,
  setClient,
  summarizeGrantChats,
  toggle,
  useNow,
  useWhatsApp,
} from './store.ts';

/**
 * Composer chip for new threads. When a Touch ID grant has been minted for this
 * composer draft, intercepts form submission so the thread claims the pending
 * grant atomically at `message.dispatch` before the agent session starts.
 */
export function DraftWhatsApp() {
  setClient(useRpc<typeof rpcContract>());
  const composer = useComposer();
  const { pendingGrant, gateway, open } = useWhatsApp();
  const now = useNow(15_000, pendingGrant !== null);
  const grant = activeGrantOf(pendingGrant, now);
  const marker = useRef<HTMLSpanElement>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const form = marker.current?.closest('form[data-promptbox]');
    if (!(form instanceof HTMLFormElement)) return;
    let submitting = false;

    const submitWithGrant = (event: Event) => {
      const pendingGrantId = getPendingGrantId();
      if (!pendingGrantId) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (submitting) return;
      submitting = true;
      setError(null);
      void composer
        .submit({ experimental_data: { whatsappPendingGrantId: pendingGrantId } })
        .catch((cause) => setError(describeCause(cause)))
        .finally(() => {
          submitting = false;
        });
    };

    const keydown = (event: KeyboardEvent) => {
      if (event.key !== 'Enter' || event.isComposing || event.shiftKey || event.altKey) return;
      if (!getPendingGrantId()) return;
      if (
        !(event.target instanceof HTMLElement) ||
        !form.contains(event.target) ||
        !event.target.closest('[contenteditable="true"]')
      ) {
        return;
      }
      if (document.querySelector('[role="listbox"], [data-tippy-root]')) return;
      submitWithGrant(event);
    };

    form.addEventListener('submit', submitWithGrant, true);
    window.addEventListener('keydown', keydown, true);
    const unsubscribe = composer.onSubmitted(clearPendingGrant);
    return () => {
      form.removeEventListener('submit', submitWithGrant, true);
      window.removeEventListener('keydown', keydown, true);
      unsubscribe();
    };
  }, [composer]);

  const offline = gateway !== null && !gateway.online;
  let chipTone: ChipTone | undefined;
  let dotTone: DotTone | null = null;
  if (grant) {
    if (offline) {
      chipTone = 'danger';
      dotTone = 'danger';
    } else {
      dotTone = 'ok';
    }
  }

  const chatSummary = grant ? summarizeGrantChats(grant) : null;
  const tierLabel = grant ? (grant.tier === 'draft-only' ? 'Draft-only' : 'Read-only') : null;
  const label = grant
    ? `WhatsApp for new thread: ${chatSummary} (${tierLabel}, ${formatRemaining(grant.expiresAt, now)})`
    : 'WhatsApp is off for this new thread';

  return (
    <span ref={marker} className="wa-draft-chip">
      <Chip
        data-whatsapp-chip
        expanded={open?.threadId === null}
        tone={chipTone}
        aria-label={label}
        title={`${label} (⌥M)`}
        onClick={(event) =>
          toggle(null, event.detail === 0 ? 'keyboard' : 'pointer', event.currentTarget)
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
      {error && (
        <span className="wa-draft-chip-error" role="alert">
          {error}
        </span>
      )}
    </span>
  );
}
