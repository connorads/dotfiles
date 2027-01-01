import { useCallback, useEffect, useRef, useState } from 'react';
import { definePluginApp, experimental_Icon as Icon, useRealtime, useRpc } from '@get-bb/plugin-sdk/app';
import { Chip, ChipDot, ChipValue, type ChipTone } from '@bb-plugins/chip';
import { registerThreadHeaderChip, type ThreadHeaderChipProps } from '@bb-plugins/chip/header';
import type { CacheReading, rpcContract } from './contracts.ts';
import { expiresAt, hitRatio, reportsWrites, type CacheState } from './src/cache.ts';
import { age, approxTokens, clock, countdown, gap, lifetime, missReason, percent, staleNote, tokens } from './src/format.ts';
import { CachePopover, coldStartLabel, warmth, type Warmth } from './popover.tsx';
import './app.css';

function describe(state: CacheState, view: Warmth, { now, stale, exact }: { now: number; stale: number | null; exact: boolean }) {
  const lines: string[] = [];
  // The accessible name leaves the age out and says "about", so it stays steady and reads aloud.
  if (stale !== null) lines.push(staleNote(stale, exact ? age(stale, now) : null));
  const about = exact ? '~' : 'about ';
  const expiry = expiresAt(state);
  const rebuild = approxTokens(state.last?.prompt ?? 0);
  if (expiry !== null && state.ttlMs !== null) lines.push(expiry > now
    ? `Cache expires in ${about}${(exact ? clock : countdown)(Math.min(expiry - now, state.ttlMs))} (${lifetime(state.ttlMs)} lifetime)`
    : expiry === state.invalidatedAt ? `Claude account switched; the next request rebuilds ${rebuild}`
    : `Cache expired ${about}${gap(now - expiry)} ago; the next request rebuilds ${rebuild}`);
  if (state.last) {
    const breakdown = reportsWrites(state)
      ? `read ${tokens(state.last.read)}, wrote ${tokens(state.last.write)} of ${tokens(state.last.prompt)}`
      : `read ${tokens(state.last.read)} of ${tokens(state.last.prompt)}`;
    if (view.coldStart) return [...lines, `${coldStartLabel} (${breakdown})`].join('\n');
    lines.push(`Last request: ${percent(view.ratio)} cached (${breakdown})`);
  }
  const thread = hitRatio(state.read, state.prompt);
  if (thread !== null) lines.push(`Thread: ${percent(thread)} cached`);
  if (state.lastMiss) lines.push(`${state.misses} miss${state.misses === 1 ? '' : 'es'}, ${approxTokens(state.missedTokens)} re-sent; `
    + `last ${approxTokens(state.lastMiss.tokens)}, ${missReason(state.lastMiss)}`);
  return lines.join('\n');
}

/** Waits before each retry of a failed `thread` call; after the last, the next `cache-changed` loads again. */
const RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 16_000];

