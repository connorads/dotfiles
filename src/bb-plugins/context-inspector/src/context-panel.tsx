import { useMemo, useRef, useState, type ReactNode } from 'react';
import type { Timeline } from '../contracts';
import type { ExportResult } from '../native-contract';
import { reconcileMessage } from '../observation';
import { useFocus } from './focus';
import { formatShare, formatTokens, plural } from './format';
import { Glyph } from './icons';
import { Ledger } from './ledger';
import { RawModal, type RawSource, type RawTarget } from './raw-modal';
import { ShareBar } from './share-bar';
import { TemporalStrip, noCache, type StripMode } from './temporal-strip';
import { cacheBars } from './temporal';
import { fitTreemap, type FocusId } from './treemap';
import { Treemap } from './treemap-view';
import { useWidth } from './ui';
import type { ContextView } from './view-model';
import './context-panel.css';

export interface ContextPanelProps {
  view: ContextView;
  timeline: Timeline;
  /** Null when this provider has no raw request to show. */
  raw: RawSource | null;
  /** The measured size of the request that started at this time, or null when that request is not the measured one. */
  measure?: (startedAt: string) => number | null;
  /** The Raw reader found a newer request than the one the ledger lists. */
  onRequestChanged?: () => void;
  onRetryTimeline?: () => void;
  onExport?: () => Promise<ExportResult>;
  /** Shown above everything else, such as a failed update. */
  notice?: ReactNode;
  /** Extra sections below the ledger. */
  children?: ReactNode;
  initialPin?: FocusId | null;
  initialMode?: StripMode;
  initialRaw?: number | null;
}
const boundaryText = { compacted: 'Compacted. The next request will measure the new context.', cleared: 'Cleared. The next request will measure the new context.' } as const;
const sourceText = { 'codex-trace': 'Parts estimated from the last recorded Codex request.', 'claude-report': 'Parts from the native Claude summary.', snapshot: 'Parts reported by the provider.' } as const;

