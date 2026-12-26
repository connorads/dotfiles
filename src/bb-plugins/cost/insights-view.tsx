import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { useBbNavigate, useRealtime, useRpc } from '@get-bb/plugin-sdk/app';
import type { rpcContract } from './contracts.ts';
import { clampTooltip, moveRoving } from './chart.tsx';
import { byLength, byProvider, histogram, pointValue, stats, type InsightPoint, type Metric } from './src/insights.ts';
import type { Unit } from './src/report.ts';
import { count, percent, providerName, tokens, tokensShort, usd, usdShort } from './src/format.ts';
import { providers } from './src/records.ts';
import { Retry } from './retry.tsx';

const metrics: { id: Metric; label: string }[] = [
  { id: 'requests', label: 'Requests' },
  { id: 'turns', label: 'Turns' },
  { id: 'peakContext', label: 'Peak context' },
];

/** Nearest scatter dot within `maxDist` pixels of a touch tap, so dense areas select the closest thread. */
export function nearestScatterPoint(
  dots: readonly { point: InsightPoint; x: number; y: number }[],
  tapX: number,
  tapY: number,
  maxDist = 28,
): InsightPoint | null {
  let best: InsightPoint | null = null;
  let bestSq = maxDist * maxDist;
  for (const dot of dots) {
    const dx = dot.x - tapX;
    const dy = dot.y - tapY;
    const distSq = dx * dx + dy * dy;
    if (distSq <= bestSq) {
      bestSq = distSq;
      best = dot.point;
    }
  }
  return best;
}

