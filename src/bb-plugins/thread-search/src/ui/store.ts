export type OverlayMode = 'browse' | 'mention';

export interface OverlayState {
  readonly open: boolean;
  readonly mode: OverlayMode;
}

type Listener = () => void;

const CLOSED_STATE: OverlayState = { open: false, mode: 'browse' };
const BROWSE_OPEN_STATE: OverlayState = { open: true, mode: 'browse' };
const MENTION_OPEN_STATE: OverlayState = { open: true, mode: 'mention' };

let state: OverlayState = CLOSED_STATE;
const listeners = new Set<Listener>();

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getState(): OverlayState {
  return state;
}

export function getOpen(): boolean {
  return state.open;
}

export function openOverlay(mode: OverlayMode = 'browse'): void {
  const next = mode === 'mention' ? MENTION_OPEN_STATE : BROWSE_OPEN_STATE;
  if (state === next) return;
  state = next;
  emit();
}

export function closeOverlay(): void {
  if (!state.open) return;
  state = CLOSED_STATE;
  emit();
}

export function toggleOverlay(): void {
  state = state.open ? CLOSED_STATE : BROWSE_OPEN_STATE;
  emit();
}
