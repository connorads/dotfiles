import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type RefObject } from 'react';
import { bucketCount, dragScroll, lensAt, pointAt, scrollFor, type Overview, type RailPoint } from './src/overview.ts';
import { splitPath } from './src/view.ts';
import { Counts } from './file-card.tsx';

const percent = (buckets: number) => `${buckets / bucketCount * 100}%`;
/** A press that moves less than this is a click, so a snapped jump is not undone by a shaky hand. */
const dragSlack = 3;

/**
 * Every change in the scroll at a glance: a pointer shortcut, hidden from assistive technology
 * because the file index and the `j`, `k`, `[` and `]` keys do the same. It sits inside the scroll,
 * so a wheel or a finger on it scrolls as anywhere else. A finger does nothing more: 14px is too narrow a target.
 */
export function OverviewRail({ overview, scrollRef, onScroll }: {
  overview: Overview; scrollRef: RefObject<HTMLElement | null>;
  /** Scroll the diff to a position the reader pointed at. */
  onScroll: (top: number) => void;
}) {
  const rail = useRef<HTMLDivElement>(null);
  const lens = useRef<HTMLDivElement>(null);
  const press = useRef<{ from: number; grab: number; held: boolean; moved: boolean } | null>(null);
  /** The pointer's position on the rail, in pixels, with the rail's height then. */
  const [hover, setHover] = useState<{ y: number; height: number } | null>(null);
  /** Escape hides the tip until the pointer comes back. */
  const dismissed = useRef(false);

  const viewport = useCallback(() => ({
    viewHeight: scrollRef.current?.clientHeight ?? 0, contentHeight: overview.contentHeight, railHeight: rail.current?.clientHeight ?? 0,
  }), [overview, scrollRef]);
  const lensNow = useCallback(() => lensAt({ ...viewport(), scrollTop: scrollRef.current?.scrollTop ?? 0 }), [viewport, scrollRef]);
  // Straight to the element: a scroll frame must not wait for React.
  const drawLens = useCallback(() => {
    const at = lensNow();
    if (!lens.current) return;
    lens.current.hidden = at === null;
    if (!at) return;
    lens.current.style.height = `${at.height}px`;
    lens.current.style.transform = `translateY(${at.top}px)`;
  }, [lensNow]);
  useLayoutEffect(drawLens, [drawLens]);
  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll || !rail.current) return;
    scroll.addEventListener('scroll', drawLens, { passive: true });
    const observer = new ResizeObserver(drawLens);
    observer.observe(rail.current);
    return () => { scroll.removeEventListener('scroll', drawLens); observer.disconnect(); };
  }, [drawLens, scrollRef]);
  const hovering = hover !== null;
  useEffect(() => {
    if (!hovering) return;
    const dismiss = (event: KeyboardEvent) => { if (event.key === 'Escape') { dismissed.current = true; setHover(null); } };
    window.addEventListener('keydown', dismiss, true);
    return () => window.removeEventListener('keydown', dismiss, true);
  }, [hovering]);

  const locate = (event: PointerEvent<HTMLElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    return { y: Math.max(0, Math.min(event.clientY - box.top, box.height)), height: box.height };
  };
  const jump = (point: RailPoint | null) => onScroll(point ? scrollFor(overview, point, viewport().viewHeight) : 0);
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || event.pointerType === 'touch') return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const { y, height } = locate(event);
    const at = lensNow();
    const held = at !== null && y >= at.top && y <= at.top + at.height;
    press.current = { from: y, grab: at ? held ? y - at.top : at.height / 2 : 0, held, moved: false };
    if (!held) jump(pointAt(overview, y / height));
  };
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const { y, height } = locate(event);
    const point = pointAt(overview, y / height);
    // The lens covers bands too: a click there still goes to the change, and only a drag moves the lens.
    if (press.current?.held && !press.current.moved && point?.snapped) jump(point);
    press.current = null;
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'touch') return;
    const { y, height } = locate(event);
    if (!dismissed.current) setHover({ y, height });
    const held = press.current;
    if (!held || (!held.moved && Math.abs(y - held.from) < dragSlack)) return;
    held.moved = true;
    onScroll(dragScroll(y - held.grab, viewport()));
  };

  const point = hover && pointAt(overview, hover.y / hover.height);
  return <div className="dv-rail-dock" aria-hidden="true">
    <div ref={rail} className="dv-rail" onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp}
      onPointerCancel={() => { press.current = null; }} onPointerLeave={() => { dismissed.current = false; setHover(null); }}>
      {overview.bands.map(band => <span key={band.start} className="dv-band" data-kind={band.kind} style={{ top: percent(band.start), height: percent(band.end - band.start) }} />)}
      <div ref={lens} className="dv-lens" />
      {hover && <span className="dv-crosshair" style={{ top: Math.min(hover.y, hover.height - 1) }} />}
    </div>
    {hover && point && <div className="dv-rail-tip" style={{ top: Math.max(4, Math.min(hover.y - 13, hover.height - 30)) }}>
      <span className="dv-rail-tip-name">{splitPath(point.path).name}</span>
      {point.files > 1 && <span className="dv-muted">+{point.files - 1} more</span>}
      {point.line !== null && <span className="dv-rail-tip-line">L{point.line}</span>}
      <Counts additions={point.additions} deletions={point.deletions} />
    </div>}
  </div>;
}
