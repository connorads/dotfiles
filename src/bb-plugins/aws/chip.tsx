import { useEffect } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import { Chip, ChipDot, ChipValue, type ChipTone, type DotTone } from '@bb-plugins/chip';
import type { ThreadHeaderChipProps } from '@bb-plugins/chip/header';
import type { rpcContract } from './contracts.ts';
import { AwsMark } from './mark.tsx';
import { MiddleEllipsis } from './middle-ellipsis.tsx';
import { loadState, loadThread, registerChip, setClient, snapshot, toggleFromChip, useAws } from './store.ts';

/**
 * Self-hiding thread-header chip: renders nothing when AWS is Off for this thread.
 * Once a profile is chosen, shows the active account, auth status dot and any live
 * SSO verification code while waiting on the browser.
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
  if (!profileName) return null;

  const profile = state?.profiles.find(p => p.name === profileName) ?? null;
  const missing = Boolean(state && !state.error && !profile);
  const status = profile?.status ?? null;
  const signInCode = status === 'signing-in' ? (profile?.signIn?.code ?? null) : null;
  const regionOverride = thread?.choice.region ?? null;
  const effectiveRegion = thread?.region ?? profile?.region ?? null;

  let chipTone: ChipTone | undefined;
  let dotTone: DotTone | null = null;
  if (status === 'error') {
    chipTone = 'danger';
    dotTone = 'danger';
  } else if (status === 'sign-in' || status === 'signing-in' || missing) {
    chipTone = 'warn';
    dotTone = 'warn';
  } else if (status === 'ok' && profile?.verified) {
    dotTone = 'ok';
  }

  const parts = [
    `AWS: ${profileName}${effectiveRegion ? ` (${effectiveRegion})` : ''}`,
    status === 'signing-in'
      ? signInCode ? `signing in, code ${signInCode}` : 'signing in'
      : status === 'sign-in'
        ? 'sign-in needed'
        : status === 'error'
          ? (profile?.error || 'credentials unavailable')
          : missing
            ? 'profile not found in AWS config'
            : profile?.verified
              ? 'credentials ready'
              : null,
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
      {dotTone && <ChipDot tone={dotTone} />}
    </Chip>
  );
}
