/** The media an agent looked at, made or linked in one turn, packed into one grid. */
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { prefersReducedMotion } from '@bb-plugins/chip/motion';
import { layoutBento, type BentoTile } from './bento.ts';
import type { OpenRequest } from './decorator.ts';
import { describeFacts, formatTime, type MediaFacts } from './format.ts';
import { posterTime, previewOnRest, type HoverPreview, type PreviewPhase } from './hover-preview.ts';
import { viaOf } from './lightbox-machine.ts';
import { useLinkedHover } from './linked-hover.ts';
import { useMediaFacts } from './media-facts.ts';
import { collapseDuplicates, gallery, quietMedia, type MediaItem, type MediaTurn } from './media-index.ts';
import { isOwnPage, usePageFrame } from './page-frame.ts';
import { useInView } from './thumb.tsx';

const pageAspect = 1.6;
const pageFrameWidthPx = 960;

export function MediaBento({ turn, onOpen }: { turn: MediaTurn; onOpen: (request: OpenRequest) => void }) {
  const wrap = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [showsAll, setShowsAll] = useState(false);
  const quiet = quietMedia(turn.items);
  const facts = useMediaFacts(quiet);
  const loads = (item: MediaItem) => !('src' in item) || Boolean(facts?.get(item.src));
  const loaded = quiet.filter(loads);
  const { unique, duplicates } = collapseDuplicates(loaded);
  const shown = showsAll ? loaded : unique;
  const isReady = facts !== null && shown.length > 0;

  useLayoutEffect(() => {
    const element = wrap.current;
    if (!element) return;
    const measure = () => setWidth(element.clientWidth);
    measure();
    if (typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [isReady]);

  // The grid waits for every size, so it never repacks while the user reads.
  if (!isReady) return null;
  const factsOf = (item: MediaItem) => ('src' in item ? facts.get(item.src) ?? null : null);
  const layout = layoutBento(shown.map(item => {
    const known = factsOf(item);
    return known ? known.width / known.height : pageAspect;
  }), width);
  return <div className="mq-bento" data-mq-root="" data-mq-surface="bento">
    <div ref={wrap} className="mq-grid" style={{ height: layout.height }}>
      {shown.map((item, index) => {
        const tile = layout.tiles[index];
        return tile && <Tile key={item.id} item={item} tile={tile} facts={factsOf(item)} onOpen={event => onOpen({ ...gallery(turn, item), from: event.currentTarget, via: viaOf(event) })} />;
      })}
    </div>
    {duplicates > 0 && <button type="button" className="mq-repeats" onClick={() => setShowsAll(!showsAll)}>
      {showsAll ? 'Hide' : 'Show'} {duplicates} {duplicates === 1 ? 'duplicate' : 'duplicates'}
    </button>}
  </div>;
}

type OnPress = (event: MouseEvent<HTMLElement>) => void;

function Tile({ item, tile, facts, onOpen }: { item: MediaItem; tile: BentoTile; facts: MediaFacts | null; onOpen: OnPress }) {
  const { x, y, width, height, fit } = tile;
  const common = { ...useLinkedHover(item.id), 'data-mq-media-id': item.id, 'data-fit': fit, style: { left: x, top: y, width, height } };
  if (item.kind === 'video') return <VideoTile item={item} facts={facts} common={common} onOpen={onOpen} />;
  if (item.kind === 'html') return <PageTile item={item} tile={tile} common={common} onOpen={onOpen} />;
  return <button type="button" className="mq-tile" aria-label={`Open ${item.name}`} {...common} onClick={onOpen}>
    {item.kind === 'image' ? <img src={item.src} alt="" draggable={false} /> : <span className="mq-page" data-mq-picture="">HTML</span>}
    <span className="mq-caption">{item.name}</span>
  </button>;
}

function PageTile({ item, tile, common, onOpen }: {
  item: Extract<MediaItem, { kind: 'html' }>; tile: BentoTile; common: ReturnType<typeof useLinkedHover>; onOpen: OnPress;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const isInView = useInView(button);
  const canPreview = isInView && isOwnPage(item.page);
  return <button ref={button} type="button" className="mq-tile" aria-label={`Open ${item.name}`} {...common} onClick={onOpen}>
    <span className="mq-page" data-mq-picture="">
      {canPreview ? <PageTileFrame item={item} width={tile.width} height={tile.height} /> : 'HTML'}
    </span>
    {canPreview && <span className="mq-length">HTML</span>}
    <span className="mq-caption">{item.name}</span>
  </button>;
}

function PageTileFrame({ item, width, height }: { item: Extract<MediaItem, { kind: 'html' }>; width: number; height: number }) {
  const frame = usePageFrame(item, 'still');
  const scale = width > 0 ? width / pageFrameWidthPx : 0.25;
  const frameHeight = Math.max(1, Math.ceil(height / scale));
  return <iframe ref={frame} title="" sandbox="" inert tabIndex={-1}
    style={{ width: pageFrameWidthPx, height: frameHeight, transform: `scale(${scale})` }} />;
}

function VideoTile({ item, facts, common, onOpen }: {
  item: Extract<MediaItem, { kind: 'video' }>; facts: MediaFacts | null; common: ReturnType<typeof useLinkedHover>; onOpen: OnPress;
}) {
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  const [phase, setPhase] = useState<PreviewPhase>('idle');
  const hair = useRef<HTMLElement>(null);
  const preview = useRef<HoverPreview | null>(null);
  const end = () => {
    preview.current?.leave();
    preview.current = null;
  };
  useEffect(() => end, []);
  useEffect(() => {
    if (!video) return;
    const poster = () => { if (video.paused) video.currentTime = posterTime(video.duration); };
    if (video.readyState >= 1) poster();
    video.addEventListener('loadedmetadata', poster);
    return () => video.removeEventListener('loadedmetadata', poster);
  }, [video]);
  useEffect(() => {
    if (!video || phase !== 'playing') return;
    let frame = 0;
    const paint = () => {
      if (hair.current) hair.current.style.transform = `scaleX(${video.currentTime / (video.duration || 1)})`;
      frame = requestAnimationFrame(paint);
    };
    paint();
    return () => cancelAnimationFrame(frame);
  }, [video, phase]);
  return <button type="button" className="mq-tile" aria-label={`Open ${item.name}, ${describeFacts(item, facts)}`} {...common} data-preview={phase}
    onPointerEnter={event => {
      common.onPointerEnter(event);
      if (video && event.pointerType === 'mouse' && !prefersReducedMotion()) preview.current = previewOnRest(video, setPhase);
    }}
    onPointerMove={() => preview.current?.move()}
    onPointerLeave={() => { common.onPointerLeave(); end(); }}
    onClick={event => {
      // The lightbox takes the playing video over as it is.
      preview.current?.keep();
      end();
      onOpen(event);
    }}>
    <video ref={setVideo} src={item.src} muted playsInline loop preload="metadata" tabIndex={-1} aria-hidden="true" />
    <span className="mq-length">{facts?.duration != null ? formatTime(facts.duration) : 'Video'}</span>
    <span className="mq-caption">{item.name}</span>
    <span className="mq-hair"><i ref={hair} /></span>
  </button>;
}
