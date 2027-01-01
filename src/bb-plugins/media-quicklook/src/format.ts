import type { MediaItem } from './media-index.ts';

/** `0:18`, `1:02:09`, and `0:04.3` with tenths. */
export function formatTime(seconds: number, tenths = false): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = tenths ? Math.floor(seconds * 10 + 1e-6) / 10 : Math.round(seconds);
  const whole = Math.floor(total);
  const pad = (value: number) => String(value).padStart(2, '0');
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor(whole / 60) % 60;
  const clock = hours > 0 ? `${hours}:${pad(minutes)}:${pad(whole % 60)}` : `${minutes}:${pad(whole % 60)}`;
  return tenths ? `${clock}.${Math.round((total - whole) * 10)}` : clock;
}

/** What is known of a file once the browser has read its header. */
export interface MediaFacts { readonly width: number; readonly height: number; readonly duration: number | null }

export function describeFacts(item: MediaItem, facts: MediaFacts | null): string {
  if (item.kind === 'diagram') return 'Live SVG';
  if (item.kind === 'html') return 'HTML page';
  if (!facts) return item.kind === 'video' ? 'Video' : 'Image';
  return facts.duration === null ? `${facts.width}×${facts.height}` : formatTime(facts.duration);
}
