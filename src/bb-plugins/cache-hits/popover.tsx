import { Fragment, memo, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { ChipPopover } from '@bb-plugins/chip';
import type { DotTone } from '@bb-plugins/chip';
import { expiresAt, hitRatio, missCauses, prefixStats, reportsWrites, type CacheState, type HistoryEntry } from './src/cache.ts';
import { age, approxTokens, causeLabels, clock, gap, lifetime, missReason, percent, timeOfDay, tokens, writeMultiplier } from './src/format.ts';

export type Warmth = {
  /** Share of the lifetime left, or null when the provider reports none (Codex, Pi). */
  left: number | null;
  /** Last request hit rate. */
  ratio: number;
  coldStart: boolean;
  level: DotTone | 'neutral';
};

export const coldStartLabel = 'cold start · 0% cached';

export function warmth(state: CacheState, now: number): Warmth | null {
  if (!state.last) return null;
  const ratio = hitRatio(state.last.read, state.last.prompt);
  if (ratio === null) return null;
  const expiry = expiresAt(state);
  // The dot shows cache warmth when the provider reports a lifetime, otherwise the last hit rate.
  // Clock skew can stamp the last request a few seconds ahead of this machine, so the share is capped at 1.
  const left = expiry === null || state.ttlMs === null ? null : Math.min(1, Math.max(0, (expiry - now) / state.ttlMs));
  const coldStart = state.last.read === 0 && state.prompt === state.last.prompt && state.history.length <= 1 &&
    !state.history[0]?.afterReset && state.invalidatedAt === null && left !== 0;
  const [fraction, ok, warn] = left === null ? [ratio, 0.8, 0.5] : [left, 0.5, 0.2];
  const level = left === null && coldStart ? 'neutral' : fraction > ok ? 'ok' : fraction > warn ? 'warn' : 'danger';
  return { left, ratio, level, coldStart };
}

function Status({ state, now, view, stale }: { state: CacheState; now: number; view: Warmth; stale: boolean }) {
  const expiry = expiresAt(state);
  const rebuild = state.last?.prompt ?? 0;
  if (view.coldStart && view.left === null) return <header className="ch-status" data-level="neutral" data-stale={stale || undefined}>
    <div className="ch-headline"><strong>{coldStartLabel}</strong></div>
    <p className="ch-note">{tokens(rebuild)} prompt tokens</p>
  </header>;
  if (view.left === null || expiry === null || state.ttlMs === null) return <header className="ch-status" data-level={view.level} data-stale={stale || undefined}>
    <div className="ch-headline"><strong>{percent(view.ratio)}</strong>
      <span>of the last request came from cache</span></div>
  </header>;
  const ttl = lifetime(state.ttlMs);
  const multiplier = `${writeMultiplier(state.ttlMs)}×`;
  if (view.left <= 0) return <header className="ch-status" data-level="danger" data-stale={stale || undefined}>
    <div className="ch-headline"><strong>Cold</strong>
      <span>{expiry === state.invalidatedAt ? 'Claude account switched' : `expired ~${gap(now - expiry)} ago`}</span></div>
    <Meter fraction={0} tone="danger" stale={stale} label="Cache lifetime left" valueText="Cold" />
    <p className="ch-note">The next request rewrites <span className="ch-chunk"><b>{approxTokens(rebuild)}</b> tokens</span> at <span className="ch-chunk">{multiplier} input.</span></p>
  </header>;
  const remaining = clock(Math.min(expiry - now, state.ttlMs));
  return <header className="ch-status" data-level={view.level} data-stale={stale || undefined}>
    {/* Time left never shows above the lifetime, as in `warmth`. */}
    <div className="ch-headline"><strong>{remaining}</strong>
      <span>left of {ttl} (est.) · <span className="ch-chunk">cold at ~{timeOfDay(expiry)}</span></span></div>
    <Meter fraction={view.left} tone={view.level} stale={stale} label="Cache lifetime left" valueText={`about ${remaining} left of ${ttl}`} />
    <p className="ch-note">If it goes cold, <span className="ch-chunk"><b>{approxTokens(rebuild)}</b> tokens</span> rewrite at <span className="ch-chunk">{multiplier} input.</span></p>
  </header>;
}

function Meter({ fraction, tone, stale, label, valueText }: {
  fraction: number; tone: Warmth['level']; stale: boolean; label: string; valueText: string;
}) {
  const pct = Math.round(fraction * 100);
  return <span className="bbp-meter ch-meter" data-size="sm" data-tone={tone} data-stale={stale || undefined}
    role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-valuetext={valueText} aria-label={label}>
    <i style={{ width: `${pct}%` }} />
  </span>;
}

const Summary = memo(function Summary({ state }: { state: CacheState }) {
  const thread = hitRatio(state.read, state.prompt);
  if (thread === null && state.misses === 0) return null;
  return <p className="ch-summary">
    {thread !== null && <><span className="ch-chunk"><b>{percent(thread)}</b> cached</span> across the thread</>}
    {thread !== null && state.misses > 0 && ' · '}
    {state.misses > 0 && <><span className="ch-chunk"><b>{state.misses}</b> miss{state.misses === 1 ? '' : 'es'},</span> <span className="ch-chunk">{approxTokens(state.missedTokens)} re-sent</span></>}
  </p>;
});

function describeEntry(entry: HistoryEntry, showWrites: boolean) {
  const parts = [`${timeOfDay(entry.at)} · ${tokens(entry.prompt)} prompt`, `read ${tokens(entry.read)}`];
  if (showWrites) parts.push(`wrote ${tokens(entry.write)}`);
  if (entry.miss) parts.push(`miss: ${approxTokens(entry.miss.tokens)} re-sent, ${missReason(entry.miss)}`);
  if (entry.afterReset) parts.push('after compaction');
  return parts.join('\n');
}

function RequestDetail({ entry, showWrites }: { entry: HistoryEntry; showWrites: boolean }) {
  const chunks = [
    `${percent(hitRatio(entry.read, entry.prompt) ?? 0)} cached`,
    `${tokens(entry.prompt)} prompt`,
    `read ${tokens(entry.read)}`,
  ];
  if (showWrites) chunks.push(`wrote ${tokens(entry.write)}`);
  const extras: string[] = [];
  if (entry.miss) extras.push(`miss: ${approxTokens(entry.miss.tokens)} re-sent, ${missReason(entry.miss)}`);
  if (entry.afterReset) extras.push('after compaction');
  return <>
    {chunks.map((chunk, index) => <Fragment key={chunk}>
      {index > 0 && ' · '}
      <span className="ch-chunk">{chunk}</span>
    </Fragment>)}
    {extras.map(extra => <Fragment key={extra}>{' · '}{extra}</Fragment>)}
  </>;
}

/** Matches `.ch-bars { height: 72px }`. */
const BAR_HEIGHT_PX = 72;
/** An uncached slice needs ~3 px to show its inner fill inside a 1 px inset border. */
const MIN_REST_PX = 3;
const isVisibleRest = (rest: number, max: number) => rest * BAR_HEIGHT_PX >= max * MIN_REST_PX;

/** Splits a request into re-sent miss tokens, new cache writes above the miss, and uncached input. */
function split(entry: HistoryEntry) {
  const uncached = Math.max(0, entry.prompt - entry.read);
  const miss = entry.miss ? Math.min(entry.miss.tokens, uncached) : 0;
  const write = Math.max(0, entry.write - miss);
  const rest = Math.max(0, uncached - miss - write);
  return { miss, write, rest };
}

/** Stable key per entry across 48-request shifts, disambiguating identical timestamps. */
function entryKeys(history: HistoryEntry[]) {
  const seen = new Map<number, number>();
  return history.map(entry => {
    const count = seen.get(entry.at) ?? 0;
    seen.set(entry.at, count + 1);
    return `${entry.at}:${count}`;
  });
}

function PrefixSummary({ history }: { history: HistoryEntry[] }) {
  const { streak, longest, unit, causes } = prefixStats(history);
  const breakdown = missCauses.filter(cause => causes[cause])
    .sort((a, b) => (causes[b] ?? 0) - (causes[a] ?? 0))
    .map(cause => `${causes[cause]} ${causeLabels[cause]}`);
  const quantity = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
  return <div className="ch-summary">
    <span className="ch-chunk">Hit streak <b>{quantity(streak, 'request')}</b></span>
    {longest > 0 && <>{' · '}Longest stable prefix <b className="ch-chunk">{quantity(longest, unit)}</b></>}
    {breakdown.length > 0 && <div>Misses · {breakdown.join(' · ')}</div>}
  </div>;
}

/** One column per request: cached reads at the base, re-sent miss tokens, new writes, and visible uncached input above. */
const Chart = memo(function Chart({ history, showWrites }: { history: HistoryEntry[]; showWrites: boolean }) {
  // The chosen request by its time, not its place: at the 48-request cap each new request shifts every index.
  const [selected, setSelected] = useState<string | null>(null);
  if (history.length === 0) return <p className="ch-empty">The chart fills in as this thread sends requests.</p>;
  if (history.length === 1) return null;
  const keys = entryKeys(history);
  const found = selected === null ? -1 : keys.indexOf(selected);
  const selectedIndex = found === -1 ? history.length - 1 : found;
  const selectedEntry = history[selectedIndex]!;
  const showSelection = selectedIndex !== history.length - 1;
  const max = Math.max(1, ...history.map(entry => entry.prompt));
  // The legend names only the parts some bar draws: Codex never writes, and sub-3 px uncached slivers are omitted.
  const parts = history.map(entry => ({ entry, ...split(entry) }));
  const resets = history.filter(entry => entry.afterReset).length;
  const hasExtraDetail = history.some(entry => entry.miss !== null || entry.afterReset);
  const legend = [
    ['read', 'cached', parts.some(({ entry }) => entry.read > 0)],
    ['write', 'written', parts.some(({ write }) => write > 0)],
    ['miss', 're-sent', parts.some(({ miss }) => miss > 0)],
    ['rest', 'uncached', parts.some(({ rest }) => isVisibleRest(rest, max))],
    ['reset', 'compaction', resets > 0],
  ] as const;
  const span = history.length * 16 - 2 + resets * 4;
  const pickNearestBar = (event: MouseEvent<HTMLOListElement>) => {
    const list = event.currentTarget;
    if (event.target !== list) return;
    let nearest = -1;
    let best = Infinity;
    for (let i = 0; i < list.children.length; i++) {
      const rect = list.children[i]!.getBoundingClientRect();
      const distance = Math.abs(event.clientX - (rect.left + rect.width / 2));
      if (distance < best) { best = distance; nearest = i; }
    }
    if (nearest !== -1) setSelected(nearest === history.length - 1 ? null : keys[nearest] ?? null);
  };
  return <figure className="ch-chart">
    <figcaption>
      <span>Last {history.length} requests</span>
      <span className="ch-legend" aria-hidden="true">
        {legend.filter(([, , shown]) => shown).map(([part, label]) => <span key={part} data-part={part}>{label}</span>)}
      </span>
    </figcaption>
    <PrefixSummary history={history} />
    <div className="ch-track" style={{ maxWidth: span }}>
      <div className="ch-plot">
        <span className="ch-axis-y" aria-hidden="true">{tokens(max)}</span>
        <ol className="ch-bars" aria-label="Prompt tokens per request" onClick={pickNearestBar}>
          {parts.map(({ entry, miss, write, rest }, index) => {
            const height = (value: number) => `${(value / max) * 100}%`;
            const key = keys[index]!;
            const description = describeEntry(entry, showWrites);
            return <li key={key} title={description} aria-label={description}
              data-miss={entry.miss ? entry.miss.cause : undefined} data-reset={entry.afterReset || undefined}
              data-selected={(showSelection && index === selectedIndex) || undefined}
              onClick={() => setSelected(index === history.length - 1 ? null : key)}>
              {isVisibleRest(rest, max) && <i data-part="rest" style={{ height: height(rest) }} />}
              {write > 0 && <i data-part="write" style={{ height: height(write) }} />}
              {miss > 0 && <i data-part="miss" style={{ height: height(miss) }} />}
              {entry.read > 0 && <i data-part="read" style={{ height: height(entry.read) }} />}
            </li>;
          })}
        </ol>
      </div>
    </div>
    <div className="ch-request">
      <select className="ch-request-select" aria-label="Request details" value={selectedIndex}
        onChange={event => {
          const index = Number(event.target.value);
          setSelected(index === history.length - 1 ? null : keys[index] ?? null);
        }}>
        {history.map((entry, index) => {
          const fromLatest = history.length - 1 - index;
          return <option key={keys[index]!} value={index}>
            {fromLatest === 0 ? 'Latest' : `${fromLatest} earlier`} · {timeOfDay(entry.at)}
          </option>;
        })}
      </select>
      <p className="ch-request-detail" role="status" data-multiline={hasExtraDetail || undefined}>
        <RequestDetail entry={selectedEntry} showWrites={showWrites} />
      </p>
    </div>
  </figure>;
});

const Misses = memo(function Misses({ history }: { history: HistoryEntry[] }) {
  const misses = history.filter(entry => entry.miss).reverse().slice(0, 4);
  if (misses.length === 0) return null;
  return <section className="ch-misses" aria-label="Recent misses">
    <h3>Recent misses</h3>
    <ul>{misses.map((entry, index) => <li key={`${entry.at}-${index}`}>
      <span className="ch-time">{timeOfDay(entry.at)}</span>
      <b>{approxTokens(entry.miss!.tokens)}</b>
      <span>{missReason(entry.miss!)}</span>
    </li>)}</ul>
  </section>;
});

/** The age sits outside the accessible text, so its minute ticks do not repeat the alert. */
function StaleNote({ since, now }: { since: number; now: number }) {
  const old = age(since, now);
  return <p className="ch-stale-note" role="alert">
    Not updated since {timeOfDay(since)}{old && <span aria-hidden="true"> · {old}</span>}: the last refresh failed
  </p>;
}

export function CachePopover({ state, now, view, stale, trigger, onClose }: {
  state: CacheState; now: number; view: Warmth; stale: number | null; trigger: () => HTMLElement | null; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  // Focus the scrollable panel itself so keyboard users can scroll when the popover is taller than the window and start at the lead.
  useLayoutEffect(() => {
    const panel = dialog.current?.querySelector<HTMLElement>('.ch-panel');
    if (panel) {
      panel.tabIndex = 0;
      panel.focus({ preventScroll: true });
    } else {
      dialog.current?.focus({ preventScroll: true });
    }
  }, []);
  const showWrites = reportsWrites(state);
  return <ChipPopover ref={dialog} aria-label="Prompt cache" panelClassName="ch-panel" trigger={trigger} anchor={null} width={380} onClose={onClose}>
    {stale !== null && <StaleNote since={stale} now={now} />}
    <Status state={state} now={now} view={view} stale={stale !== null} />
    {view.coldStart
      ? view.left !== null && <p className="ch-summary">{coldStartLabel}</p>
      : <Summary state={state} />}
    <Chart history={state.history} showWrites={showWrites} />
    <Misses history={state.history} />
  </ChipPopover>;
}
