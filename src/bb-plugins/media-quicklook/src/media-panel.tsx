/** Every image, video, diagram and page of a thread, by turn. */
import { useCallback, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import type { OpenRequest } from './decorator.ts';
import type { DiagramState } from './diagram-quicklook.ts';
import { describeFacts, type MediaFacts } from './format.ts';
import { MessageIcon } from './icons.tsx';
import { useLinkedHover } from './linked-hover.ts';
import { useMediaFacts } from './media-facts.ts';
import { countKinds, filterTurns, type FilteredTurn, type MediaFilter } from './media-filter.ts';
import { viaOf } from './lightbox-machine.ts';
import { gallery, type MediaItem, type MediaTurn } from './media-index.ts';
import { isFileName } from './media-sources.ts';
import type { ThreadMedia } from './media-store.ts';
import { DiagramSource } from './stage.tsx';
import { Thumb, useInView } from './thumb.tsx';

export interface MediaPanelProps {
  readonly media: ThreadMedia;
  readonly onOpen: (request: OpenRequest) => void;
  readonly onJump: (turn: MediaTurn) => void;
  readonly onRetry: () => void;
  /** Draws a diagram whose message is not on the page. */
  readonly renderDiagram?: (source: string) => ReactNode;
}

const filters: readonly { value: MediaFilter; label: string }[] = [
  { value: 'all', label: 'All' }, { value: 'image', label: 'Images' }, { value: 'video', label: 'Video' }, { value: 'diagram', label: 'Diagrams' }, { value: 'html', label: 'HTML' },
];

/** A turn has no number until the start of the thread is loaded. */
export function turnLabel(turn: MediaTurn): string {
  if (turn.number !== null) return `Turn ${turn.number}`;
  return new Date(turn.startedAt).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

export function MediaPanel({ media, onOpen, onJump, onRetry, renderDiagram }: MediaPanelProps) {
  const [filter, setFilter] = useState<MediaFilter>('all');
  const [search, setSearch] = useState('');
  const counts = countKinds(media.turns);
  const shown = filterTurns(media.turns, filter, search);
  const isEmpty = counts.all === 0;
  return <div className="mq-panel" data-mq-root="" data-mq-surface="panel">
    <div className="mq-filters" role="group" aria-label="Kind of media">
      {filters.map(({ value, label }) => <button key={value} type="button" aria-pressed={filter === value} onClick={() => setFilter(value)}>
        {label} <span>{counts[value]}</span>
      </button>)}
    </div>
    <div className="mq-search"><input type="search" aria-label="Filter by filename or turn" placeholder="Filter by filename or turn…" value={search}
      onChange={event => setSearch(event.currentTarget.value)} /></div>
    <div className="mq-list">
      {shown.map(({ turn, items }) => <Turn key={turn.key} turn={turn} items={items} onOpen={onOpen} onJump={onJump} renderDiagram={renderDiagram} />)}
      {media.status === 'failed'
        ? <p className="mq-empty" role="alert">This thread could not be read. <button type="button" onClick={onRetry}>Try again</button></p>
        : media.status === 'loading' ? <p className="mq-empty" role="status">Reading this thread…</p>
          : shown.length === 0 && <p className="mq-empty">{isEmpty ? 'No media in this thread yet. Images, videos, diagrams and pages show here as the agent makes them.' : 'No matching media in this thread.'}</p>}
    </div>
  </div>;
}

function Turn({ turn, items, onOpen, onJump, renderDiagram }: FilteredTurn & Pick<MediaPanelProps, 'onOpen' | 'onJump' | 'renderDiagram'>) {
  const label = turnLabel(turn);
  const jump = `Jump to ${label.replace('Turn', 'turn')}`;
  return <section className="mq-turn" aria-label={label}>
    <h3>{turn.messageSeq === null ? <span>{label}</span>
      : <button type="button" aria-label={jump} title={jump} onClick={() => onJump(turn)}>{label}<MessageIcon /></button>}</h3>
    <ul>{items.map(item => <li key={item.id}>
      <Row item={item} renderDiagram={renderDiagram} onOpen={event => onOpen({ ...gallery(turn, item), from: event.currentTarget, via: viaOf(event) })} />
    </li>)}</ul>
  </section>;
}

function Row({ item, renderDiagram, onOpen }: { item: MediaItem; renderDiagram: MediaPanelProps['renderDiagram']; onOpen: (event: MouseEvent<HTMLElement>) => void }) {
  const linked = useLinkedHover(item.id);
  const row = useRef<HTMLButtonElement>(null);
  const isInView = useInView(row);
  const [seen, setSeen] = useState<MediaFacts | null>(null);
  const [drawing, setDrawing] = useState<SVGSVGElement | null>(null);
  // A source that breaks while it streams keeps its last picture.
  const onDiagram = useCallback(({ lastGood }: DiagramState<SVGSVGElement>) => { if (lastGood) setDrawing(lastGood); }, []);
  // Images report their size as they scroll into view. Only a clip needs its header read.
  const clips = useMediaFacts(item.kind === 'video' ? [item] : []);
  const about = describeFacts(item, item.kind === 'video' ? clips?.get(item.src) ?? null : seen);
  return <>
    <button ref={row} type="button" className="mq-row" aria-label={`Open ${item.name}, ${about}`} data-mq-media-id={item.id} {...linked} onClick={onOpen}>
      <span className="mq-thumb" data-mq-picture="" data-kind={item.kind} aria-hidden="true">
        <Thumb item={item} isInView={isInView} drawing={drawing} onSize={(width, height) => { if (width > 0) setSeen({ width, height, duration: null }); }} />
      </span>
      <span className="mq-name" data-file={isFileName(item.name) || undefined} title={item.name}>{item.name}</span>
      <span className="mq-about">{about}</span>
    </button>
    {item.kind === 'diagram' && isInView && <DiagramSource item={item} renderDiagram={renderDiagram} onChange={onDiagram} />}
  </>;
}
