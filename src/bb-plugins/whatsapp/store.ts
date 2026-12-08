import { useEffect, useState, useSyncExternalStore } from 'react';
import type { PluginRpcClient } from '@get-bb/plugin-sdk/app';
import type {
  DraftView,
  GatewayHealthView,
  GrantSummaryView,
  ListDraftsResultView,
  MintGrantInput,
  MintGrantResultView,
  OpenDraftResultView,
  SaveDraftResultView,
  UnlockChatsResultView,
  rpcContract,
} from './contracts.ts';

export type Rpc = PluginRpcClient<typeof rpcContract>;
export type Anchor = { top: number; right: number; bottom: number; left: number } | null;
export type Open = { threadId: string | null; anchor: Anchor; instant: boolean } | null;

interface State {
  gateway: GatewayHealthView | null;
  grants: ReadonlyMap<string, GrantSummaryView | null>;
  pendingGrant: GrantSummaryView | null;
  drafts: ReadonlyMap<string, readonly DraftView[]>;
  open: Open;
}

function initialState(): State {
  return {
    gateway: null,
    grants: new Map(),
    pendingGrant: null,
    drafts: new Map(),
    open: null,
  };
}

let state: State = initialState();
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

export async function loadThreadState(threadId: string): Promise<void> {
  if (!client) return;
  try {
    const result = await client.call('threadState', { threadId });
    const grants = new Map(state.grants);
    grants.set(threadId, result.grant);
    set({ grants, gateway: result.gateway });
  } catch (cause) {
    set({ gateway: { online: false, error: describeCause(cause) } });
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
    return { ok: false, code: 'offline', error: describeCause(cause) };
  }
}

export async function mintGrant(input: MintGrantInput): Promise<MintGrantResultView> {
  try {
    const result = await rpc().call('mintGrant', input);
    if (result.ok) {
      if (input.threadId !== null) {
        const grants = new Map(state.grants);
        grants.set(input.threadId, result.grant);
        set({ grants });
      } else {
        set({ pendingGrant: result.grant });
      }
    } else if (result.code === 'offline') {
      set({ gateway: { online: false, error: result.error } });
    }
    return result;
  } catch (cause) {
    return { ok: false, code: 'offline', error: describeCause(cause) };
  }
}

export async function revokeGrant(threadId: string | null, grantId?: string): Promise<boolean> {
  try {
    const targetId = grantId ?? (threadId === null ? state.pendingGrant?.grantId : state.grants.get(threadId)?.grantId);
    const result = await rpc().call('revokeGrant', { threadId, grantId: targetId });
    if (threadId !== null) {
      const grants = new Map(state.grants);
      grants.set(threadId, null);
      const drafts = new Map(state.drafts);
      drafts.set(threadId, []);
      set({ grants, drafts });
    } else {
      set({ pendingGrant: null });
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

function upsertDraft(threadId: string, updated: DraftView): void {
  const existing = state.drafts.get(threadId) ?? [];
  const next = existing.some((d) => d.draftId === updated.draftId)
    ? existing.map((d) => (d.draftId === updated.draftId ? updated : d))
    : [...existing, updated];
  const drafts = new Map(state.drafts);
  drafts.set(threadId, next);
  set({ drafts });
}

export function clearPendingGrant(): void {
  if (state.pendingGrant !== null) {
    set({ pendingGrant: null });
  }
}

export function getPendingGrantId(): string | null {
  const grant = state.pendingGrant;
  if (!grant) return null;
  if (Date.parse(grant.expiresAt) <= Date.now()) {
    set({ pendingGrant: null });
    return null;
  }
  return grant.grantId;
}

const chipSelector = '[data-whatsapp-chip]';

export function visibleChip(): HTMLElement | null {
  return (
    Array.from(document.querySelectorAll<HTMLElement>(chipSelector)).find(
      (chip) => chip.getClientRects().length > 0,
    ) ?? null
  );
}

export function toggle(threadId: string | null, via: 'pointer' | 'keyboard', from?: HTMLElement): void {
  if (state.open) {
    close();
    return;
  }
  const box = (from ?? visibleChip())?.getBoundingClientRect();
  set({
    open: {
      threadId,
      anchor: box ? { top: box.top, right: box.right, bottom: box.bottom, left: box.left } : null,
      instant: via === 'keyboard',
    },
  });
  if (threadId !== null) {
    void loadThreadState(threadId);
  } else {
    void refreshHealth();
  }
}

export function close(): void {
  set({ open: null });
}

export function resetStoreForTests(): void {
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

export function formatRemaining(expiresAtIso: string, nowMs: number): string {
  const remainingMs = Date.parse(expiresAtIso) - nowMs;
  if (Number.isNaN(remainingMs) || remainingMs <= 0) return 'Expired';
  const mins = Math.ceil(remainingMs / 60_000);
  if (mins < 60) return `${mins}m left`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m left` : `${hours}h left`;
}

export function activeGrantOf(grant: GrantSummaryView | null | undefined, nowMs: number): GrantSummaryView | null {
  if (!grant) return null;
  if (Date.parse(grant.expiresAt) <= nowMs) return null;
  return grant;
}

export function summarizeGrantChats(grant: GrantSummaryView): string {
  if (grant.chats.length === 0) return 'No chats';
  if (grant.chats.length === 1) return grant.chats[0]!.name;
  return `${grant.chats.length} chats`;
}
