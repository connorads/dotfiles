import { useEffect, useState, useSyncExternalStore } from 'react';
import type { PluginRpcClient } from '@get-bb/plugin-sdk/app';
import type {
  ActiveGrantRowView,
  AdminChatView,
  DraftView,
  GatewayHealthView,
  GrantSummaryView,
  ListAllGrantsResultView,
  ListDraftsResultView,
  MintGrantInput,
  MintGrantResultView,
  OpenDraftResultView,
  OpenWhatsAppAppResultView,
  SaveDraftResultView,
  UnlockChatsResultView,
  rpcContract,
} from './contracts.ts';

export type Rpc = PluginRpcClient<typeof rpcContract>;
export type Anchor = { top: number; right: number; bottom: number; left: number } | null;
export type Open = {
  threadId: string | null;
  projectId: string | null;
  anchor: Anchor;
  instant: boolean;
} | null;

const DEFAULT_PENDING_BUCKET = '__default__';

export function pendingBucketKey(projectId: string | null | undefined): string {
  const trimmed = projectId?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_PENDING_BUCKET;
}

export interface ResolvedPendingGrant {
  readonly grant: GrantSummaryView;
  readonly bucketProjectId: string | null;
}

export function resolvePendingGrant(
  pendingGrants: ReadonlyMap<string, GrantSummaryView | null>,
  projectId: string | null | undefined,
): ResolvedPendingGrant | null {
  const trimmed = projectId?.trim() || null;
  if (trimmed !== null) {
    const exact = pendingGrants.get(trimmed) ?? null;
    if (exact) return { grant: exact, bucketProjectId: trimmed };
  }
  const fallback = pendingGrants.get(DEFAULT_PENDING_BUCKET) ?? null;
  if (fallback) return { grant: fallback, bucketProjectId: null };
  return null;
}

export interface ConflictedDraftState {
  readonly localText: string;
  readonly conflictDraft: DraftView;
}

export interface UnsavedDraftState {
  readonly localText: string;
  readonly error: string;
}

function draftConflictKey(threadId: string, draftId: string): string {
  return `${threadId}\0${draftId}`;
}

interface State {
  gateway: GatewayHealthView | null;
  grants: ReadonlyMap<string, GrantSummaryView | null>;
  threadLoadErrors: ReadonlyMap<string, string>;
  pendingGrants: ReadonlyMap<string, GrantSummaryView | null>;
  allGrants: readonly ActiveGrantRowView[] | null;
  allGrantsError: string | null;
  drafts: ReadonlyMap<string, readonly DraftView[]>;
  draftConflicts: ReadonlyMap<string, ConflictedDraftState>;
  unsavedDrafts: ReadonlyMap<string, UnsavedDraftState>;
  minting: boolean;
  mintingRequest: MintGrantInput | null;
  open: Open;
}

function initialState(): State {
  return {
    gateway: null,
    grants: new Map(),
    threadLoadErrors: new Map(),
    pendingGrants: new Map(),
    allGrants: null,
    allGrantsError: null,
    drafts: new Map(),
    draftConflicts: new Map(),
    unsavedDrafts: new Map(),
    minting: false,
    mintingRequest: null,
    open: null,
  };
}

let state: State = initialState();
let mintingInFlight = false;
const listeners = new Set<() => void>();

