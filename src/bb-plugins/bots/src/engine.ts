import { CronExpressionParser } from 'cron-parser';
import type { BotBlocker, BotRecord, BotStatus, BotWakeup } from './types.ts';

const HHMM_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/u;
const CATCHUP_THRESHOLD_MS = 120_000;

export const BUSY_RETRY_DELAY_MS = 2 * 60_000;
export const MAX_BUSY_RETRIES = 3;
export const RUNAWAY_UNREAD_LIMIT = 5;
export const CONSECUTIVE_FAILURE_LIMIT = 3;
export const MIN_OPEN_CRON_INTERVAL_MS = 60 * 60_000;
export const MIN_BOUNDED_CRON_INTERVAL_MS = 15 * 60_000;
export const MAX_FAST_CRON_HORIZON_MS = 72 * 60 * 60_000;
export const DEFAULT_OPEN_REVIEW_MS = 30 * 24 * 60 * 60_000;
export const ADMISSIONS_WINDOW_MS = 7 * 24 * 60 * 60_000;

export type CronValidationResult =
  | { ok: true; nextRunAt: number }
  | { ok: false; error: string };

export type BotDueEvaluation =
  | { due: false; reason: 'not_due' }
  | {
      due: true;
      trigger: 'schedule' | 'catchup' | 'wakeup' | 'retry';
      nextRunAt: number | null;
      dueWakeups: BotWakeup[];
      remainingWakeups: BotWakeup[];
    };

export type BusyRetryDecision =
  | { shouldRetry: true; nextRetryCount: number; retryAt: number }
  | { shouldRetry: false; nextRetryCount: number; retryAt: null };

export interface FormatScheduleOptions {
  timezone?: string;
  localTimezone?: string;
  wakeups?: readonly BotWakeup[];
  nowMs?: number;
}

export function isValidTimezone(timezone: string): boolean {
  if (!timezone.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

export function getSystemTimezone(): string {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return tz && isValidTimezone(tz) ? tz : 'UTC';
}

export function isValidHHMM(value: string): boolean {
  return HHMM_PATTERN.test(value);
}

function parseHHMMToMinutes(value: string): number | null {
  const match = HHMM_PATTERN.exec(value);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return hours * 60 + minutes;
}

export function getLocalMinutesSinceMidnight(nowMs: number, timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(nowMs));

  const hourPart = parts.find(part => part.type === 'hour')?.value ?? '0';
  const minutePart = parts.find(part => part.type === 'minute')?.value ?? '0';
  const rawHour = Number(hourPart);
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(minutePart);
  return hour * 60 + minute;
}

export function formatLocalDayKey(nowMs: number, timezone: string): string {
  const tz = isValidTimezone(timezone) ? timezone : 'UTC';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(nowMs));
  const year = parts.find(part => part.type === 'year')?.value ?? '1970';
  const month = parts.find(part => part.type === 'month')?.value ?? '01';
  const day = parts.find(part => part.type === 'day')?.value ?? '01';
  return `${year}-${month}-${day}`;
}

export function parseWakeupsJson(raw: string | null | undefined): BotWakeup[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const valid: BotWakeup[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      if (
        typeof obj['id'] === 'string' &&
        obj['id'].length > 0 &&
        typeof obj['at'] === 'number' &&
        Number.isFinite(obj['at']) &&
        typeof obj['label'] === 'string'
      ) {
        valid.push({ id: obj['id'], at: obj['at'], label: obj['label'] });
      }
    }
    return valid.sort((a, b) => a.at - b.at);
  } catch {
    return [];
  }
}

export function parseBlockerJson(raw: string | null | undefined): BotBlocker | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    const fix = obj['fix'];
    if (
      typeof obj['code'] === 'string' &&
      typeof obj['summary'] === 'string' &&
      (fix === 'switch_account' || fix === 'sign_in' || fix === 'recheck' || fix === 'open_chat')
    ) {
      const missing = Array.isArray(obj['missing'])
        ? obj['missing'].filter((m): m is string => typeof m === 'string')
        : undefined;
      return {
        code: obj['code'],
        summary: obj['summary'],
        ...(missing && missing.length > 0 ? { missing } : {}),
        fix,
      };
    }
  } catch {
    // Ignore malformed blocker JSON.
  }
  return null;
}

