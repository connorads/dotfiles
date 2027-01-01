import type { Focus } from './focus';
import { formatShare, formatTokens } from './format';
import { bucketInfo, type SegmentId } from './taxonomy';
import { colour, focusState } from './ui';
import type { MeasuredContext } from './view-model';

const smallestShare = 0.0025;
/** The whole window: what fills it, then the ticks where a request costs more or the provider compacts. */
export function ShareBar({ view, focus = null, folded = [] }: { view: MeasuredContext; focus?: Focus | null; folded?: readonly SegmentId[] }) {
  const capacity = Math.max(1, view.window ?? view.used, view.used);
  const segments: { id: SegmentId; tokens: number }[] = view.barsShown ? [...view.segments, ...view.unattributed > 0 ? [{ id: 'unattributed' as const, tokens: view.unattributed }] : []] : [];
  const shown = segments.filter(segment => segment.tokens / capacity >= smallestShare);
  const drawn = shown.reduce((sum, segment) => sum + segment.tokens, 0);
  // Estimates that nothing has measured can add up to more than the last reading.
  const filled = Math.max(view.used, drawn);
  const share = view.window ? `${formatShare(view.used / view.window)} of ${formatTokens(view.window)} tokens used` : `${formatTokens(view.used)} tokens used, window size unknown`;
  return <div className="cx-share">
    <div className="cx-share-frame" role="img" aria-label={[share, ...view.marks.map(mark => mark.label)].join('. ')}>
      <div className="cx-share-track">
        {shown.map(({ id, tokens }) => <i key={id} className="cx-share-segment" data-segment={id} data-hatch={id === 'unattributed' || undefined} {...focusState(focus, id, folded)} {...focus?.bind(id)}
          title={`${bucketInfo[id].label} · ${formatTokens(tokens)}`} style={{ flexGrow: tokens, backgroundColor: id === 'unattributed' ? undefined : colour(id, 'mark') }} />)}
        {/* What was used but not drawn above stays visible as plain use. */}
        {view.used - drawn > 0 && <i className="cx-share-plain" style={{ flexGrow: view.used - drawn }} />}
        {capacity > filled && <i style={{ flexGrow: capacity - filled }} />}
      </div>
      {view.marks.map(mark => <i key={mark.kind} className="cx-needle" data-kind={mark.kind} data-active={mark.active || undefined} style={{ left: `${(mark.ratio * 100).toFixed(2)}%` }} title={mark.detail} />)}
    </div>
    {view.marks.length > 0 && <div className="cx-marks">
      {view.marks.map(mark => <span key={mark.kind} data-kind={mark.kind} data-active={mark.active || undefined} title={mark.detail}><i aria-hidden="true" />{mark.label}</span>)}
    </div>}
  </div>;
}
