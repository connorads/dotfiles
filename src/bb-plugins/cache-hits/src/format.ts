import type { MissCause } from './cache.ts';

export function tokens(value: number) {
  if (value < 1000) return String(value);
  if (value < 9_950) return `${(value / 1000).toFixed(1)}k`;
  if (value < 999_500) return `${Math.round(value / 1000)}k`;
  return value < 9_950_000 ? `${(value / 1_000_000).toFixed(1)}M` : `${Math.round(value / 1_000_000)}M`;
}
export const percent = (ratio: number) => `${Math.round(ratio * 100)}%`;
export function clock(ms: number) {
  const seconds = Math.ceil(ms / 1000);
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor(seconds % 3600 / 60), seconds % 60];
  return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(s).padStart(2, '0')}`;
}
/** Whole minutes while there is time; seconds only in the last two minutes. */
export const countdown = (ms: number) => ms >= 120_000 ? `${Math.floor(ms / 60_000)}m` : clock(ms);
export const lifetime = (ms: number) => ms >= 3_600_000 ? `${ms / 3_600_000}h` : `${ms / 60_000}m`;
/** Idle gaps as 45s, 7m, 2h 5m or 3d 4h. */
export function gap(ms: number) {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days}d ${remHours}h` : `${days}d`;
}
export const timeOfDay = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
/** Shown while the newest load has failed; `updated` is when the figures on screen arrived. */
export const staleNote = (updated: number) => `Not updated since ${timeOfDay(updated)}: the last refresh failed`;
/**
 * Anthropic bills cache writes at 1.25x base input for the 5-minute lifetime and 2x for the 1-hour one.
 * Read prices vary by model (0.1x or less), so only the write rate is quoted.
 */
export const writeMultiplier = (ttlMs: number) => ttlMs >= 3_600_000 ? 2 : 1.25;

export const causeLabels: Record<MissCause, string> = {
  idle: 'unexplained', expired: 'expired', model: 'model switched', account: 'account switched',
  tools: 'tools, skills or MCP changed', prefix: 'prompt prefix changed',
};

/** An idle gap gives context without implying the cache expired. */
export function missReason({ cause, idleMs }: { cause: MissCause; idleMs: number }) {
  const label = causeLabels[cause];
  if (cause !== 'expired' && cause !== 'idle') return label;
  return `${label}${cause === 'idle' ? ',' : ''} after ${gap(idleMs)} idle`;
}