export function validateCron(
  cron: string,
  timezone: string,
  nowMs = Date.now(),
): CronValidationResult {
  const trimmed = cron.trim();
  const fields = trimmed.split(/\s+/u);
  if (fields.length !== 5) {
    return { ok: false, error: 'Cron expression must have exactly 5 fields.' };
  }
  if (!isValidTimezone(timezone)) {
    return { ok: false, error: `Invalid IANA timezone: ${timezone}` };
  }
  try {
    const expr = CronExpressionParser.parse(trimmed, {
      currentDate: new Date(nowMs),
      tz: timezone,
    });
    const nextRunAt = expr.next().getTime();
    return { ok: true, nextRunAt };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Invalid cron expression.',
    };
  }
}

export function computeNextRunAt(cron: string, timezone: string, nowMs: number): number {
  const result = validateCron(cron, timezone, nowMs);
  if (!result.ok) {
    throw new Error(result.error);
  }
  return result.nextRunAt;
}

/**
 * Computes the minimum interval between consecutive cron firings over the next 24 slots.
 */
export function computeMinCronIntervalMs(
  cron: string,
  timezone: string,
  nowMs: number,
  samples = 24,
): number | null {
  try {
    const expr = CronExpressionParser.parse(cron.trim(), {
      currentDate: new Date(nowMs),
      tz: timezone,
    });
    let prev = expr.next().getTime();
    let minGap = Number.POSITIVE_INFINITY;
    for (let i = 1; i < samples; i++) {
      const next = expr.next().getTime();
      const gap = next - prev;
      if (gap > 0 && gap < minGap) {
        minGap = gap;
      }
      prev = next;
    }
    return Number.isFinite(minGap) ? minGap : null;
  } catch {
    return null;
  }
}

export function computeNextWakeAt(args: {
  status: BotStatus;
  cron: string | null;
  timezone: string;
  wakeups?: readonly BotWakeup[];
  nowMs: number;
}): number | null {
  if (args.status !== 'watching') {
    return null;
  }
  const nextCronSlot = args.cron ? computeNextRunAt(args.cron, args.timezone, args.nowMs) : null;
  const wakeups = args.wakeups ?? [];
  let earliestWakeup: number | null = null;
  for (const w of wakeups) {
    if (earliestWakeup === null || w.at < earliestWakeup) {
      earliestWakeup = w.at;
    }
  }
  if (nextCronSlot === null) return earliestWakeup;
  if (earliestWakeup === null) return nextCronSlot;
  return Math.min(nextCronSlot, earliestWakeup);
}

export function isWithinActiveHours(
  nowMs: number,
  timezone: string,
  startHHMM: string | null | undefined,
  endHHMM: string | null | undefined,
): boolean {
  if (!startHHMM || !endHHMM) return true;
  const startMinutes = parseHHMMToMinutes(startHHMM);
  const endMinutes = parseHHMMToMinutes(endHHMM);
  if (startMinutes === null || endMinutes === null) return true;
  if (startMinutes === endMinutes) return true;

  const tz = isValidTimezone(timezone) ? timezone : 'UTC';
  const currentMinutes = getLocalMinutesSinceMidnight(nowMs, tz);

  if (startMinutes < endMinutes) {
    return currentMinutes >= startMinutes && currentMinutes < endMinutes;
  }
  // Overnight window (e.g. 22:00 to 06:00).
  return currentMinutes >= startMinutes || currentMinutes < endMinutes;
}

/**
 * Computes the next epoch millisecond (minute-aligned, strictly after `nowMs`) when a
 * quiet-hours window (`quietStartHHMM`..`quietEndHHMM`) ends in `timezone`. DST-safe.
 */
export function computeNextActiveWindowStart(
  nowMs: number,
  timezone: string,
  quietStartHHMM: string,
  quietEndHHMM: string,
): number {
  const tz = isValidTimezone(timezone) ? timezone : 'UTC';
  const endMinutes = parseHHMMToMinutes(quietEndHHMM);
  if (endMinutes === null || !isWithinActiveHours(nowMs, tz, quietStartHHMM, quietEndHHMM)) {
    return nowMs;
  }

  const currentMinutes = getLocalMinutesSinceMidnight(nowMs, tz);
  let deltaMinutes = endMinutes - currentMinutes;
  if (deltaMinutes <= 0) {
    deltaMinutes += 24 * 60;
  }

  // Start from the minute boundary + estimated delta, then refine across DST shifts.
  let candidate = Math.floor(nowMs / 60_000) * 60_000 + deltaMinutes * 60_000;
  for (let i = 0; i < 4; i++) {
    const localMin = getLocalMinutesSinceMidnight(candidate, tz);
    let diff = endMinutes - localMin;
    if (diff > 720) diff -= 1440;
    if (diff < -720) diff += 1440;
    if (diff === 0) break;
    candidate += diff * 60_000;
  }

  // Ensure strictly after nowMs and outside the quiet window (guards spring-forward gaps).
  if (candidate <= nowMs) {
    candidate = Math.ceil((nowMs + 1) / 60_000) * 60_000;
  }
  for (let guard = 0; guard < 180; guard++) {
    if (!isWithinActiveHours(candidate, tz, quietStartHHMM, quietEndHHMM)) {
      return candidate;
    }
    candidate += 60_000;
  }
  return candidate;
}