/** Thread-level analysis: how cost or tokens spread across threads, and how they grow with length. */
export function Insights({ days, grouped, unit }: { days: 7 | 30 | 90; grouped: boolean; unit: Unit }) {
  const rpc = useRpc<typeof rpcContract>();
  // Points with the window they cover, so another period's points never show under this one.
  const [loaded, setLoaded] = useState<{ key: string; points: InsightPoint[] } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [metric, setMetric] = useState<Metric>('requests');
  const key = `${days}:${grouped}`;
  const latest = useRef(0);
  const load = useCallback(() => {
    const request = ++latest.current;
    return rpc.call('insights', { days, group: grouped }).then(
      value => { if (request === latest.current) { setLoaded({ key, points: value.points }); setFailed(null); } return false; },
      () => { if (request !== latest.current) return false; setFailed(key); return true; });
  }, [rpc, days, grouped, key]);
  useEffect(() => { void load(); }, [load]);
  useRealtime('usage-changed', load);
  const points = loaded?.key === key ? loaded.points : null;
  // In Cost mode, exclude unpriced ($0) threads so averages and bins match the priced scatter.
  const activePoints = useMemo(
    () => points ? (unit === 'cost' ? points.filter(point => point.usd > 0) : points) : null,
    [points, unit]);
  const summary = useMemo(() => activePoints && stats(activePoints.map(point => pointValue(point, unit))), [activePoints, unit]);
  if (failed === key && !points) return <div className="cost-blank" role="alert">Insights could not load. <Retry onRetry={load} /></div>;
  if (!points || !activePoints || !summary) return <p className="cost-blank">Loading…</p>;
  if (!points.length) return <>
    {failed === key && <div className="cost-alert" role="alert"><span>Insights could not refresh.</span><Retry onRetry={load} /></div>}
    <p className="cost-blank">No BB threads used a model in this period.</p>
  </>;
  if (!activePoints.length) return <>
    {failed === key && <div className="cost-alert" role="alert"><span>Insights could not refresh.</span><Retry onRetry={load} /></div>}
    <p className="cost-blank">No priced BB threads in this period. Switch to Tokens to inspect them.</p>
  </>;
  const unpricedCount = points.length - activePoints.length;
  const metricIndex = metrics.findIndex(value => value.id === metric);
  const format = unit === 'tokens' ? tokens : usd;
  const floor = unit === 'tokens' ? 1 : 0.01;
  return <div className="cost-insights">
    {failed === key && <div className="cost-alert" role="alert"><span>Insights could not refresh.</span><Retry onRetry={load} /></div>}
    <dl className="cost-tiles cost-tiles-five">
      <div><dt>Median thread</dt><dd>{format(summary.median)}</dd></div>
      <div><dt>Mean thread</dt><dd>{format(summary.mean)}</dd><dd className="cost-sub">{(summary.mean / Math.max(summary.median, floor)).toFixed(1)}× the median</dd></div>
      <div><dt>90th percentile</dt><dd>{format(summary.p90)}</dd></div>
      <div><dt>Top 10% of threads</dt><dd>{percent(summary.topTenShare)}</dd><dd className="cost-sub">of thread {unit === 'tokens' ? 'tokens' : 'spend'}</dd></div>
      <div><dt>{grouped ? 'Thread groups' : 'Threads'}</dt><dd>{count(summary.count)}</dd><dd className="cost-sub">{unit === 'tokens' ? 'largest' : 'most costly'} {format(summary.max)}</dd></div>
    </dl>
    {unpricedCount > 0 && <p className="cost-note">
      {count(unpricedCount)} unpriced {grouped ? (unpricedCount === 1 ? 'thread group' : 'thread groups') : (unpricedCount === 1 ? 'thread' : 'threads')} excluded in Cost mode.
    </p>}

    <section className="cost-panel">
      <header>
        <h3>How thread {unit === 'tokens' ? 'tokens' : 'costs'} spread</h3>
      </header>
      <Histogram points={activePoints} unit={unit} />
    </section>

    <section className="cost-panel">
      <header>
        <h3>{unit === 'tokens' ? 'Tokens' : 'Cost'} against length</h3>
        <div className="cost-segmented" role="radiogroup" aria-label="Length measure"
          onKeyDown={event => moveRoving(event, { values: metrics.map(value => value.id), current: metricIndex, select: setMetric })}>
          {metrics.map(value => <button key={value.id} type="button" role="radio" aria-checked={metric === value.id}
            tabIndex={metric === value.id ? 0 : -1} onClick={() => setMetric(value.id)}>{value.label}</button>)}
        </div>
      </header>
      <p className="cost-note">Logarithmic axes.</p>
      <Scatter points={activePoints} metric={metric} unit={unit} />
      <LengthBands points={activePoints} metric={metric} unit={unit} />
    </section>

    <section className="cost-panel">
      <header><h3>By provider</h3><span className="cost-muted">{unit === 'tokens' ? 'Tokens' : 'Cost'} per {grouped ? 'thread group' : 'thread'}</span></header>
      <table className="cost-table">
        <thead><tr><th>Provider</th><th className="cost-num">Threads</th><th className="cost-num">Median</th><th className="cost-num cost-hide-narrow">Mean</th>
          <th className="cost-num cost-hide-narrow">90th pct</th><th className="cost-num">Total</th></tr></thead>
        <tbody>{byProvider(activePoints, unit).map(row => <tr key={row.provider} className="cost-row-static">
          <td><span className="cost-swatch" data-provider={row.provider}>{providerName[row.provider]}</span></td>
          <td className="cost-num cost-muted">{count(row.count)}</td><td className="cost-num">{format(row.median)}</td>
          <td className="cost-num cost-hide-narrow">{format(row.mean)}</td><td className="cost-num cost-hide-narrow">{format(row.p90)}</td>
          <td className="cost-num">{format(row.total)}</td>
        </tr>)}</tbody>
      </table>
    </section>
  </div>;
}

function Histogram({ points, unit }: { points: readonly InsightPoint[]; unit: Unit }) {
  const bins = histogram(points, unit);
  const max = Math.max(1, ...bins.map(bin => bin.count));
  const total = points.reduce((sum, point) => sum + pointValue(point, unit), 0);
  const format = unit === 'tokens' ? tokens : usd;
  return <ol className="cost-histogram">
    {bins.map(bin => <li key={bin.label} title={`${count(bin.count)} threads, ${format(bin.value)} together`}>
      <span className="cost-histogram-count">{count(bin.count)}</span>
      <span className="cost-histogram-bar"><i style={{ height: `${bin.count / max * 100}%` }} /></span>
      <span className="cost-histogram-label">{bin.label}</span>
      <span className="cost-histogram-share">{total ? percent(bin.value / total) : '0%'} of {unit === 'tokens' ? 'tokens' : 'spend'}</span>
    </li>)}
  </ol>;
}

