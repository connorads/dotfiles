/** The small picture in a panel row. Each is drawn once its row comes into view. */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { copyDiagram } from './diagram-quicklook.ts';
import { DiagramIcon, PageIcon, PlayIcon } from './icons.tsx';
import type { MediaItem, PageSource } from './media-index.ts';
import { drawPoster } from './poster.ts';
import { themed } from './stage.tsx';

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
    case 'html': return isInView && isOwnPage(item.page) ? <PageThumb page={item.page} /> : <PageIcon />;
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

/** Another site must not hear of a page nobody opened. */
function isOwnPage(page: PageSource): boolean {
  return page.kind === 'markup' || (URL.canParse(page.url, location.href) && new URL(page.url, location.href).origin === location.origin);
}

/** The frame blocks scripts anyway. Taking them out keeps the console quiet. */
function withoutScripts(markup: string): string {
  const page = new DOMParser().parseFromString(markup, 'text/html');
  page.querySelectorAll('script').forEach(script => script.remove());
  return page.head.innerHTML + page.body.innerHTML;
}

/** Without scripts, so a list of pages does no work of its own. */
function PageThumb({ page }: { page: PageSource }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const markup = page.kind === 'markup' ? page.markup : null;
  useLayoutEffect(() => {
    if (frame.current && markup !== null) frame.current.srcdoc = themed(withoutScripts(markup), frame.current);
  }, [markup]);
  return <iframe ref={frame} title="" sandbox="" inert tabIndex={-1} src={page.kind === 'url' ? page.url : undefined} />;
}
