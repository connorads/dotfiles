import { useId, useState, type HTMLAttributes, type KeyboardEvent, type ReactNode } from 'react';
import type { Focus } from './focus';
import { formatShare, formatTokens, plural } from './format';
import type { Step } from './steps';
import { bucketInfo, type SegmentId } from './taxonomy';
import { addedBins, addedScale, cacheBars, chartSize, totalChart, type CacheChart } from './temporal';
import type { ThresholdMark } from './thresholds';
import { colour, covers } from './ui';

export type StripMode = 'added' | 'total' | 'cache';
export const noCache = 'This provider reports no cache counters.';
const titles: Record<StripMode, string> = { added: 'Added per request', total: 'Prompt size', cache: 'Read from cache' };
const breakLabels = { compaction: 'compacted', clear: 'cleared', model: 'model switched' } as const;
const barHeight = 40;
const barPitch = 4;

interface StripProps { steps: readonly Step[]; mode: StripMode; onMode: (mode: StripMode) => void; marks: readonly ThresholdMark[]; width: number; focus: Focus; folded: readonly SegmentId[]; note: string | null; error: string | null; onRetry?: () => void }
export function TemporalStrip({ steps, mode, onMode, marks, width, focus, folded, note, error, onRetry }: StripProps) {
  const failure = error && <p className="cx-notice" role="status">{error} {onRetry && <button type="button" className="cx-retry" onClick={onRetry}>Try again</button>}</p>;
  if (!steps.length) return failure ? <section className="cx-section" aria-label="Requests over time">{failure}</section> : null;
  const cache = cacheBars(steps);
  const shown = mode === 'cache' && !cache ? 'added' : mode;
  // One bar per request while each keeps a few pixels. `perBar` is the most requests any bar then holds.
  const maxBars = Math.max(24, Math.floor(width / barPitch));
  const perBar = Math.ceil(steps.length / Math.min(maxBars, steps.length));
  const chart = shown === 'total' ? <Total steps={steps} marks={marks} /> : shown === 'cache' && cache ? <Cache chart={cache} /> : <Added steps={steps} maxBars={maxBars} focus={focus} folded={folded} />;
  return <section className="cx-section" aria-label="Requests over time">
    <header><h3>{titles[shown]}</h3><div className="cx-modes" role="group" aria-label="Chart">
      {(['added', 'total', 'cache'] as const).map(id => <button key={id} type="button" aria-pressed={shown === id} disabled={id === 'cache' && !cache} title={id === 'cache' && !cache ? noCache : undefined}
        onClick={() => onMode(id)}>{id === 'added' ? 'Added' : id === 'total' ? 'Total' : 'Cache'}</button>)}
    </div></header>
    <div className="cx-time">{chart}</div>
    {failure}
    {(note || (shown === 'added' && perBar > 1)) && <p className="cx-line">{[shown === 'added' && perBar > 1 && `Each bar shows the largest of up to ${perBar} requests.`, note].filter(Boolean).join(' ')}</p>}
  </section>;
}
const Axis = ({ left, middle, right }: { left: ReactNode; middle: ReactNode; right: ReactNode }) => <div className="cx-axis"><span>{left}</span><span>{middle}</span><span>{right}</span></div>;

interface Bar { id: number; detail: string; mark: ReactNode; attributes?: HTMLAttributes<HTMLElement> & DataAttributes }
type DataAttributes = { [name: `data-${string}`]: string | boolean | undefined };
interface BarsProps { label: string; bars: readonly Bar[]; peak?: boolean; axis: ReactNode; onChoose?: (position: number) => void }
/** Bars in a row that the arrow keys walk through. The line below then says what the title of a bar tells the pointer. */
function Bars({ label, bars, peak, axis, onChoose }: BarsProps) {
  const id = useId();
  const [at, setAt] = useState<number | null>(null);
  const last = bars.length - 1;
  const current = at === null ? null : Math.min(at, last);
  const onKeyDown = (event: KeyboardEvent) => {
    const from = current ?? last;
    const target = { ArrowLeft: from - 1, ArrowRight: from + 1, Home: 0, End: last }[event.key];
    if (target !== undefined) setAt(Math.min(last, Math.max(0, target)));
    else if ((event.key === 'Enter' || event.key === ' ') && onChoose) onChoose(from);
    else return;
    event.preventDefault();
  };
  return <>
    <div className="cx-plot" data-peak={peak ? '' : undefined} data-dense={bars.length > 48 ? 'most' : bars.length > 14 || undefined} role="listbox" aria-orientation="horizontal" aria-label={label} tabIndex={0}
      aria-activedescendant={current === null ? undefined : `${id}-${bars[current].id}`} onKeyDown={onKeyDown} onFocus={() => setAt(value => value ?? last)} onBlur={() => setAt(null)}>
      {bars.map(({ id: key, detail, mark, attributes }, position) => <span key={key} id={`${id}-${key}`} role="option" aria-selected={position === current} aria-label={detail} title={detail} className="cx-bar"
        onPointerDown={() => setAt(position)} {...attributes}>{mark}</span>)}
    </div>
    {current === null ? axis : <div className="cx-detail" aria-hidden="true">{bars[current].detail}</div>}
  </>;
}

