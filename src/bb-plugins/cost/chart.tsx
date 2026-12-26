import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { DayCost, Unit } from './src/report.ts';
import { providers, type Provider } from './src/records.ts';
import { dayLabel, dayShort, niceTicks, percent, providerName, tokens, tokensShort, usd, usdShort } from './src/format.ts';

const plotHeight = 168;

const dayValue = (day: DayCost, unit: Unit) => unit === 'tokens' ? day.tokens : day.usd;
const daySplit = (day: DayCost, unit: Unit) => unit === 'tokens' ? day.tokensByProvider : day.byProvider;

const tooltipGap = 14;
const tooltipPad = 4;

/** Clamp a floating tooltip horizontally inside its plot container, flipping sides when preferred space runs out. */
export function clampTooltip(anchor: number, containerWidth: number, tooltipWidth: number, preferEnd: boolean): number {
  const right = anchor + tooltipGap;
  const left = anchor - tooltipGap - tooltipWidth;
  const maxLeft = Math.max(tooltipPad, containerWidth - tooltipWidth - tooltipPad);
  let chosen = preferEnd ? left : right;
  if (!preferEnd && right > maxLeft && left >= tooltipPad) chosen = left;
  else if (preferEnd && left < tooltipPad && right <= maxLeft) chosen = right;
  return Math.max(tooltipPad, Math.min(maxLeft, chosen));
}

const minAxisLabelGap = 104;

/** Step between x-axis labels so dates stay readable even with touch-enlarged type on 360px phones. */
export function xAxisStep(dayCount: number, plotWidth: number): number {
  const baseStep = dayCount > 45 ? 14 : dayCount > 10 ? 7 : 1;
  if (plotWidth <= 48 || dayCount <= 1) return baseStep;
  const dayWidth = (plotWidth - 48) / dayCount;
  const minStep = Math.ceil(minAxisLabelGap / dayWidth);
  if (minStep <= baseStep) return baseStep;
  return dayCount > 10 ? Math.ceil(minStep / 7) * 7 : minStep;
}

/** Whether day `index` of `dayCount` renders an x-axis label without colliding with its neighbours or Today. */
export function showXAxisLabel(index: number, dayCount: number, plotWidth: number): boolean {
  if (index === dayCount - 1) return true;
  const step = xAxisStep(dayCount, plotWidth);
  if (index % step !== 0) return false;
  if (plotWidth > 48) return (dayCount - 1 - index) * ((plotWidth - 48) / dayCount) >= minAxisLabelGap;
  return dayCount - index > step / 2;
}

/** Roving arrow/Home/End keyboard navigation for radiogroups and horizontal tablists. */
export function moveRoving<T>(
  event: KeyboardEvent<HTMLElement>,
  options: { values: readonly T[]; current: number; select: (value: T) => void; axes?: 'both' | 'horizontal' },
) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const { values, current, select, axes = 'both' } = options;
  const steps: Record<string, number> = axes === 'horizontal'
    ? { ArrowLeft: -1, ArrowRight: 1 }
    : { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 };
  const step = steps[event.key];
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? values.length - 1
    : step === undefined || current < 0 ? null : (current + step + values.length) % values.length;
  if (next === null || !values.length) return;
  event.preventDefault();
  select(values[next]!);
  (event.currentTarget.children[next] as HTMLElement | undefined)?.focus();
}

/**
 * Daily usage as columns stacked by provider, Claude Code at the base. One axis in dollars or tokens; a hover or focus
 * on a column shows its day and split. The Days table carries every value for readers who cannot use the chart.
 */
