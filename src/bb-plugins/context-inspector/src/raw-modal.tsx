import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
// Relative, because this package does not list chip as a dependency and the workspace lockfile has another owner.
import { ChipPopover } from '../../chip/chip.tsx';
import type { RawIndex, RawIndexPart, RawIndexResult, RawPart, RawPartResult } from '../native-contract';
import type { WireSlot } from './codex-wire';
import { formatCount, formatShare, formatTokens, plural } from './format';
import { Glyph } from './icons';
import { createLru, railRows, sectionTabs, tapeLimit, tapeSegments, visibleRows, type RawSection, type SlotFilter } from './raw-layout';
import { computeReconcile } from './reconcile';
import { colour, useCompact, useWidth } from './ui';
import type { RequestIdentity } from './view-model';

/** Where the raw request comes from. The preview reads fixtures; the panel asks the execution host. */
export interface RawSource {
  loadIndex(): Promise<RawIndexResult>;
  loadPart(requestId: string, index: number): Promise<RawPartResult>;
  copy(text: string): Promise<boolean>;
}
/** One part of one request. Its number means nothing in another request. */
export interface RawTarget extends RequestIdentity { index: number }
interface RawModalProps { source: RawSource; measure: (startedAt: string) => number | null; target: RawTarget | null; trigger: () => HTMLElement | null; onRequestChanged?: () => void; onClose: () => void }

const slotLabels: Record<WireSlot, string> = { system: 'System', tools: 'Tools', messages: 'Messages' };
const partCacheSize = 8;
const size = (tokens: number | null) => tokens === null ? '--' : formatTokens(tokens);
const place = () => {
  const width = Math.min(1080, window.innerWidth - (window.innerWidth <= 860 ? 16 : 40));
  return { width, left: (window.innerWidth - width) / 2, top: Math.max(8, (window.innerHeight - 760) / 2), origin: 'center' };
};

export function RawModal({ source, measure, target: asked, trigger, onRequestChanged, onClose }: RawModalProps) {
  // Null opens the latest request at its first part.
  const [target, setTarget] = useState(asked);
  const [index, setIndex] = useState<RawIndexResult | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    void source.loadIndex().catch((): RawIndexResult => ({ kind: 'unavailable', reason: 'The raw request could not be read.' })).then(value => { if (active) setIndex(value); });
    return () => { active = false; };
  }, [source, attempt]);
  const reload = () => { setIndex(null); setAttempt(value => value + 1); };
  return <ChipPopover aria-label="Raw context" trigger={trigger} anchor={null} width={1080} place={place} className="cx-raw-dialog" panelClassName="cx cx-raw" onClose={onClose}>
    <header className="bbp-head"><h2 className="bbp-title">Raw context</h2><button type="button" className="bbp-icon-button" aria-label="Close" onClick={onClose}><Glyph name="close" size={15} /></button></header>
    {index === null ? <p className="cx-raw-message" role="status">Reading the latest recorded request.</p>
      : index.kind === 'available' && target && !holdsTarget(index, target) ? <div className="cx-raw-message"><p role="status">This part belongs to an earlier request. Codex has sent another one since.</p>
        <button type="button" className="cx-pill" onClick={() => { setTarget(null); onRequestChanged?.(); }}>Show the latest request</button></div>
      : index.kind === 'unavailable' || !index.parts.length ? <div className="cx-raw-message"><p role="status">{index.kind === 'unavailable' ? index.reason : 'The recorded request is empty.'}</p><button type="button" className="cx-pill" onClick={reload}>Try again</button></div>
        : <Reader key={index.requestId} index={index} source={source} measured={measure(index.capturedAt)} initialIndex={target?.index ?? 0} onReload={reload} />}
  </ChipPopover>;
}
const holdsTarget = (index: RawIndex, { requestId, sessionId, index: part }: RawTarget) => index.requestId === requestId && index.providerSessionId === sessionId && part in index.parts;

