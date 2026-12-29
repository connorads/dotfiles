type Listener = () => void;

let isOpen = false;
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

export function getOpen(): boolean {
  return isOpen;
}

export function openOverlay(): void {
  if (isOpen) return;
  isOpen = true;
  emit();
}

export function closeOverlay(): void {
  if (!isOpen) return;
  isOpen = false;
  emit();
}

export function toggleOverlay(): void {
  isOpen = !isOpen;
  emit();
}
