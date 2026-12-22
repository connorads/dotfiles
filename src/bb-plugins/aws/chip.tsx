import { useEffect, useRef } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import { Chip, ChipDot, ChipValue, type ChipTone, type DotTone } from '@bb-plugins/chip';
import type { ThreadHeaderChipProps } from '@bb-plugins/chip/header';
import { SSO_EXPIRING_SOON_MS, type rpcContract } from './contracts.ts';
import { AwsMark } from './mark.tsx';
import { MiddleEllipsis } from './middle-ellipsis.tsx';
import {
  formatRemaining, loadState, loadThread, registerChip, setClient, snapshot, toggleFromChip, useAws, useExpiryClock,
} from './store.ts';

/**
 * Self-hiding thread-header chip: renders nothing when AWS is Off for this thread.
 * Once a profile is chosen, shows the active account, auth status dot, any expiring
 * SSO countdown and any live SSO verification code while waiting on the browser.
 */
export function AwsChip({ threadId, isCompactViewport }: ThreadHeaderChipProps) {
  setClient(useRpc<typeof rpcContract>());
  const { state, threads, open } = useAws();

  useEffect(() => {
    const unregister = registerChip(threadId);
    void loadThread(threadId);
    if (snapshot().state === null) void loadState();
    return unregister;
  }, [threadId]);

  const thread = threads.get(threadId);
  const profileName = thread?.choice.profile ?? null;
  const profile = profileName ? (state?.profiles.find(p => p.name === profileName) ?? null) : null;
  const ssoExpiresAt = profile?.ssoExpiresAt ?? null;
  const now = useExpiryClock(Boolean(profileName && ssoExpiresAt !== null));
  const status = profile?.status ?? null;
  const ssoExpired = status === 'ok' && ssoExpiresAt !== null && ssoExpiresAt <= now;

  // If the local clock crosses SSO expiry before the server's 60s poll, trigger a refresh once.
  const syncedExpiry = useRef<number | null>(null);
  useEffect(() => {
    if (ssoExpired && ssoExpiresAt !== null && syncedExpiry.current !== ssoExpiresAt) {
      syncedExpiry.current = ssoExpiresAt;
      void loadState();
    }
  }, [ssoExpired, ssoExpiresAt]);

  if (!profileName) return null;

  const missing = Boolean(state && !state.error && !profile);
  const effectiveStatus = ssoExpired ? 'sign-in' : status;
  const ssoRemainingMs = effectiveStatus === 'ok' && ssoExpiresAt !== null ? ssoExpiresAt - now : null;
  const ssoExpiringSoon = ssoRemainingMs !== null && ssoRemainingMs > 0 && ssoRemainingMs <= SSO_EXPIRING_SOON_MS;
  const ssoLabel = ssoExpiresAt !== null && effectiveStatus === 'ok' ? formatRemaining(ssoExpiresAt, now) : null;
  const signInCode = effectiveStatus === 'signing-in' ? (profile?.signIn?.code ?? null) : null;
  const regionOverride = thread?.choice.region ?? null;
  const effectiveRegion = thread?.region ?? profile?.region ?? null;

  let chipTone: ChipTone | undefined;
  let dotTone: DotTone | null = null;
  if (effectiveStatus === 'error') {
    chipTone = 'danger';
    dotTone = 'danger';
  } else if (effectiveStatus === 'sign-in' || effectiveStatus === 'signing-in' || missing || ssoExpiringSoon) {
    chipTone = 'warn';
    dotTone = 'warn';
  } else if (effectiveStatus === 'ok' && profile?.verified) {
    dotTone = 'ok';
  }

  const parts = [
    `AWS: ${profileName}${effectiveRegion ? ` (${effectiveRegion})` : ''}`,
    effectiveStatus === 'signing-in'
      ? signInCode ? `signing in, code ${signInCode}` : 'signing in'
      : effectiveStatus === 'sign-in'
        ? 'sign-in needed'
        : effectiveStatus === 'error'
          ? (profile?.error || 'credentials unavailable')
          : missing
            ? 'profile not found in AWS config'
            : ssoExpiringSoon && ssoLabel
              ? `SSO expires in ${ssoLabel}`
              : profile?.verified
                ? 'credentials ready'
                : null,
    effectiveStatus === 'ok' && !ssoExpiringSoon && ssoLabel ? `SSO ${ssoLabel}` : null,
  ].filter(Boolean);
  const label = parts.join(' · ');

  return (
    <Chip
      className="aws-chip"
      data-aws-chip={threadId}
      expanded={open?.threadId === threadId}
      tone={chipTone}
      aria-label={label}
      title={`${label} (⌥W)`}
      icon={<AwsMark />}
      onClick={event => toggleFromChip(threadId, event.detail === 0 ? 'keyboard' : 'pointer', event.currentTarget)}
    >
      {!isCompactViewport && (
        <ChipValue className="aws-chip-value">
          <span className="aws-chip-text">
            <MiddleEllipsis text={profileName} />
            {regionOverride && <>
              <span className="aws-chip-sep" aria-hidden="true">·</span>
              <span className="aws-chip-region">{regionOverride}</span>
            </>}
          </span>
        </ChipValue>
      )}
      {signInCode && <code className="aws-chip-code">{signInCode}</code>}
      {!signInCode && ssoExpiringSoon && ssoLabel && <span className="aws-chip-expiry">{ssoLabel}</span>}
      {dotTone && <ChipDot tone={dotTone} />}
    </Chip>
  );
}