function Reader({ index, source, measured, initialIndex, onReload }: { index: RawIndex; source: RawSource; measured: number | null; initialIndex: number; onReload: () => void }) {
  const { parts, totalTokens } = index;
  const [filter, setFilter] = useState<SlotFilter>('all');
  const [selected, setSelected] = useState(initialIndex);
  const [hovered, setHovered] = useState<number | null>(null);
  const select = (next: number) => {
    setSelected(next);
    // A pointer resting on another row must not keep that row in the caption.
    setHovered(null);
    if (filter !== 'all' && parts[next].slot !== filter) setFilter('all');
  };
  const reconcile = computeReconcile(totalTokens, measured ?? 0);
  const residual = reconcile.kind === 'under' ? reconcile.residual : 0;
  const previewed = hovered !== null && hovered !== selected;
  const active = parts[hovered ?? selected];
  const whole = Math.max(1, totalTokens + residual);
  return <div className="cx-raw-body">
    <div className="cx-raw-bar">
      <div role="group" aria-label="Request section">{(['all', 'system', 'tools', 'messages'] as const).map(id => <button key={id} type="button" className="cx-pill" aria-pressed={filter === id} disabled={id !== 'all' && !parts.some(part => part.slot === id)}
        onClick={() => { setFilter(id); if (id !== 'all' && parts[selected].slot !== id) setSelected(parts.findIndex(part => part.slot === id)); }}>{id === 'all' ? 'All' : slotLabels[id]}</button>)}</div>
      <span className="cx-meta">{plural(parts.length, 'part')} · ~{formatTokens(totalTokens)}{residual > 0 && ` + ${formatTokens(residual)} unattributed = ${formatTokens(whole)} prompt, before the response`} · {new Date(index.capturedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}</span>
    </div>
    <Tape parts={parts} residual={residual} selected={selected} hovered={hovered} onHover={setHovered} onSelect={select} />
    <div className="cx-readout">
      {previewed && <em>Preview</em>}<i style={{ backgroundColor: colour(active.bucket, 'mark') }} /><span className="cx-readout-name">{active.excerpt ?? active.title}</span><span>{size(active.tokens)}</span>
      <span className="cx-readout-offset">~{formatTokens(active.offset)} tokens before this part ({formatShare(active.offset / whole)} of the {formatTokens(whole)} prompt)</span>
    </div>
    <div className="cx-raw-split">
      <Rail parts={parts} filter={filter} selected={selected} hovered={hovered} onHover={setHovered} onSelect={select} />
      <PartReader index={index} part={parts[selected]} source={source} onStep={by => select(selected + by)} onReload={onReload} />
    </div>
  </div>;
}

interface PickerProps { parts: readonly RawIndexPart[]; selected: number; hovered: number | null; onHover: (index: number | null) => void; onSelect: (index: number) => void }
/** The request to scale, in the order the provider reads it. The rail offers the same parts to the keyboard. */
function Tape({ parts, residual, selected, hovered, onHover, onSelect }: PickerProps & { residual: number }) {
  const element = useRef<HTMLDivElement>(null);
  const width = useWidth(element, 280);
  const segments = useMemo(() => tapeSegments(parts, tapeLimit(width)), [parts, width]);
  const holds = (segment: { first: number; last: number }, index: number | null) => index !== null && index >= segment.first && index <= segment.last;
  return <div className="cx-tape" ref={element} aria-hidden="true" onPointerLeave={() => onHover(null)}>
    {segments.map((segment, position) => <i key={segment.first} data-slot-start={(position > 0 && segments[position - 1].slot !== segment.slot) || undefined} data-selected={holds(segment, selected) || undefined}
      data-hovered={holds(segment, hovered) || undefined} style={{ flexGrow: segment.tokens, color: colour(segment.bucket, 'mark') }}
      onPointerEnter={() => onHover(segment.first)} onClick={() => onSelect(segment.first)} />)}
    {residual > 0 && <i data-hatch="" data-slot-start="" title={`${formatTokens(residual)} unattributed`} style={{ flexGrow: residual }} />}
  </div>;
}

function Rail({ parts, filter, selected, hovered, onHover, onSelect }: PickerProps & { filter: SlotFilter }) {
  const compact = useCompact();
  const element = useRef<HTMLDivElement>(null);
  const { rows, height } = useMemo(() => railRows(parts, filter, compact), [parts, filter, compact]);
  const [scroll, setScroll] = useState({ top: 0, height: 600 });
  const order = useMemo(() => rows.flatMap(row => row.kind === 'part' ? [row.part.index] : []), [rows]);
  const read = () => { const node = element.current; if (node) setScroll({ top: node.scrollTop, height: node.clientHeight || 600 }); };
  useEffect(() => {
    const node = element.current;
    const row = rows.find(value => value.kind === 'part' && value.part.index === selected);
    if (!node || !row) return;
    if (row.top < node.scrollTop) node.scrollTop = Math.max(0, row.top - 28);
    else if (row.top + row.height > node.scrollTop + node.clientHeight) node.scrollTop = row.top + row.height - node.clientHeight;
    read();
  }, [rows, selected]);
  useEffect(() => {
    const node = element.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    // A taller rail shows more rows without a scroll event.
    const observer = new ResizeObserver(read);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const onKeyDown = (event: KeyboardEvent) => {
    const at = order.indexOf(selected);
    const target = { ArrowDown: at + 1, ArrowUp: at - 1, PageDown: at + 10, PageUp: at - 10, Home: 0, End: order.length - 1 }[event.key];
    if (target === undefined) return;
    event.preventDefault();
    onSelect(order[Math.min(order.length - 1, Math.max(0, target))]);
  };
  const shown = visibleRows(rows, scroll.top, scroll.height);
  return <div className="cx-rail" ref={element} role="listbox" aria-label="Request parts" tabIndex={0} aria-activedescendant={shown.some(row => row.kind === 'part' && row.part.index === selected) ? `cx-part-${selected}` : undefined}
    onScroll={read} onKeyDown={onKeyDown} onPointerLeave={() => onHover(null)}>
    <div style={{ height }}>{shown.map(row => row.kind === 'header'
      ? <div key={row.slot} role="presentation" className="cx-rail-head" style={{ top: row.top }}><span>{slotLabels[row.slot]} {formatCount(row.count)}</span><span>{formatTokens(row.tokens)}</span></div>
      : <div key={row.part.index} id={`cx-part-${row.part.index}`} role="option" aria-selected={row.part.index === selected} aria-setsize={order.length} aria-posinset={order.indexOf(row.part.index) + 1} className="cx-rail-row" data-hovered={hovered === row.part.index || undefined}
        style={{ top: row.top, height: row.height - 1 }} title={row.part.title} onPointerEnter={() => onHover(row.part.index)} onClick={() => onSelect(row.part.index)}>
        <i style={{ backgroundColor: colour(row.part.bucket, 'mark') }} /><span data-failed={row.part.failed || undefined}>{row.part.excerpt && row.part.side === null ? row.part.excerpt : row.part.title}</span><small>{size(row.part.tokens)}</small>
      </div>)}</div>
  </div>;
}

const sectionLabels: Record<RawSection['kind'], string> = { text: 'Text', input: 'Input', output: 'Output', error: 'Error' };
function PartReader({ index, part, source, onStep, onReload }: { index: RawIndex; part: RawIndexPart; source: RawSource; onStep: (by: number) => void; onReload: () => void }) {
  const [cache] = useState(() => createLru<number, RawPart>(partCacheSize));
  const [loaded, setLoaded] = useState<{ index: number; result: RawPartResult } | null>(null);
  const [tab, setTab] = useState<{ index: number; id: string }>({ index: part.index, id: 'all' });
  const [copied, setCopied] = useState<{ key: string; ok: boolean } | null>(null);
  const cached = cache.get(part.index);
  const result = cached ?? (loaded?.index === part.index ? loaded.result : null);
  useEffect(() => {
    if (cache.get(part.index)) return;
    let active = true;
    void source.loadPart(index.requestId, part.index).catch((): RawPartResult => ({ kind: 'unavailable', reason: 'This part could not be read.' })).then(value => {
      if (value.kind === 'available') cache.set(value.index, value);
      if (active) setLoaded({ index: part.index, result: value });
    });
    return () => { active = false; };
  }, [cache, source, index.requestId, part.index]);
  const sections = result?.kind === 'available' ? result.sections : [];
  const tabs = sectionTabs(sections);
  const current = tabs.find(value => tab.index === part.index && value.id === tab.id) ?? tabs[0];
  const shown = current?.sections ?? sections;
  const cut = shown.some(section => section.text.length < section.chars);
  const copyKey = `${part.index}:${current?.id ?? 'all'}`;
  const pick = (id: string) => setTab({ index: part.index, id });
  const copyLabel = copied?.key === copyKey ? copied.ok ? 'Copied' : 'Copy failed' : `Copy${current && current.id !== 'all' ? ` ${current.label.toLowerCase()}` : ''}`;
  return <section className="cx-reader" aria-label="Part text">
    <header>
      <div><h3><Glyph name={part.bucket} colour={colour(part.bucket, 'icon')} /><span>{part.title}</span></h3>
        <p>{part.path} · {part.tokens === null ? 'size unknown' : `~${formatCount(part.tokens)} tokens`} · {plural(part.chars, 'character')}</p></div>
      <button type="button" className="cx-pill" aria-label="Previous part" disabled={part.index === 0} onClick={() => onStep(-1)}>‹</button>
      <button type="button" className="cx-pill" aria-label="Next part" disabled={part.index === index.parts.length - 1} onClick={() => onStep(1)}>›</button>
      <button type="button" className="cx-pill" disabled={!shown.length} title={cut ? 'Copies the text shown, not the part cut off' : undefined}
        onClick={() => { void source.copy(shown.map(section => section.text).join('\n\n')).catch(() => false).then(ok => setCopied({ key: copyKey, ok })); }}><Glyph name="copy" size={12} /><span aria-live="polite">{copyLabel}</span></button>
    </header>
    {tabs.length > 0 && <div className="cx-tabs" role="tablist" aria-label="Tool call sections" onKeyDown={event => {
      const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
      if (!step) return;
      event.preventDefault();
      const next = tabs[(tabs.indexOf(current) + step + tabs.length) % tabs.length];
      pick(next.id);
      event.currentTarget.querySelector<HTMLElement>(`[data-tab="${next.id}"]`)?.focus();
    }}>{tabs.map(value => <button key={value.id} type="button" role="tab" data-tab={value.id} aria-selected={value === current} tabIndex={value === current ? 0 : -1} onClick={() => pick(value.id)}>{value.label}</button>)}</div>}
    {/* Focusable, so the keyboard can scroll long text. */}
    <div className="cx-text" tabIndex={0} role={tabs.length ? 'tabpanel' : undefined} aria-label={current ? current.label : 'Text'}>
      {result === null ? <p role="status">Reading this part.</p>
        : result.kind === 'unavailable' ? <><p role="status">{result.reason}</p><button type="button" className="cx-pill" onClick={onReload}>Reload</button></>
          : !shown.length ? <p>The request holds no readable text for this part. Images and encrypted reasoning have no size here.</p>
            : shown.map((section, position) => <div key={position}>
              {section.kind !== 'text' && (current?.id === 'all' || section.from !== undefined) && <h4 data-kind={section.kind}>{sectionLabels[section.kind]}{section.from !== undefined && <small> from {index.parts[section.from]?.path}, counted there</small>}</h4>}
              <pre data-kind={section.kind}>{section.text || '(empty)'}</pre>
              {section.text.length < section.chars && <p className="cx-cut">First {formatCount(section.text.length)} of {formatCount(section.chars)} characters.</p>}
            </div>)}
    </div>
  </section>;
}
