import { useState } from 'react';
import type { Focus } from './focus';
import { formatShare, formatTokens } from './format';
import { Glyph } from './icons';
import { bucketInfo, isSetup, type Bucket, type SegmentId } from './taxonomy';
import { colour, focusState } from './ui';
import type { MeasuredContext } from './view-model';

interface LedgerProps { view: MeasuredContext; focus: Focus; folded: readonly SegmentId[]; onOpenRaw: ((index: number, opener: HTMLElement) => void) | null }
const itemLimit = 8;

export function Ledger({ view, focus, folded, onOpenRaw }: LedgerProps) {
  const session = view.segments.filter(segment => !isSetup(segment.id));
  const setup = view.segments.filter(segment => isSetup(segment.id));
  const section = (title: string, buckets: Bucket[]) => buckets.length > 0 && <Section title={title} tokens={buckets.reduce((sum, bucket) => sum + bucket.tokens, 0)}>
    {buckets.map(bucket => <div key={bucket.id}>
      <Row id={bucket.id} tokens={bucket.tokens} whole={view.barsShown ? view.whole : null} hint={bucket.hint} expandable={bucket.items.length > 0 || bucket.split !== null} focus={focus} folded={folded} />
      {focus.pinned === bucket.id && (bucket.items.length > 0 || bucket.split) && <Items bucket={bucket} onOpenRaw={onOpenRaw} />}
    </div>)}
  </Section>;
  return <>
    {section('Session', session)}
    {section('Setup & rules', setup)}
    {view.unattributed > 0 && <Section title="Reconciliation" tokens={view.unattributed}>
      <Row id="unattributed" tokens={view.unattributed} whole={view.whole} hint={null} expandable focus={focus} folded={folded} />
      {focus.pinned === 'unattributed' && <p className="cx-residual">The provider measured {formatTokens(view.unattributed)} more tokens than the listed parts explain. That covers message framing, hidden provider prompts, images, encrypted reasoning and estimate error. BB reports none of these separately.</p>}
    </Section>}
  </>;
}
function Section({ title, tokens, children }: { title: string; tokens: number; children: React.ReactNode }) {
  return <section className="cx-section" aria-label={title}><header><h3>{title}</h3><span>{formatTokens(tokens)}</span></header><div className="cx-ledger">{children}</div></section>;
}

interface RowProps { id: SegmentId; tokens: number; /** Null when shares would mislead. */ whole: number | null; hint: string | null; expandable: boolean; focus: Focus; folded: readonly SegmentId[] }
function Row({ id, tokens, whole, hint, expandable, focus, folded }: RowProps) {
  const share = whole ? tokens / whole : null;
  const residual = id === 'unattributed';
  return <button type="button" className="cx-row" data-segment={id} data-residual={residual || undefined} aria-pressed={focus.pinned === id} aria-expanded={expandable ? focus.pinned === id : undefined} {...focusState(focus, id, folded)} {...focus.bind(id)}>
    <Glyph name={id} colour={residual ? undefined : colour(id, 'icon')} />
    <span className="cx-name">{bucketInfo[id].label}</span>
    {hint && <span className="cx-hint">{hint}</span>}
    <span className="cx-tokens">{formatTokens(tokens)}</span>
    <span className="cx-percent">{share === null ? '--' : formatShare(share)}</span>
  </button>;
}
function Items({ bucket, onOpenRaw }: { bucket: Bucket; onOpenRaw: LedgerProps['onOpenRaw'] }) {
  const [all, setAll] = useState(false);
  const items = all ? bucket.items : bucket.items.slice(0, itemLimit);
  return <div className="cx-items" role="group" aria-label={`${bucketInfo[bucket.id].label} items`}>
    {bucket.split && <p className="cx-split">Input {formatTokens(bucket.split.input)} · Output {formatTokens(bucket.split.output)}</p>}
    {items.map(({ id, label, tokens, rawIndex }) => {
      const content = <><span className="cx-item-name" title={label}>{label}</span>{rawIndex !== null && onOpenRaw && <Glyph name="chevron" size={12} />}<span className="cx-item-tokens">{formatTokens(tokens)}</span></>;
      return rawIndex !== null && onOpenRaw ? <button key={id} type="button" className="cx-item" aria-label={`${label}, ${formatTokens(tokens)} tokens. Open raw text`} onClick={event => onOpenRaw(rawIndex, event.currentTarget)}>{content}</button>
        : <div key={id} className="cx-item">{content}</div>;
    })}
    {bucket.items.length > items.length && <button type="button" className="cx-more" onClick={() => setAll(true)}>Show {bucket.items.length - items.length} more</button>}
  </div>;
}
