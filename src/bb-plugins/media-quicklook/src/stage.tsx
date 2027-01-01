/** What the lightbox shows for each kind of media. Each reports the media's own size. */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { prefersReducedMotion } from '@bb-plugins/chip/motion';
import { copyDiagram, emptyDiagram, naturalSize, readDiagram, watchDiagram, type DiagramState } from './diagram-quicklook.ts';
import { posterTime } from './hover-preview.ts';
import type { Size } from './lightbox-machine.ts';
import type { MediaItem } from './media-index.ts';
import { findVideo, rowElement, type Picture } from './origins.ts';
import { usePageFrame } from './page-frame.ts';
import { borrowVideo } from './video-loan.ts';

type ItemOf<Kind extends MediaItem['kind']> = Extract<MediaItem, { kind: Kind }>;
interface Reports { readonly onNatural: (size: Size) => void; readonly onFailed: () => void }

export function ImageStage({ item, onNatural, onFailed }: Reports & { item: ItemOf<'image'> }) {
  const image = useRef<HTMLImageElement>(null);
  const report = () => {
    const { naturalWidth = 0, naturalHeight = 0 } = image.current ?? {};
    // A vector image can have no size of its own.
    onNatural(naturalWidth > 0 && naturalHeight > 0 ? { width: naturalWidth, height: naturalHeight } : { width: 1200, height: 800 });
  };
  // A cached image is complete at once, so the flight starts in this frame.
  useLayoutEffect(() => { if (image.current?.complete && image.current.naturalWidth > 0) report(); }, []);
  return <img ref={image} src={item.src} alt={item.name} draggable={false} onLoad={report} onError={onFailed} />;
}

export function VideoStage({ item, onNatural, onFailed, onVideo, onHolder, pressed }: Reports & {
  item: ItemOf<'video'>; pressed: Picture | null; onVideo: (video: HTMLVideoElement | null) => void; onHolder: (holder: HTMLElement | null) => void;
}) {
  const stage = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!stage.current) return;
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const live = findVideo(item, pressed);
    const video = live ?? document.createElement('video');
    // Moving the element can pause it, so its state is read first.
    const { controls: hadControls, paused: wasPaused, muted: wasMuted } = video;
    const loan = live && borrowVideo(live, stage.current);
    const report = () => onNatural({ width: video.videoWidth || 16, height: video.videoHeight || 9 });
    video.addEventListener('loadedmetadata', report, { signal });
    video.addEventListener('error', onFailed, { signal });
    if (!loan) {
      video.muted = true;
      video.playsInline = true;
      video.src = item.src;
      stage.current.append(video);
    }
    if (video.readyState >= 1) report();
    if (wasPaused && !prefersReducedMotion()) {
      video.muted = true;
      void video.play().catch(() => { /* The control offers play. */ });
    }
    onVideo(video);
    onHolder(loan?.holder ?? null);
    return () => {
      lifetime.abort();
      onVideo(null);
      onHolder(null);
      if (!loan) {
        video.pause();
        video.removeAttribute('src');
        video.remove();
        return;
      }
      loan.giveBack();
      // A tile has no controls of its own, so it must not play on.
      if (!hadControls) {
        video.pause();
        video.currentTime = posterTime(video.duration);
      }
      // A clip that plays on in chat keeps the sound the user chose here.
      if (video.paused && (wasPaused || !hadControls)) video.muted = wasMuted;
    };
    // Mounted once for each item.
  }, []);
  return <div ref={stage} className="mq-video" />;
}

const cardPadding = 24;

type RenderDiagram = (source: string) => ReactNode;

/** Follows BB's drawing of a diagram. When its message is not on the page, this draws one off screen and follows that. */
export function DiagramSource({ item, renderDiagram, onChange }: { item: ItemOf<'diagram'>; renderDiagram?: RenderDiagram; onChange: (state: DiagramState<SVGSVGElement>) => void }) {
  const spare = useRef<HTMLDivElement>(null);
  // BB draws a diagram once it scrolls into view, and drops old rows. Then this draws its own.
  const [isDrawnHere] = useState(() => {
    const row = rowElement(item.rowId);
    return item.source !== '' && renderDiagram !== undefined && (!row || readDiagram(row, item.ordinal, item.total).kind !== 'rendered');
  });
  useLayoutEffect(() => {
    const row = rowElement(item.rowId);
    if (isDrawnHere) return spare.current ? watchDiagram(spare.current, 0, 1, onChange) : undefined;
    return row ? watchDiagram(row, item.ordinal, item.total, onChange) : undefined;
  }, [item, isDrawnHere, onChange]);
  return isDrawnHere && <div ref={spare} className="mq-spare" inert>{renderDiagram?.(item.source)}</div>;
}

export function DiagramStage({ item, onNatural, onNotice, renderDiagram }: {
  item: ItemOf<'diagram'>; onNatural: (size: Size) => void; onNotice: (notice: string | null) => void; renderDiagram?: RenderDiagram;
}) {
  const card = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<DiagramState<SVGSVGElement>>(emptyDiagram);
  const [size, setSize] = useState<Size | null>(null);
  const { lastGood, held } = state;
  useLayoutEffect(() => {
    if (!lastGood) return;
    const drawn = naturalSize(lastGood);
    const copy = copyDiagram(lastGood);
    copy.removeAttribute('style');
    copy.setAttribute('width', '100%');
    copy.setAttribute('height', '100%');
    card.current?.replaceChildren(copy);
    const padded = { width: drawn.width + 2 * cardPadding, height: drawn.height + 2 * cardPadding };
    setSize(padded);
    onNatural(padded);
  }, [lastGood, onNatural]);
  useEffect(() => {
    onNotice(held !== 'failed' ? null : lastGood ? 'Showing the last complete diagram. The newer source does not draw yet.' : 'This diagram\'s source does not draw.');
    return () => onNotice(null);
  }, [held, lastGood, onNotice]);
  return <>
    <div ref={card} className="mq-diagram" style={size ? { padding: `${(cardPadding / size.width) * 100}%` } : undefined} role="img" aria-label={item.name} />
    <DiagramSource item={item} renderDiagram={renderDiagram} onChange={setState} />
  </>;
}

/** The page's scripts run without this origin, so they cannot reach BB. A page from a file may do what BB's own header allows it. */
export function HtmlStage({ item }: { item: ItemOf<'html'> }) {
  const frame = usePageFrame(item, 'live');
  return <iframe ref={frame} title={item.name} sandbox={item.page.kind === 'url' ? 'allow-scripts' : 'allow-scripts allow-forms'} />;
}