export function DailyChart({ days, today, unit, byProvider, total }: {
  days: readonly DayCost[]; today: string; unit: Unit;
  byProvider?: Partial<Record<Provider, number>>; total?: number;
}) {
  // The hovered or focused day, by date: a new period's columns never inherit another day's tooltip.
  const [active, setActive] = useState<string | null>(null);
  const plotRef = useRef<HTMLDivElement>(null);
  const [plotWidth, setPlotWidth] = useState(0);
  const tooltipId = useId();
  useLayoutEffect(() => {
    const element = plotRef.current;
    if (!element) return;
    setPlotWidth(element.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => setPlotWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const format = unit === 'tokens' ? tokens : usd;
  const formatTick = unit === 'tokens' ? tokensShort : usdShort;
  const ticks = niceTicks(Math.max(0, ...days.map(day => dayValue(day, unit))));
  const top = ticks[ticks.length - 1]!;
  const legendByProvider: Partial<Record<Provider, number>> = byProvider ?? Object.fromEntries(
    providers.map(provider => [provider, days.reduce((sum, day) => sum + (daySplit(day, unit)[provider] ?? 0), 0)]));
  const present = providers.filter(provider =>
    (legendByProvider[provider] ?? 0) > 0 || days.some(day => (daySplit(day, unit)[provider] ?? 0) > 0));
  const legendTotal = total ?? present.reduce((sum, provider) => sum + (legendByProvider[provider] ?? 0), 0);
  const activeIndex = active === null ? -1 : days.findIndex(day => day.day === active);
  // A day the new columns lack gets no blur or mouse leave, so drop it here; it would otherwise return with a later period.
  if (active !== null && activeIndex < 0) setActive(null);
  // One tab stop for the whole chart: the last focused day, else today. Arrow keys, Home and End move between days.
  const [stop, setStop] = useState<string | null>(null);
  const kept = stop === null ? -1 : days.findIndex(day => day.day === stop);
  const tabStop = kept >= 0 ? kept : days.length - 1;
  const move = (event: KeyboardEvent<HTMLOListElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'Escape') { setActive(null); return; }
    if (event.shiftKey) return;
    const columns = Array.from(event.currentTarget.children);
    const from = columns.indexOf(event.target as Element);
    const step = ({ ArrowLeft: -1, ArrowRight: 1 } as Record<string, number>)[event.key];
    const target = event.key === 'Home' ? 0 : event.key === 'End' ? days.length - 1
      : step === undefined || from < 0 ? null : Math.min(days.length - 1, Math.max(0, from + step));
    if (target === null) return;
    event.preventDefault();
    (columns[target] as HTMLElement | undefined)?.focus();
  };
  return <figure className="cost-chart" aria-label={`Daily ${unit === 'tokens' ? 'tokens' : 'cost'} over ${days.length} days, stacked by provider`}>
    <figcaption className="cost-legend">
      {present.map(provider => {
        const share = legendTotal > 0 ? (legendByProvider[provider] ?? 0) / legendTotal : 0;
        return <span key={provider} data-provider={provider}>
          {providerName[provider]}{legendTotal > 0 && <> <b>{percent(share)}</b></>}
        </span>;
      })}
    </figcaption>
    <div className="cost-plot" ref={plotRef} style={{ height: plotHeight }} onMouseLeave={() => setActive(null)}>
      <ol className="cost-grid" aria-hidden>
        {[...ticks].reverse().map(tick => <li key={tick}><span>{formatTick(tick)}</span></li>)}
      </ol>
      <ol className="cost-columns" data-dense={days.length > 45 || undefined} onKeyDown={move}>
        {days.map((day, index) => {
          const total = dayValue(day, unit);
          const split = daySplit(day, unit);
          const segments = present.map(provider => [provider, split[provider] ?? 0] as const).filter(([, value]) => value > 0);
          return <li key={day.day} data-today={day.day === today || undefined} data-active={activeIndex === index || undefined}
            tabIndex={index === tabStop ? 0 : -1} aria-label={`${dayLabel(day.day)}: ${format(total)}`}
            aria-describedby={activeIndex === index ? tooltipId : undefined}
            onMouseEnter={() => setActive(day.day)} onFocus={() => { setActive(day.day); setStop(day.day); }} onBlur={() => setActive(null)}>
            <span className="cost-stack" style={{ height: `${total ? total / top * 100 : 0}%` }}>
              {segments.map(([provider, value]) =>
                <i key={provider} data-provider={provider} style={{ flexGrow: value / total }} />)}
            </span>
          </li>;
        })}
      </ol>
      {activeIndex >= 0 && <Tooltip id={tooltipId} day={days[activeIndex]!} today={today} index={activeIndex} total={days.length} present={present} unit={unit} plotWidth={plotWidth} />}
    </div>
    <div className="cost-axis-x" aria-hidden>
      {days.map((day, index) => {
        const show = showXAxisLabel(index, days.length, plotWidth);
        return <span key={day.day}>{show ? (day.day === today ? 'Today' : dayShort(day.day)) : ''}</span>;
      })}
    </div>
  </figure>;
}

function Tooltip({ id, day, today, index, total, present, unit, plotWidth }: {
  id: string; day: DayCost; today: string; index: number; total: number; present: readonly Provider[]; unit: Unit; plotWidth: number;
}) {
  const tip = useRef<HTMLDivElement>(null);
  const [clamped, setClamped] = useState<number | null>(null);
  // The plot's columns start after the 48px axis gutter.
  const fraction = (index + 0.5) / total;
  const preferEnd = fraction >= 0.5;
  useLayoutEffect(() => {
    const node = tip.current;
    const width = plotWidth || node?.offsetParent?.clientWidth || 0;
    const tipWidth = node?.offsetWidth || 0;
    if (width <= 0 || tipWidth <= 0) { setClamped(null); return; }
    const anchor = 48 + (width - 48) * fraction;
    setClamped(clampTooltip(anchor, width, tipWidth, preferEnd));
  }, [fraction, preferEnd, plotWidth, day.day, unit]);
  const format = unit === 'tokens' ? tokens : usd;
  const split = daySplit(day, unit);
  return <div ref={tip} id={id} className="cost-tooltip" role="tooltip"
    style={clamped !== null ? { left: clamped } : { left: `calc(48px + (100% - 48px) * ${fraction})` }}
    data-edge={preferEnd ? 'end' : undefined} data-clamped={clamped !== null || undefined}>
    <strong>{day.day === today ? 'Today so far' : dayLabel(day.day)}</strong>
    <b>{format(dayValue(day, unit))}</b>
    {present.filter(provider => (split[provider] ?? 0) > 0).map(provider =>
      <span key={provider} data-provider={provider}>{providerName[provider]}<em>{format(split[provider]!)}</em></span>)}
  </div>;
}