/** Decade ticks on a log axis, from `lo` up to the first decade at or above `hi`, so every point sits inside. */
export function decades(lo: number, hi: number): number[] {
  const ticks = [10 ** Math.floor(Math.log10(lo))];
  while (ticks[ticks.length - 1]! < hi * 0.9999) ticks.push(ticks[ticks.length - 1]! * 10);
  return ticks.length > 1 ? ticks : [ticks[0]!, ticks[0]! * 10];
}

const scatterHeight = 300;
const pad = { left: 52, right: 12, top: 10, bottom: 26 };

function Scatter({ points, metric, unit }: { points: readonly InsightPoint[]; metric: Metric; unit: Unit }) {
  const navigate = useBbNavigate();
  const frame = useRef<HTMLDivElement>(null);
  const dotRefs = useRef(new Map<string, SVGGElement>());
  const lastPointerType = useRef('');
  const tipId = useId();
  const [width, setWidth] = useState(640);
  const [active, setActive] = useState<InsightPoint | null>(null);
  const [pinned, setPinned] = useState(false);
  const [stopId, setStopId] = useState<string | null>(null);
  useLayoutEffect(() => {
    const element = frame.current;
    if (!element) return;
    if (element.clientWidth > 0) setWidth(Math.max(280, element.clientWidth));
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(280, entry!.contentRect.width)));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const format = unit === 'tokens' ? tokens : usd;
  const formatShort = unit === 'tokens' ? tokensShort : usdShort;
  const xLo = metric === 'peakContext' ? 1000 : 1;
  const yLo = unit === 'tokens' ? 1000 : 0.01;
  const plotW = width - pad.left - pad.right;
  const plotH = scatterHeight - pad.top - pad.bottom;

  const derived = useMemo(() => {
    const shown = points.filter(point => point[metric] > 0 && pointValue(point, unit) > 0);
    const xs = shown.map(point => Math.max(xLo, point[metric]));
    const xTicks = decades(xLo, Math.max(xLo * 10, ...xs));
    const yTicks = decades(yLo, Math.max(yLo * 100, ...shown.map(point => pointValue(point, unit))));
    const x0 = Math.log10(xTicks[0]!);
    const x1 = Math.log10(xTicks[xTicks.length - 1]!);
    const y0 = Math.log10(yTicks[0]!);
    const y1 = Math.log10(yTicks[yTicks.length - 1]!);
    // Largest first, so small threads draw on top and stay hoverable.
    const ordered = [...shown].sort((a, b) => pointValue(b, unit) - pointValue(a, unit));
    // Keyboard traversal follows the x-axis from shortest to longest thread.
    const xOrdered = [...shown].sort((a, b) => a[metric] - b[metric] || pointValue(a, unit) - pointValue(b, unit));
    const presentProviders = providers.filter(provider => shown.some(point => point.provider === provider));
    return { shown, xTicks, yTicks, x0, x1, y0, y1, ordered, xOrdered, presentProviders };
  }, [points, metric, unit, xLo, yLo]);

  const { shown, xTicks, yTicks, x0, x1, y0, y1, ordered, xOrdered, presentProviders } = derived;
  const x = useCallback((value: number) => pad.left + (Math.log10(Math.max(xLo, value)) - x0) / (x1 - x0) * plotW, [xLo, x0, x1, plotW]);
  const y = useCallback((value: number) => pad.top + plotH - (Math.log10(Math.max(yLo, value)) - y0) / (y1 - y0) * plotH, [yLo, y0, y1, plotH]);
  const dotCoords = useMemo(
    () => ordered.map(point => ({ point, x: x(point[metric]), y: y(pointValue(point, unit)) })),
    [ordered, metric, unit, x, y]);
  const xLabel = (value: number) => metric === 'peakContext' ? tokens(value) : count(value);
  const tabStopId = stopId && xOrdered.some(point => point.threadId === stopId) ? stopId : xOrdered[0]?.threadId ?? null;
  if (active && !shown.includes(active)) { setActive(null); if (pinned) setPinned(false); }

  const onSvgPointerDown = (event: PointerEvent<SVGSVGElement>) => {
    const coarse = event.pointerType === 'touch'
      || (!event.pointerType && typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches);
    lastPointerType.current = coarse ? 'touch' : event.pointerType || 'mouse';
    if (!coarse) {
      if (pinned) setPinned(false);
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const nearest = nearestScatterPoint(dotCoords, event.clientX - rect.left, event.clientY - rect.top);
    setActive(nearest);
    setPinned(nearest !== null);
  };

  const onDotKey = (event: KeyboardEvent<SVGGElement>, point: InsightPoint) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      navigate.toThread(point.threadId);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      setActive(null);
      setPinned(false);
      return;
    }
    if (event.shiftKey) return;
    const from = xOrdered.findIndex(item => item.threadId === point.threadId);
    const step = ({ ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 } as Record<string, number>)[event.key];
    const target = event.key === 'Home' ? 0 : event.key === 'End' ? xOrdered.length - 1
      : step === undefined || from < 0 ? null : Math.min(xOrdered.length - 1, Math.max(0, from + step));
    if (target === null) return;
    event.preventDefault();
    const next = xOrdered[target];
    if (next) dotRefs.current.get(next.threadId)?.focus();
  };
  return <div className="cost-scatter" ref={frame}>
    <svg width={width} height={scatterHeight} role="group"
      aria-label={`${unit === 'tokens' ? 'Tokens' : 'Cost'} against ${metric} for ${shown.length} threads`}
      onPointerDown={onSvgPointerDown}>
      {yTicks.map(tick => <g key={`y${tick}`} className="cost-tick" aria-hidden="true">
        <line x1={pad.left} x2={width - pad.right} y1={y(tick)} y2={y(tick)} />
        <text x={pad.left - 8} y={y(tick)} dy="0.32em" textAnchor="end">{formatShort(tick)}</text>
      </g>)}
      {xTicks.map(tick => <g key={`x${tick}`} className="cost-tick" aria-hidden="true">
        <line x1={x(tick)} x2={x(tick)} y1={pad.top} y2={pad.top + plotH} />
        <text x={x(tick)} y={scatterHeight - 8} textAnchor="middle">{xLabel(tick)}</text>
      </g>)}
      {dotCoords.map(({ point, x: cx, y: cy }) => {
        const isActive = active === point;
        const label = `${point.title}: ${format(pointValue(point, unit))}, ${count(point.requests)} ${point.requests === 1 ? 'request' : 'requests'}, ${count(point.turns)} ${point.turns === 1 ? 'turn' : 'turns'}, peak context ${tokens(point.peakContext)}`;
        return <g key={point.threadId} ref={node => { if (node) dotRefs.current.set(point.threadId, node); else dotRefs.current.delete(point.threadId); }}
          className="cost-dot-group" role="button" tabIndex={point.threadId === tabStopId ? 0 : -1}
          aria-label={label} aria-describedby={isActive && !pinned ? tipId : undefined}
          onMouseEnter={() => { if (!pinned) setActive(point); }}
          onMouseLeave={() => { if (!pinned) setActive(null); }}
          onFocus={() => { setPinned(false); setActive(point); setStopId(point.threadId); }}
          onBlur={() => { if (!pinned) setActive(null); }}
          onClick={() => { if (lastPointerType.current === 'touch') return; navigate.toThread(point.threadId); }}
          onKeyDown={event => onDotKey(event, point)}>
          <circle className="cost-dot-hit" cx={cx} cy={cy} r={10} />
          <circle className="cost-dot" data-provider={point.provider} data-active={isActive || undefined}
            cx={cx} cy={cy} r={isActive ? 6 : 4} />
        </g>;
      })}
    </svg>
    <div className="cost-scatter-legend">
      {presentProviders.map(provider => <span key={provider} data-provider={provider}>{providerName[provider]}</span>)}
    </div>
    {active && <ScatterTooltip id={tipId} active={active} anchorX={x(active[metric])} anchorY={y(pointValue(active, unit))}
      width={width} unit={unit} interactive={pinned} onOpen={() => navigate.toThread(active.threadId)} />}
  </div>;
}