/** The whole panel from plain values. It calls no BB hook, so a preview renders exactly what BB shows. */
export function ContextPanel({ view, timeline, raw, measure = () => null, onRequestChanged, onRetryTimeline, onExport, notice, children, initialPin = null, initialMode = 'added', initialRaw }: ContextPanelProps) {
  const root = useRef<HTMLDivElement>(null);
  const rawButton = useRef<HTMLButtonElement>(null);
  const focus = useFocus(initialPin);
  const [mode, setMode] = useState<StripMode>(initialMode);
  const [reading, setReading] = useState<{ target: RawTarget | null; opener: HTMLElement | null } | null>(initialRaw === undefined ? null
    : { target: initialRaw !== null && view.kind === 'measured' && view.request ? { ...view.request, index: initialRaw } : null, opener: null });
  const [exported, setExported] = useState<string | null>(null);
  const panelWidth = useWidth(root, 340);
  const width = Math.max(220, panelWidth - (panelWidth <= 390 ? 28 : 40));
  const mapHeight = panelWidth > 440 ? 96 : 88;
  const measured = view.kind === 'measured' ? view : null;
  const request = measured?.request;
  const map = useMemo(() => {
    if (!measured?.barsShown) return null;
    return fitTreemap([...measured.segments, { id: 'unattributed', tokens: measured.unattributed }], measured.whole, { width, height: mapHeight }, { share: formatShare, tokens: formatTokens });
  }, [measured, width, mapHeight]);
  const folded = map?.folded ?? [];
  const { steps, source: history, error } = timeline;
  const cache = cacheBars(steps);
  const share = measured?.window ? measured.used / measured.window : null;
  const headline = share !== null ? formatShare(share) : measured ? formatTokens(measured.used) : '--';
  const window = view.kind === 'unavailable' ? null : view.window;
  const cacheControl = cache && measured ? <button type="button" className="cx-cache" aria-pressed={mode === 'cache'} data-low={(cache.history.requests >= 3 && cache.history.share < 0.5) || undefined}
    title={`Over the last ${plural(cache.history.requests, 'request')}`} onClick={() => setMode(value => value === 'cache' ? 'added' : 'cache')}>{formatShare(cache.history.share)} cached</button>
    : <span className="cx-cache-none" title={steps.length ? noCache : undefined}>{view.kind === 'unmeasured' ? 'Cache --' : steps.length ? 'Cache unavailable' : ''}</span>;
  const later = measured?.reconcile && formatTokens(measured.used) !== formatTokens(measured.whole) && measured.used > measured.whole;
  const warning = measured?.reconcile ? reconcileMessage(measured.reconcile) : null;
  async function save() {
    if (!onExport) return;
    setExported('Exporting.');
    try { const result = await onExport(); setExported(`Exported ${result.hasRequest ? 'context and raw request' : 'recorded context'} to ${result.path}`); }
    catch { setExported('The export failed on the execution host.'); }
  }
  return <div className="cx cx-panel-root" ref={root}><div className="cx-panel">
    <header className="cx-head">
      <div className="cx-hero">
        <div className="cx-reading">
          <strong data-full={(share !== null && share >= 0.8) || undefined} aria-label={view.kind === 'unmeasured' ? 'Not measured' : undefined}>{headline}</strong>
          <span className="cx-usage">{view.kind === 'unmeasured' ? `-- / ${window ? formatTokens(window) : '--'}` : measured ? window ? `${formatTokens(measured.used)} / ${formatTokens(window)}` : 'tokens, window size unknown' : 'No reading'}{measured?.estimated && ' est.'}</span>
          <span className="cx-cache-inline">{cacheControl}</span>
        </div>
        <span className="cx-actions">
          {raw && <button type="button" ref={rawButton} aria-haspopup="dialog" aria-expanded={reading !== null} title="Read the last recorded request in wire order" onClick={() => setReading({ target: null, opener: null })}>Raw</button>}
          {onExport && <button type="button" aria-label="Export context" title="Export to a private folder on the execution host" onClick={() => { void save(); }}><Glyph name="download" /></button>}
        </span>
      </div>
      {measured && <ShareBar view={measured} focus={focus} folded={folded} />}
      {exported && <p className="cx-line" role="status">{exported}</p>}
    </header>
    {notice}
    {view.kind === 'unmeasured' && <p className="cx-notice" role="status">{boundaryText[view.boundary]}</p>}
    {view.kind === 'unavailable' && <p className="cx-notice" role="status">{view.reason}</p>}
    {measured?.reconcile?.kind === 'mismatch' && <p className="cx-notice" data-tone="warn" role="status">{warning}</p>}
    {measured?.note && <p className="cx-notice" role="status">{measured.note}</p>}
    {measured && map && <section className="cx-section" aria-label="Context map">
      <header><h3>Context map</h3>{focus.pinned && <button type="button" className="cx-clear" onClick={() => focus.clear()}>Clear pin</button>}</header>
      <Treemap root={map.root} total={measured.whole} width={width} height={mapHeight} focus={focus} folded={folded} />
    </section>}
    {measured?.reconcile?.kind === 'drift' && <p className="cx-line">{warning}</p>}
    <TemporalStrip steps={steps} mode={mode} onMode={setMode} marks={measured?.marks ?? []} width={width} focus={focus} folded={folded}
      error={error} onRetry={onRetryTimeline} note={history === 'events' ? 'History starts when the inspector first saw this thread.' : null} />
    {measured && <Ledger view={measured} focus={focus} folded={folded} onOpenRaw={raw && request ? (index, opener) => setReading({ target: { ...request, index }, opener }) : null} />}
    {measured?.source && <p className="cx-line">{sourceText[measured.source]}{later && ` They cover the ${formatTokens(measured.whole)} prompt. The ${formatTokens(measured.used)} reading also counts what followed it, such as the response.`}{measured.capturedAt && ` Captured ${new Date(measured.capturedAt).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}.`}</p>}
    {children}
  </div>
  {reading && raw && <RawModal source={raw} measure={measure} target={reading.target} trigger={() => reading.opener?.isConnected ? reading.opener : rawButton.current} onRequestChanged={onRequestChanged} onClose={() => setReading(null)} />}
  </div>;
}