function set(patch: Partial<State>): void {
  state = { ...state, ...patch };
  listeners.forEach((listener) => listener());
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const useWhatsApp = () => useSyncExternalStore(subscribe, () => state);

let client: Rpc | null = null;
export function setClient(rpc: Rpc): void {
  client = rpc;
}

export function rpc(): Rpc {
  if (!client) throw new Error('WhatsApp plugin is still loading.');
  return client;
}

export function describeCause(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export async function refreshHealth(): Promise<GatewayHealthView | null> {
  if (!client) return null;
  try {
    const gateway = await client.call('gatewayHealth', null);
    set({ gateway });
    return gateway;
  } catch (cause) {
    const gateway: GatewayHealthView = { online: false, error: describeCause(cause) };
    set({ gateway });
    return gateway;
  }
}

export async function openWhatsAppApp(): Promise<OpenWhatsAppAppResultView> {
  try {
    const result = await rpc().call('openWhatsAppApp', null);
    if (result.ok) {
      void refreshHealth();
    }
    return result;
  } catch (cause) {
    return { ok: false, error: describeCause(cause) };
  }
}

export async function loadThreadState(threadId: string): Promise<void> {
  if (!client) return;
  try {
    const result = await client.call('threadState', { threadId });
    const grants = new Map(state.grants);
    grants.set(threadId, result.grant);
    const threadLoadErrors = new Map(state.threadLoadErrors);
    threadLoadErrors.delete(threadId);
    set({ grants, threadLoadErrors, gateway: result.gateway });
  } catch (cause) {
    const error = describeCause(cause);
    const threadLoadErrors = new Map(state.threadLoadErrors);
    threadLoadErrors.set(threadId, error);
    set({ threadLoadErrors, gateway: { online: false, error } });
  }
}

export async function loadAllGrants(): Promise<ListAllGrantsResultView | null> {
  if (!client) return null;
  try {
    const result = await client.call('listAllGrants', null);
    const pendingGrants = new Map<string, GrantSummaryView | null>();
    for (const row of result.grants) {
      if (!row.pending) continue;
      pendingGrants.set(pendingBucketKey(row.projectId), {
        grantId: row.grantId,
        tier: row.tier,
        allowMedia: row.allowMedia,
        windowDays: row.windowDays,
        expiresAt: row.expiresAt,
        chats: row.chats,
      });
    }
    set({
      allGrants: result.grants,
      allGrantsError: result.gatewayError,
      gateway: result.gateway,
      pendingGrants,
    });
    return result;
  } catch (cause) {
    const error = describeCause(cause);
    set({ allGrantsError: error, gateway: { online: false, error } });
    return null;
  }
}

export async function loadDrafts(threadId: string): Promise<ListDraftsResultView> {
  try {
    const result = await rpc().call('listDrafts', { threadId });
    if (result.ok) {
      const drafts = new Map(state.drafts);
      drafts.set(threadId, result.drafts);
      set({ drafts });
    }
    return result;
  } catch (cause) {
    return { ok: false, error: describeCause(cause) };
  }
}

export async function unlockChats(): Promise<UnlockChatsResultView> {
  try {
    const result = await rpc().call('unlockChats', null);
    if (result.ok) {
      void refreshHealth();
    } else if (result.code === 'offline') {
      set({ gateway: { online: false, error: result.error } });
    }
    return result;
  } catch (cause) {
    return { ok: false, code: 'gateway_error', error: describeCause(cause) };
  }
}

export async function mintGrant(input: MintGrantInput): Promise<MintGrantResultView> {
  if (mintingInFlight) {
    return {
      ok: false,
      code: 'bad_request',
      error: 'Touch ID approval is already in progress.',
    };
  }
  mintingInFlight = true;
  set({ minting: true, mintingRequest: { ...input, chatJids: [...input.chatJids] } });
  try {
    const result = await rpc().call('mintGrant', input);
    if (result.ok) {
      if (input.threadId !== null) {
        const grants = new Map(state.grants);
        grants.set(input.threadId, result.grant);
        const threadLoadErrors = new Map(state.threadLoadErrors);
        threadLoadErrors.delete(input.threadId);
        set({ grants, threadLoadErrors });
      } else {
        const pendingGrants = new Map(state.pendingGrants);
        pendingGrants.set(pendingBucketKey(input.projectId), result.grant);
        set({ pendingGrants });
      }
    } else if (result.code === 'offline') {
      set({ gateway: { online: false, error: result.error } });
    }
    return result;
  } catch (cause) {
    return { ok: false, code: 'gateway_error', error: describeCause(cause) };
  } finally {
    mintingInFlight = false;
    set({ minting: false, mintingRequest: null });
  }
}

export async function revokeGrant(
  threadId: string | null,
  grantId?: string,
  projectId?: string | null,
): Promise<boolean> {
  try {
    const bucket = pendingBucketKey(projectId);
    const targetId =
      grantId ??
      (threadId === null ? state.pendingGrants.get(bucket)?.grantId : state.grants.get(threadId)?.grantId);
    const result = await rpc().call('revokeGrant', {
      threadId,
      ...(threadId === null ? { projectId: projectId ?? null } : {}),
      ...(targetId ? { grantId: targetId } : {}),
    });
    if (threadId !== null) {
      const grants = new Map(state.grants);
      grants.set(threadId, null);
      const threadLoadErrors = new Map(state.threadLoadErrors);
      threadLoadErrors.delete(threadId);
      const drafts = new Map(state.drafts);
      drafts.set(threadId, []);
      const draftConflicts = deleteThreadDraftConflicts(state.draftConflicts, threadId);
      const unsavedDrafts = deleteThreadDraftConflicts(state.unsavedDrafts, threadId);
      set({ grants, threadLoadErrors, drafts, draftConflicts, unsavedDrafts });
    } else {
      const pendingGrants = new Map(state.pendingGrants);
      pendingGrants.delete(bucket);
      for (const [key, item] of pendingGrants) {
        if (targetId && item?.grantId === targetId) {
          pendingGrants.delete(key);
        }
      }
      set({ pendingGrants });
    }
    if (state.allGrants !== null && targetId) {
      set({ allGrants: state.allGrants.filter((item) => item.grantId !== targetId) });
    }
    return result.revoked;
  } catch {
    return false;
  }
}

export async function revokeGrantById(grantId: string, threadId?: string | null): Promise<boolean> {
  try {
    const result = await rpc().call('revokeGrantById', {
      grantId,
      ...(threadId !== undefined ? { threadId } : {}),
    });
    if (result.revoked) {
      const grants = new Map(state.grants);
      const threadLoadErrors = new Map(state.threadLoadErrors);
      const drafts = new Map(state.drafts);
      let draftConflicts = state.draftConflicts;
      let unsavedDrafts = state.unsavedDrafts;
      for (const [tid, grant] of grants) {
        if (grant?.grantId === grantId || (threadId && tid === threadId)) {
          grants.set(tid, null);
          threadLoadErrors.delete(tid);
          drafts.set(tid, []);
          draftConflicts = deleteThreadDraftConflicts(draftConflicts, tid);
          unsavedDrafts = deleteThreadDraftConflicts(unsavedDrafts, tid);
        }
      }
      if (threadId) {
        draftConflicts = deleteThreadDraftConflicts(draftConflicts, threadId);
        unsavedDrafts = deleteThreadDraftConflicts(unsavedDrafts, threadId);
      }
      const pendingGrants = new Map(state.pendingGrants);
      for (const [bucket, grant] of pendingGrants) {
        if (grant?.grantId === grantId) {
          pendingGrants.delete(bucket);
        }
      }
      set({
        grants,
        threadLoadErrors,
        drafts,
        draftConflicts,
        unsavedDrafts,
        pendingGrants,
        ...(state.allGrants !== null
          ? { allGrants: state.allGrants.filter((item) => item.grantId !== grantId) }
          : {}),
      });
    }
    return result.revoked;
  } catch {
    return false;
  }
}

export async function saveDraft(input: {
  threadId: string;
  draftId: string;
  text: string;
  revision: number;
}): Promise<SaveDraftResultView> {
  try {
    const result = await rpc().call('saveDraft', input);
    if (result.ok) {
      upsertDraft(input.threadId, result.draft);
    } else if (result.conflict) {
      upsertDraft(input.threadId, result.draft);
    }
    return result;
  } catch (cause) {
    return { ok: false, conflict: false, error: describeCause(cause) };
  }
}

export async function openDraft(threadId: string, draftId: string): Promise<OpenDraftResultView> {
  try {
    return await rpc().call('openDraft', { threadId, draftId });
  } catch (cause) {
    return { ok: false, error: describeCause(cause) };
  }
}

function deleteThreadDraftConflicts<T>(
  conflicts: ReadonlyMap<string, T>,
  threadId: string,
): ReadonlyMap<string, T> {
  const prefix = `${threadId}\0`;
  let next: Map<string, T> | null = null;
  for (const key of conflicts.keys()) {
    if (key.startsWith(prefix)) {
      if (!next) next = new Map(conflicts);
      next.delete(key);
    }
  }
  return next ?? conflicts;
}

export function getDraftConflict(threadId: string, draftId: string): ConflictedDraftState | null {
  return state.draftConflicts.get(draftConflictKey(threadId, draftId)) ?? null;
}

export function setDraftConflict(
  threadId: string,
  draftId: string,
  localText: string,
  conflictDraft: DraftView,
): void {
  const draftConflicts = new Map(state.draftConflicts);
  draftConflicts.set(draftConflictKey(threadId, draftId), { localText, conflictDraft });
  set({ draftConflicts });
}

export function clearDraftConflict(threadId: string, draftId: string): void {
  const key = draftConflictKey(threadId, draftId);
  if (!state.draftConflicts.has(key)) return;
  const draftConflicts = new Map(state.draftConflicts);
  draftConflicts.delete(key);
  set({ draftConflicts });
}

export function getUnsavedDraft(threadId: string, draftId: string): UnsavedDraftState | null {
  return state.unsavedDrafts.get(draftConflictKey(threadId, draftId)) ?? null;
}

export function setUnsavedDraft(threadId: string, draftId: string, localText: string, error: string): void {
  const unsavedDrafts = new Map(state.unsavedDrafts);
  unsavedDrafts.set(draftConflictKey(threadId, draftId), { localText, error });
  set({ unsavedDrafts });
}

export function clearUnsavedDraft(threadId: string, draftId: string): void {
  const key = draftConflictKey(threadId, draftId);
  if (!state.unsavedDrafts.has(key)) return;
  const unsavedDrafts = new Map(state.unsavedDrafts);
  unsavedDrafts.delete(key);
  set({ unsavedDrafts });
}

function upsertDraft(threadId: string, updated: DraftView): void {
  const existing = state.drafts.get(threadId) ?? [];
  const next = existing.some((d) => d.draftId === updated.draftId)
    ? existing.map((d) => (d.draftId === updated.draftId ? updated : d))
    : [...existing, updated];
  const drafts = new Map(state.drafts);
  drafts.set(threadId, next);
  set({ drafts });
}

export function clearPendingGrant(projectId?: string | null): void {
  const bucket = pendingBucketKey(projectId);
  if (state.pendingGrants.has(bucket)) {
    const pendingGrants = new Map(state.pendingGrants);
    pendingGrants.delete(bucket);
    set({ pendingGrants });
  }
}

const chipSelector = '[data-whatsapp-chip]';

export function visibleChip(): HTMLElement | null {
  return (
    Array.from(document.querySelectorAll<HTMLElement>(chipSelector)).find(
      (chip) => chip.getClientRects().length > 0,
    ) ?? null
  );
}

export function toggle(
  threadId: string | null,
  via: 'pointer' | 'keyboard',
  from?: HTMLElement,
  projectId: string | null = null,
): void {
  if (state.open) {
    close();
    return;
  }
  const box = (from ?? visibleChip())?.getBoundingClientRect();
  set({
    open: {
      threadId,
      projectId,
      anchor: box ? { top: box.top, right: box.right, bottom: box.bottom, left: box.left } : null,
      instant: via === 'keyboard',
    },
  });
  if (threadId !== null) {
    void loadThreadState(threadId);
  } else {
    void loadAllGrants();
  }
}

export function close(): void {
  set({ open: null });
}

export function resetStoreForTests(): void {
  mintingInFlight = false;
  state = initialState();
  listeners.forEach((listener) => listener());
}

export function useNow(intervalMs: number, active = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs, active]);
  return now;
}

