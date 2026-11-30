import { useSyncExternalStore } from 'react';
import type { ExperimentalLiveFileTarget } from '@get-bb/plugin-sdk/app';

export type SurfaceFileOpener = (target: ExperimentalLiveFileTarget) => boolean;

let activeSurfaceOpener: SurfaceFileOpener | null = null;

export function registerSurfaceFileOpener(opener: SurfaceFileOpener): () => void {
  activeSurfaceOpener = opener;
  return () => {
    if (activeSurfaceOpener === opener) activeSurfaceOpener = null;
  };
}

export function openFileViaActiveSurface(target: ExperimentalLiveFileTarget): boolean {
  return activeSurfaceOpener ? activeSurfaceOpener(target) : false;
}

export interface ActiveNoteSnapshot {
  vaultRoot: string;
  vaultName: string;
  hostId: string;
  relPath: string;
  absolutePath: string;
  title: string;
}

export interface VaultUiState {
  selectedVaultRoot: string | null;
  mode: 'notes' | 'linked' | 'all';
  selectedType: string | null;
  selectedTag: string | null;
  searchQuery: string;
  focusedNodeId: string | null;
}

interface StoreState {
  activeNote: ActiveNoteSnapshot | null;
  quickSwitcherOpen: boolean;
  vaultUi: VaultUiState;
}

let state: StoreState = {
  activeNote: null,
  quickSwitcherOpen: false,
  vaultUi: {
    selectedVaultRoot: null,
    mode: 'notes',
    selectedType: null,
    selectedTag: null,
    searchQuery: '',
    focusedNodeId: null,
  },
};

const listeners = new Set<() => void>();
const pendingHeadingByPath = new Map<string, { heading: string; expiresAt: number }>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function subscribeStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getStoreSnapshot(): StoreState {
  return state;
}

export function useObsidianStore(): StoreState {
  return useSyncExternalStore(subscribeStore, getStoreSnapshot, getStoreSnapshot);
}

export function setActiveNote(note: ActiveNoteSnapshot | null): void {
  const nextVaultRoot = state.vaultUi.selectedVaultRoot ?? note?.vaultRoot ?? null;
  const shouldSyncFocus = Boolean(note && nextVaultRoot && note.vaultRoot === nextVaultRoot);
  state = {
    ...state,
    activeNote: note,
    vaultUi: {
      ...state.vaultUi,
      selectedVaultRoot: nextVaultRoot,
      ...(shouldSyncFocus && note ? { focusedNodeId: note.relPath } : {}),
    },
  };
  emit();
}

export function setQuickSwitcherOpen(open: boolean): void {
  if (state.quickSwitcherOpen === open) return;
  state = { ...state, quickSwitcherOpen: open };
  emit();
}

export function updateVaultUi(patch: Partial<VaultUiState>): void {
  state = { ...state, vaultUi: { ...state.vaultUi, ...patch } };
  emit();
}

export function setPendingHeading(absolutePath: string, heading: string): void {
  pendingHeadingByPath.set(absolutePath, { heading, expiresAt: Date.now() + 10_000 });
}

export function consumePendingHeading(absolutePath: string): string | null {
  const entry = pendingHeadingByPath.get(absolutePath);
  if (!entry) return null;
  pendingHeadingByPath.delete(absolutePath);
  return entry.expiresAt >= Date.now() ? entry.heading : null;
}