export function parseTimestampInput(value: number | string): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^\d+$/u.test(trimmed)) {
    const asNum = Number(trimmed);
    return Number.isFinite(asNum) ? asNum : null;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

export function evaluateBotDue(
  bot: Pick<BotRecord, 'status' | 'cron' | 'timezone' | 'nextRunAt'> & {
    wakeupsJson?: string;
    busyRetryCount?: number;
  },
  nowMs: number,
): BotDueEvaluation {
  const wakeups = parseWakeupsJson(bot.wakeupsJson);
  const isRetry = (bot.busyRetryCount ?? 0) > 0;
  if (bot.status !== 'watching' || bot.nextRunAt === null || bot.nextRunAt > nowMs) {
    return { due: false, reason: 'not_due' };
  }
  if (!bot.cron && wakeups.length === 0 && !isRetry) {
    return { due: false, reason: 'not_due' };
  }

  const dueWakeups = wakeups.filter(w => w.at <= nowMs);
  const remainingWakeups = wakeups.filter(w => w.at > nowMs);

  // Jump straight past nowMs so a long sleep produces at most one catch-up tick.
  const nextFutureRunAt = computeNextWakeAt({
    status: 'watching',
    cron: bot.cron,
    timezone: bot.timezone,
    wakeups: remainingWakeups,
    nowMs,
  });

  const trigger: 'schedule' | 'catchup' | 'wakeup' | 'retry' =
    dueWakeups.length > 0
      ? 'wakeup'
      : isRetry
        ? 'retry'
        : nowMs - bot.nextRunAt > CATCHUP_THRESHOLD_MS
          ? 'catchup'
          : 'schedule';

  return {
    due: true,
    trigger,
    nextRunAt: nextFutureRunAt,
    dueWakeups,
    remainingWakeups,
  };
}

export function evaluateBusyRetry(busyRetryCount: number, nowMs: number): BusyRetryDecision {
  if (busyRetryCount < MAX_BUSY_RETRIES) {
    return {
      shouldRetry: true,
      nextRetryCount: busyRetryCount + 1,
      retryAt: nowMs + BUSY_RETRY_DELAY_MS,
    };
  }
  return {
    shouldRetry: false,
    nextRetryCount: busyRetryCount,
    retryAt: null,
  };
}

export function shouldAutoPauseRunaway(
  unreadRunCount: number,
  hasUnresolvedAttention: boolean,
): boolean {
  return hasUnresolvedAttention && unreadRunCount >= RUNAWAY_UNREAD_LIMIT;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

const SINGLE_WEEKDAY_LABELS: Record<string, string> = {
  '0': 'Sun',
  '7': 'Sun',
  SUN: 'Sun',
  '1': 'Mon',
  MON: 'Mon',
  '2': 'Tue',
  TUE: 'Tue',
  '3': 'Wed',
  WED: 'Wed',
  '4': 'Thu',
  THU: 'Thu',
  '5': 'Fri',
  FRI: 'Fri',
  '6': 'Sat',
  SAT: 'Sat',
};

function formatCronPart(cron: string | null): string | null {
  if (!cron || !cron.trim()) {
    return null;
  }
  const fields = cron.trim().split(/\s+/u);
  if (fields.length !== 5) {
    return 'Scheduled';
  }
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields;

  if (minute?.startsWith('*/') && hour === '*' && dayOfMonth === '*' && month === '*' && dayOfWeek === '*') {
    const step = Number(minute.slice(2));
    if (Number.isInteger(step) && step > 0) {
      return `Every ${step}m`;
    }
  }
  if (minute === '0' && hour === '*' && dayOfMonth === '*' && month === '*' && dayOfWeek === '*') {
    return 'Hourly';
  }
  if (minute === '0' && hour?.startsWith('*/') && dayOfMonth === '*' && month === '*' && dayOfWeek === '*') {
    const step = Number(hour.slice(2));
    if (Number.isInteger(step) && step > 0) {
      return `Every ${step}h`;
    }
  }

  const parsedMinute = Number(minute);
  const parsedHour = Number(hour);
  const isFixedTime =
    /^\d+$/u.test(minute ?? '') &&
    /^\d+$/u.test(hour ?? '') &&
    parsedMinute >= 0 &&
    parsedMinute <= 59 &&
    parsedHour >= 0 &&
    parsedHour <= 23;

  if (isFixedTime && dayOfMonth === '*' && month === '*') {
    const hhmm = `${pad2(parsedHour)}:${pad2(parsedMinute)}`;
    const dowUpper = (dayOfWeek ?? '').toUpperCase();
    if (dowUpper === '*') {
      return `Daily ${hhmm}`;
    }
    if (dowUpper === '1-5' || dowUpper === 'MON-FRI') {
      return `Weekdays ${hhmm}`;
    }
    if (dowUpper === '0,6' || dowUpper === '6,0' || dowUpper === 'SAT,SUN' || dowUpper === 'SUN,SAT') {
      return `Weekends ${hhmm}`;
    }
    const singleDay = SINGLE_WEEKDAY_LABELS[dowUpper];
    if (singleDay) {
      return `${singleDay} ${hhmm}`;
    }
  }

  return 'Scheduled';
}

function formatWakeupTime(at: number, timezone: string, nowMs: number): string {
  const tz = isValidTimezone(timezone) ? timezone : 'UTC';
  const date = new Date(at);
  const timeParts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);

  const weekday = timeParts.find(p => p.type === 'weekday')?.value ?? '';
  const day = timeParts.find(p => p.type === 'day')?.value ?? '';
  const month = timeParts.find(p => p.type === 'month')?.value ?? '';
  const rawHour = Number(timeParts.find(p => p.type === 'hour')?.value ?? '0');
  const hour = pad2(rawHour === 24 ? 0 : rawHour);
  const minute = timeParts.find(p => p.type === 'minute')?.value ?? '00';
  const hhmm = `${hour}:${minute}`;

  const withinWeek = at - nowMs < 6 * 24 * 60 * 60_000 && at - nowMs > -24 * 60 * 60_000;
  return withinWeek ? `${weekday} ${hhmm}` : `${day} ${month} ${hhmm}`;
}

function trimWordBoundary(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/gu, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const slice = clean.slice(0, Math.max(1, maxLen - 1));
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor(maxLen * 0.45) ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[,:;.\-–—]+$/u, '').trimEnd()}…`;
}

export function formatStatusHeadline(text: string, maxLen = 120): string {
  const clean = text.replace(/\s+/gu, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  const firstSentence = clean.match(/^(.{12,}?[.!?])(?:\s|$)/u)?.[1];
  if (firstSentence && firstSentence.length <= maxLen) {
    return firstSentence;
  }
  return trimWordBoundary(clean, maxLen);
}

export function formatScheduleLabel(
  cron: string | null,
  optionsOrTimezone?: string | FormatScheduleOptions,
): string {
  const opts: FormatScheduleOptions =
    typeof optionsOrTimezone === 'string'
      ? { timezone: optionsOrTimezone }
      : (optionsOrTimezone ?? {});

  const localTz = opts.localTimezone ?? getSystemTimezone();
  const tz = opts.timezone && isValidTimezone(opts.timezone) ? opts.timezone : localTz;
  const showTz = Boolean(opts.timezone && isValidTimezone(opts.timezone) && opts.timezone !== localTz);
  const nowMs = opts.nowMs ?? Date.now();

  const cronPart = formatCronPart(cron);
  const wakeups = opts.wakeups ? [...opts.wakeups].sort((a, b) => a.at - b.at) : [];
  const nextWakeup = wakeups[0] ?? null;

  const segments: string[] = [];
  if (cronPart) {
    segments.push(showTz ? `${cronPart} (${tz})` : cronPart);
  }
  if (nextWakeup) {
    const formattedTime = formatWakeupTime(nextWakeup.at, tz, nowMs);
    const label = nextWakeup.label.trim();
    const wakeupSegment =
      !cronPart && label
        ? `${formattedTime} · ${trimWordBoundary(label, 24)}`
        : formattedTime;
    segments.push(!cronPart && showTz ? `${wakeupSegment} (${tz})` : wakeupSegment);
  }

  if (segments.length === 0) {
    return 'Manual';
  }
  return segments.join(' · ');
}
