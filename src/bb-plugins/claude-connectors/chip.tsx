import { useEffect } from 'react';
import { experimental_ProviderIcon as ProviderIcon, experimental_useProviders as useProviders, useComposer, useRpc } from '@get-bb/plugin-sdk/app';
import type { ThreadHeaderChipProps } from '@bb-plugins/chip/header';
import { Chip, ChipDot, ChipValue } from '@bb-plugins/chip';
import type { ResolvedView, rpcContract } from './contracts.ts';
import { inScope } from './src/choice.ts';
import {
  loadConnectors, loadDraft, loadKey, loadThread, registerTarget, setClient,
  setDraftProject, sourceLabel, toggle, useConnectors, type Target,
} from './store.ts';

/** BB's own Claude Code mark, so the chip matches the provider picker. */
function ClaudeMark() {
  const { providers } = useProviders();
  const claude = providers.find(p => p.id === 'claude-code') ?? { id: 'claude-code' };
  return <ProviderIcon providerKind="agent" provider={claude} fallback="Puzzle" aria-hidden />;
}

function describe(resolved: ResolvedView | undefined, error: string | undefined, kind: Target['kind']) {
  if (!resolved && error) return { value: 'Not loaded', label: `Claude connectors: could not load the choice. ${error}` };
  if (!resolved) return { value: '…', label: 'Claude connectors: loading' };
  if (!resolved.profile) return { value: 'Off', label: `Claude connectors are off (${sourceLabel(resolved.source, kind)})` };
  return { value: resolved.profile, label: `Claude connectors: ${resolved.profile} (${sourceLabel(resolved.source, kind)})` };
}

function suffixFor(resolved: ResolvedView | undefined, scopeSummary: string | null): string | null {
  if (!resolved || !resolved.profile) return null;
  const parts: string[] = [];
  if (scopeSummary) parts.push(scopeSummary);
  if (resolved.readOnly) parts.push('read-only');
  else if (resolved.source !== 'thread') parts.push(resolved.source);
  return parts.length > 0 ? parts.join(' · ') : null;
}

function ConnectorsChip({ target, resolved, compact }: { target: Target; resolved: ResolvedView | undefined; compact: boolean }) {
  const { view, stateError, open, loadErrors, saves, connectors, toolErrors } = useConnectors();
  const key = loadKey(target);
  const error = loadErrors.get(key)?.error;
  const saveError = saves.get(key)?.error;
  const profile = resolved?.profile ?? null;
  // The thread gets no connector tools when its profile cannot list them, so the chip warns.
  useEffect(() => { if (profile) void loadConnectors(profile); }, [profile]);
  const list = profile ? connectors.get(profile) : undefined;
  const unavailable = list && list !== 'loading' ? list.error : null;
  const noProfiles = Boolean(view && view.profiles.length === 0 && profile);
  const profileToolError = profile
    ? [...toolErrors.values()].find(item => item.profile === profile)
    : undefined;
  const scopeInfo = (() => {
    if (!resolved?.profile || resolved.only === null || !list || list === 'loading' || list.error || list.list.length === 0) return null;
    const enabled = list.list.filter(name => inScope(resolved.only, name)).length;
    return enabled < list.list.length ? { enabled, total: list.list.length, text: `${enabled}/${list.list.length}` } : null;
  })();
  const described = describe(resolved, error, target.kind);
  const label = [
    described.label,
    resolved?.profile && !resolved.skills && 'Profile skills off',
    scopeInfo && `${scopeInfo.text} connectors enabled`,
    noProfiles && 'No Claude profiles found',
    unavailable && `Its connectors are not available. ${unavailable}`,
    stateError && `Could not refresh profiles. ${stateError}`,
    error && resolved && `Could not refresh. ${error}`,
    saveError && `The last change was not saved. ${saveError}`,
    profileToolError && `Could not update ${profileToolError.tool}. ${profileToolError.error}`,
  ].filter(Boolean).join('. ');
  const warn = Boolean(error || saveError || unavailable || noProfiles || stateError || profileToolError);
  const compactDotTone: 'warn' | 'ok' | null = warn
    ? 'warn'
    : !compact || !resolved?.profile
      ? null
      : (scopeInfo?.enabled === 0 || resolved.readOnly) ? 'warn' : 'ok';
  const isOpen = open !== null && loadKey(open.target) === key;
  const suffix = suffixFor(resolved, scopeInfo?.text ?? null);
  // The dot keeps status visible when a narrow header hides the value.
  return <Chip data-cc-chip={key} expanded={isOpen} aria-label={label} title={`${label} (⌥⇧E)`} tone={warn ? 'warn' : undefined}
    onClick={event => toggle(target, event.detail === 0 ? 'keyboard' : 'pointer', event.currentTarget)}
    icon={<ClaudeMark />}>
    {!compact && <ChipValue className={resolved && !resolved.profile ? 'cc-off' : undefined}>
      {suffix ? <>{described.value}<span className="cc-inherited"> · {suffix}</span></> : described.value}
    </ChipValue>}
    {compactDotTone && <ChipDot tone={compactDotTone} />}
  </Chip>;
}

export function HeaderChip({ threadId, projectId, isCompactViewport }: ThreadHeaderChipProps) {
  const rpcClient = useRpc<typeof rpcContract>();
  const { threads } = useConnectors();
  useEffect(() => {
    setClient(rpcClient);
    const unregister = registerTarget({ kind: 'thread', threadId, projectId });
    void loadThread(threadId, projectId);
    return unregister;
  }, [rpcClient, threadId, projectId]);
  return <ConnectorsChip target={{ kind: 'thread', threadId, projectId }} resolved={threads.get(threadId)?.resolved} compact={isCompactViewport} />;
}

/** The new-thread composer: the pick is saved per project and applied when the thread's first message dispatches. */
export function DraftChip() {
  const rpcClient = useRpc<typeof rpcContract>();
  const composer = useComposer();
  const projectId = composer.selection?.projectId ?? null;
  const { drafts } = useConnectors();
  useEffect(() => {
    setClient(rpcClient);
    setDraftProject(projectId);
    if (!projectId) return () => setDraftProject(null);
    const unregister = registerTarget({ kind: 'draft', projectId });
    void loadDraft(projectId);
    return () => {
      unregister();
      setDraftProject(null);
    };
  }, [rpcClient, projectId]);
  if (!projectId) return null;
  return <ConnectorsChip target={{ kind: 'draft', projectId }} resolved={drafts.get(projectId)?.resolved} compact={false} />;
}