function Added({ steps, maxBars, focus, folded }: { steps: readonly Step[]; maxBars: number; focus: Focus; folded: readonly SegmentId[] }) {
  const bins = addedBins(steps, maxBars);
  const scale = addedScale(bins);
  // Without categories a highlight elsewhere says nothing about these bars, so they stay as they are.
  const categorised = bins.some(bin => bin.bucket);
  const [first, last] = [steps[0], steps[steps.length - 1]];
  return <Bars peak label={`Tokens added over ${plural(steps.length, 'request')}. ${scale.clipped ? `The first added ${formatTokens(first.added)}, more than the chart's scale. The largest increase after it is` : 'The largest increase is'} ${formatTokens(scale.tokens)}.`}
    onChoose={position => { const { bucket } = bins[position]; if (bucket) focus.bind(bucket).onClick(); }}
    axis={<Axis left={`#${first.index} · +${formatTokens(first.added)}${scale.clipped ? ', off scale' : ''}`} middle={`${scale.clipped ? `Peak after #${first.index}` : 'Peak'} · +${formatTokens(scale.tokens)}`} right={steps.length > 1 && `#${last.index} · +${formatTokens(last.added)}`} />}
    bars={bins.map(({ tokens, largest, first, last, bucket, buckets, boundary }, index) => {
      const lit = [...buckets].some(id => covers(focus.active, id, folded));
      const range = first === last ? `Request ${first}` : `Requests ${first} to ${last}`;
      const what = bucket ? ` · mostly ${bucketInfo[bucket].label.toLowerCase()}` : first === 1 ? ' · includes the setup prompt' : '';
      return { id: first, detail: `${range} · +${formatTokens(tokens)}${first === last ? '' : ` in total, largest +${formatTokens(largest)}`}${what}${boundary ? ` · ${breakLabels[boundary]}` : ''}`,
        attributes: { 'data-single': bins.length === 1 || undefined, 'data-boundary': boundary ?? undefined, ...bucket ? focus.bind(bucket) : {} },
        mark: <i data-zero={tokens <= 0 || undefined} data-focus={lit || undefined} data-dim={(categorised && focus.active !== null && !lit) || undefined} data-top={index === scale.bin || undefined} data-clipped={(scale.clipped && index === 0) || undefined}
          style={tokens > 0 ? { height: Math.min(barHeight, Math.max(3, Math.round(largest / scale.tokens * barHeight))), backgroundColor: bucket ? colour(bucket, 'mark') : undefined } : undefined} /> };
    })} />;
}

function Total({ steps, marks }: { steps: readonly Step[]; marks: readonly ThresholdMark[] }) {
  const { lines, breaks, ceilings, baseline } = totalChart(steps, marks);
  const [first, last] = [steps[0], steps[steps.length - 1]];
  const end = lines[lines.length - 1].at(-1);
  const point = ({ x, y }: { x: number; y: number }) => `${x.toFixed(1)},${y.toFixed(1)}`;
  const breakText = [...new Set(breaks.map(value => value.reason))].map(reason => `${breaks.filter(value => value.reason === reason).length} × ${breakLabels[reason]}`).join(', ');
  return <>
    <div className="cx-plot" data-line="">
      <svg viewBox={`0 0 ${chartSize.width} ${chartSize.height}`} preserveAspectRatio="none" role="img" aria-label={`Prompt size from ${formatTokens(first.prompt)} to ${formatTokens(last.prompt)} tokens${breakText ? `, ${breakText}` : ''}`}>
        {ceilings.map(({ kind, y }) => <line key={kind} className="cx-ceiling" data-kind={kind} x1="2" x2="475" y1={y} y2={y} />)}
        {lines.map((points, index) => points.length > 1 && <g key={index}>
          <polygon className="cx-area" points={`${points[0].x.toFixed(1)},${baseline} ${points.map(point).join(' ')} ${points[points.length - 1].x.toFixed(1)},${baseline}`} />
          <polyline className="cx-curve" points={points.map(point).join(' ')} />
        </g>)}
        {breaks.map(({ x, reason }) => <line key={x} className="cx-break" data-reason={reason} x1={x} x2={x} y1="4" y2={baseline}><title>{breakLabels[reason]}</title></line>)}
      </svg>
      {/* Outside the stretched SVG, so a dot stays round at any panel width. */}
      {lines.filter(points => points.length === 1).map(([only]) => <i key={only.x} className="cx-dot" style={{ left: `${only.x / chartSize.width * 100}%`, top: only.y }} />)}
      {ceilings.map(({ kind, y, tokens }) => <span key={kind} className="cx-ceiling-name" data-kind={kind} aria-hidden="true" style={{ top: y }}>{formatTokens(tokens)} {kind === 'compact' ? 'auto-compact' : 'price step'}</span>)}
      {end && <i className="cx-dot" data-end="" style={{ left: `${end.x / chartSize.width * 100}%`, top: end.y }} />}
    </div>
    <Axis left={`#${first.index} · ${formatTokens(first.prompt)}`} middle={breakText} right={steps.length > 1 && `#${last.index} · ${formatTokens(last.prompt)}`} />
  </>;
}

function Cache({ chart: { bars, misses, share, latest } }: { chart: CacheChart }) {
  const range = bars.length > 1 ? `#${bars[0].index} to #${bars[bars.length - 1].index}` : `#${bars[0].index}`;
  return <Bars label={`${formatShare(share)} of prompt tokens read from cache over ${plural(bars.length, 'request')}, ${range}. ${plural(misses, 'miss', 'misses')}.`}
    axis={<Axis left={range} middle={misses ? `${formatShare(share)} cached · ${plural(misses, 'miss', 'misses')}` : `${formatShare(share)} cached`} right={`Last ${formatShare(latest)}`} />}
    bars={bars.map(bar => ({ id: bar.index, detail: `Request ${bar.index} · ${formatShare(bar.share)} cached${bar.state === 'cold' ? ' · cold start' : ''}`,
      mark: <i data-cache={bar.state} style={bar.state === 'cold' ? undefined : { height: Math.max(3, Math.round(bar.share * barHeight)) }} /> }))} />;
}