function CacheChip({ threadId, isCompactViewport }: ThreadHeaderChipProps) {
  const rpc = useRpc<typeof rpcContract>();
  const [state, setState] = useState<CacheReading | null>(null);
  const [now, setNow] = useState(Date.now);
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  // When the newest call failed: the time of the last reply shown.
  const [unanswered, setUnanswered] = useState<number | null>(null);
  const updated = useRef(0);
  // Calls are numbered. A reply sets state only when its call is newer than the one on screen, so a slow
  // reply never overwrites a newer one, yet still lands when a newer call failed. A thread switch or unmount
  // moves both counters past every call made so far, so replies for the old thread are dropped. A failed call
  // keeps the last state on screen and, while it is the newest, tries again: each call follows a change on
  // the server, so the kept state is out of date until one succeeds, and the chip marks it stale meanwhile.
  const latest = useRef(0);
  const shown = useRef(0);
  // The newest call that failed: figures that land while a newer call is still pending are current, not stale.
  const failed = useRef(0);
  const retry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const load = useCallback(() => {
    clearTimeout(retry.current);
    const call = ++latest.current;
    const attempt = (failures: number) => rpc.call('thread', { threadId }).then(next => {
      if (call <= shown.current) return;
      const at = Date.now();
      shown.current = call; updated.current = at; setState(next);
      // An older reply that lands while the newest call has failed is still behind that call.
      setUnanswered(call !== latest.current && failed.current === latest.current ? at : null);
    }, () => {
      if (call !== latest.current) return;
      failed.current = call;
      setUnanswered(updated.current);
      if (failures < RETRY_DELAYS_MS.length) retry.current = setTimeout(() => attempt(failures + 1), RETRY_DELAYS_MS[failures]);
    });
    void attempt(0);
  }, [rpc, threadId]);
  useEffect(() => {
    setState(null); setTrigger(null); setUnanswered(null); load();
    return () => { clearTimeout(retry.current); shown.current = ++latest.current; };
  }, [load]);
  useRealtime('cache-changed', (payload: unknown) => {
    if ((payload as { threadId?: unknown } | null)?.threadId === threadId) load();
  });
  // How old the figures are when they may be out of date. A sync the server could not finish outranks a failed
  // call, because its reading was already old when it arrived.
  const stale = state?.stale ? state.updatedAt : unanswered;
  const expiry = state ? expiresAt(state) : null;
  // Once expired for at least a minute, the displayed age moves in whole minutes so 1 Hz ticking is unnecessary.
  const coldOverMinute = expiry !== null && now - expiry >= 60_000;
  const ticking = expiry !== null || stale !== null;
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), expiry === null || coldOverMinute ? 60_000 : 1000);
    return () => clearInterval(timer);
  }, [ticking, expiry, coldOverMinute]);
  const view = state && warmth(state, now);
  if (!state || !view) {
    // A chip hidden by compaction must not reopen its popover when the next request brings it back.
    if (trigger) setTrigger(null);
    return null;
  }
  const summary = describe(state, view, { now, stale, exact: true });
  const accessibleSummary = describe(state, view, { now, stale, exact: false });
  // Codex reports no lifetime, so its value is the hit rate; Claude's is the time left, never above the lifetime.
  const value = expiry === null || state.ttlMs === null ? view.coldStart ? 'cold start' : percent(view.ratio)
    : expiry <= now ? 'cold' : countdown(Math.min(expiry - now, state.ttlMs));
  // Keep the figure visible in collapsed headers when time is nearly out or hit rate is critical; cold keeps a neutral chip with its hollow ring.
  const { level, left } = view;
  const neutral = level === 'neutral';
  const chipTone: ChipTone | undefined = left === 0 || neutral || level === 'ok' ? undefined : level;
  const label = neutral ? `Prompt cache ${accessibleSummary}` : `Prompt cache ${value}. ${accessibleSummary}`;
  return <>
    <Chip className="cache-hits" icon={<Icon name="cache-hits/timer" />} tone={chipTone} expanded={trigger !== null} aria-label={label} title={summary}
      data-stale={stale !== null || undefined}
      onClick={event => {
        setTrigger(trigger ? null : event.currentTarget);
        // Retries stop after the last delay; opening the popover on stale figures tries once more.
        if (!trigger && stale !== null) load();
      }}>
      {(!isCompactViewport || chipTone === 'danger') && <ChipValue>{value}</ChipValue>}
      <ChipDot tone={neutral ? 'ok' : level} className={neutral ? 'ch-neutral' : left === 0 ? 'ch-cold' : undefined} />
    </Chip>
    {trigger && <CachePopover state={state} now={now} view={view} stale={stale} trigger={() => trigger} onClose={() => setTrigger(null)} />}
  </>;
}

export default definePluginApp(app => {
  registerThreadHeaderChip(app, { id: 'cache-hits', title: 'Prompt cache', component: CacheChip });
});