function ScatterTooltip({ id, active, anchorX, anchorY, width, unit, interactive, onOpen }: {
  id: string; active: InsightPoint; anchorX: number; anchorY: number; width: number; unit: Unit; interactive: boolean; onOpen: () => void;
}) {
  const tip = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const preferEnd = anchorX >= width * 0.5;
  useLayoutEffect(() => {
    const node = tip.current;
    const tipWidth = node?.offsetWidth || 0;
    const tipHeight = node?.offsetHeight || 0;
    if (width <= 0 || tipWidth <= 0) { setPos(null); return; }
    const left = clampTooltip(anchorX, width, tipWidth, preferEnd);
    const maxTop = Math.max(4, scatterHeight - tipHeight - 4);
    const top = Math.max(4, Math.min(maxTop, anchorY - tipHeight / 2));
    setPos({ left, top });
  }, [anchorX, anchorY, width, preferEnd, active.threadId, unit, interactive]);
  const format = unit === 'tokens' ? tokens : usd;
  return <div ref={tip} id={id} className="cost-tooltip cost-scatter-tip"
    role={interactive ? 'group' : 'tooltip'} aria-label={interactive ? active.title : undefined}
    style={pos ? { left: pos.left, top: pos.top } : { left: anchorX, top: anchorY }}
    data-edge={preferEnd ? 'end' : undefined} data-clamped={pos !== null || undefined}
    data-interactive={interactive || undefined}>
    <strong>{active.title}</strong>
    <b>{format(pointValue(active, unit))}</b>
    <span data-provider={active.provider}>{providerName[active.provider]}<em>{count(active.requests)} {active.requests === 1 ? 'request' : 'requests'}</em></span>
    <span className="cost-plain">Turns<em>{count(active.turns)}</em></span>
    <span className="cost-plain">Peak context<em>{tokens(active.peakContext)}</em></span>
    {active.subThreads > 0 && <span className="cost-plain">Sub-threads<em>{active.subThreads}</em></span>}
    {interactive && <button type="button" className="cost-tip-open" onClick={onOpen}>Open thread</button>}
  </div>;
}

function LengthBands({ points, metric, unit }: { points: readonly InsightPoint[]; metric: Metric; unit: Unit }) {
  const bands = byLength(points, metric, unit).filter(band => band.count > 0);
  const max = Math.max(unit === 'tokens' ? 1 : 0.01, ...bands.map(band => band.median));
  const label = metrics.find(value => value.id === metric)!.label;
  const format = unit === 'tokens' ? tokens : usd;
  return <table className="cost-table cost-bands">
    <thead><tr><th>{label}</th><th className="cost-num">Threads</th><th>Median {unit === 'tokens' ? 'tokens' : 'cost'}</th><th className="cost-num">Per request</th></tr></thead>
    <tbody>{bands.map(band => <tr key={band.label} className="cost-row-static">
      <td>{band.label}</td>
      <td className="cost-num cost-muted">{count(band.count)}</td>
      <td><span className="cost-band"><span className="bbp-meter cost-share" data-size="sm" aria-hidden="true"><i style={{ width: `${Math.max(1.5, band.median / max * 100)}%` }} /></span>{format(band.median)}</span></td>
      <td className="cost-num">{format(band.perRequest)}</td>
    </tr>)}</tbody>
  </table>;
}