export function formatRemaining(expiresAtIso: string | null, nowMs: number): string {
  if (expiresAtIso === null) return 'Until revoked';
  const remainingMs = Date.parse(expiresAtIso) - nowMs;
  if (Number.isNaN(remainingMs) || remainingMs <= 0) return 'Expired';
  const mins = Math.ceil(remainingMs / 60_000);
  if (mins < 60) return `${mins}m left`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) {
    const remMins = mins % 60;
    return remMins > 0 ? `${hours}h ${remMins}m left` : `${hours}h left`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h left` : `${days}d left`;
}

export function activeGrantOf(grant: GrantSummaryView | null | undefined, nowMs: number): GrantSummaryView | null {
  if (!grant) return null;
  if (grant.expiresAt !== null && Date.parse(grant.expiresAt) <= nowMs) return null;
  return grant;
}

export function summarizeGrantChats(grant: Pick<GrantSummaryView, 'chats'>): string {
  if (grant.chats.length === 0) return 'No chats';
  if (grant.chats.length === 1) return grant.chats[0]!.name;
  return `${grant.chats.length} chats`;
}

export interface ChipState {
  chipTone: 'warn' | 'danger' | undefined;
  dotTone: 'ok' | 'warn' | 'danger' | null;
  expiringSoonText: string | null;
  offline: boolean;
  desktopStopped: boolean;
}

export function deriveChipState(
  grant: GrantSummaryView | null,
  gateway: GatewayHealthView | null,
  nowMs: number,
): ChipState {
  const offline = gateway !== null && !gateway.online;
  const desktopStopped = gateway !== null && gateway.online && !gateway.whatsappDesktopRunning;
  const remainingMs =
    grant !== null && grant.expiresAt !== null ? Date.parse(grant.expiresAt) - nowMs : null;
  const expiringSoon =
    remainingMs !== null && !Number.isNaN(remainingMs) && remainingMs > 0 && remainingMs < 5 * 60_000;
  const expiringSoonText = expiringSoon ? `${Math.max(1, Math.ceil(remainingMs / 60_000))}m` : null;

  let chipTone: 'warn' | 'danger' | undefined;
  let dotTone: 'ok' | 'warn' | 'danger' | null = null;
  if (grant && offline) {
    chipTone = 'danger';
    dotTone = 'danger';
  } else if (grant && (desktopStopped || expiringSoon)) {
    chipTone = 'warn';
    dotTone = 'warn';
  } else if (grant) {
    dotTone = 'ok';
  }

  return { chipTone, dotTone, expiringSoonText, offline, desktopStopped };
}

export function formatChatTime(iso: string, nowMs: number): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const date = new Date(ts);
  const now = new Date(nowMs);
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return new Intl.DateTimeFormat(undefined, {
      hour: 'numeric',
      minute: '2-digit',
    }).format(date);
  }
  const sameYear = date.getFullYear() === now.getFullYear();
  return new Intl.DateTimeFormat(undefined, {
    day: 'numeric',
    month: 'short',
    ...(sameYear ? {} : { year: 'numeric' }),
  }).format(date);
}

export interface SelectedChatsSummary {
  names: string;
  extra: number;
  fullTitle: string;
}

export function formatSelectedChats(
  chats: readonly Pick<AdminChatView, 'jid' | 'name'>[],
  selected: ReadonlySet<string>,
): SelectedChatsSummary | null {
  if (selected.size === 0) return null;
  const chosen = chats.filter((chat) => selected.has(chat.jid));
  if (chosen.length === 0) return null;
  const shown = chosen.slice(0, 2);
  return {
    names: shown.map((chat) => chat.name).join(', '),
    extra: Math.max(0, chosen.length - shown.length),
    fullTitle: chosen.map((chat) => chat.name).join(', '),
  };
}
