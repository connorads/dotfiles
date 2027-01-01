/** The small picture in a panel row. Each is drawn once its row comes into view. */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { copyDiagram } from './diagram-quicklook.ts';
import { DiagramIcon, PageIcon, PlayIcon } from './icons.tsx';
import type { MediaItem } from './media-index.ts';
import { isOwnPage, usePageFrame } from './page-frame.ts';
import { drawPoster } from './poster.ts';

/** Whether the element is in view or close to it. */
export function useInView(target: { readonly current: Element | null }): boolean {
  const [isInView, setInView] = useState(typeof IntersectionObserver !== 'function');
  useEffect(() => {
    if (!target.current || typeof IntersectionObserver !== 'function') return;
    const observer = new IntersectionObserver(entries => setInView(entries.at(-1)?.isIntersecting ?? false), { rootMargin: '160px' });
    observer.observe(target.current);
    return () => observer.disconnect();
  }, [target]);
  return isInView;
}

/** The icon stays when the picture cannot be drawn. */
export function Thumb({ item, isInView, drawing, onSize }: {
  item: MediaItem; isInView: boolean; drawing: SVGSVGElement | null; onSize: (width: number, height: number) => void;
}): ReactNode {
  switch (item.kind) {
    case 'image':
      return <img src={item.src} alt="" loading="lazy" draggable={false} onLoad={({ currentTarget }) => onSize(currentTarget.naturalWidth, currentTarget.naturalHeight)} />;
    case 'video': return <ClipThumb key={item.src} src={item.src} isInView={isInView} />;
    case 'diagram': return drawing ? <DiagramThumb drawing={drawing} /> : <DiagramIcon />;
    case 'html': return isInView && isOwnPage(item.page) ? <PageThumb item={item} /> : <PageIcon />;
  }
}

function ClipThumb({ src, isInView }: { src: string; isInView: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [isDrawn, setDrawn] = useState(false);
  useEffect(() => {
    if (isInView && !isDrawn && canvas.current) return drawPoster(src, canvas.current, () => setDrawn(true));
  }, [src, isInView, isDrawn]);
  return <>{!isDrawn && <PlayIcon />}<canvas ref={canvas} hidden={!isDrawn} /></>;
}

function DiagramThumb({ drawing }: { drawing: SVGSVGElement }) {
  const frame = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const copy = copyDiagram(drawing);
    for (const name of ['style', 'width', 'height']) copy.removeAttribute(name);
    frame.current?.replaceChildren(copy);
  }, [drawing]);
  return <span ref={frame} className="mq-mini" />;
}

/** Without scripts, so a list of pages does no work of its own. */
function PageThumb({ item }: { item: Extract<MediaItem, { kind: 'html' }> }) {
  const frame = usePageFrame(item, 'still');
  return <iframe ref={frame} title="" sandbox="" inert tabIndex={-1} />;
}
