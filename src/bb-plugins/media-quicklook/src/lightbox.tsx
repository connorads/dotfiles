/** Full-window viewer for one turn's media. The state machine decides, and this file measures and paints. */
import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { prefersReducedMotion, springProgress } from '@bb-plugins/chip/motion';
import type { OpenRequest } from './decorator.ts';
import { flightKeyframe, springEasing } from './flight.ts';
import { CloseIcon, NextIcon, PreviousIcon, ZoomInIcon, ZoomOutIcon } from './icons.tsx';
import { closedLightbox, currentBounds, fitView, isMoved, percentOf, stepLightbox, viaOf, type ArrowKey, type LightboxState, type Point, type Size, type ZoomView } from './lightbox-machine.ts';
import type { MediaItem, MediaKind } from './media-index.ts';
import { isFileName } from './media-sources.ts';
import { findPicture, measureOrigin, pictureIn } from './origins.ts';
import { DiagramStage, HtmlStage, ImageStage, VideoStage } from './stage.tsx';
import { VideoControls } from './video-controls.tsx';

export interface LightboxProps {
  readonly request: OpenRequest;
  /** Where the media is from, such as `Turn 2`. */
  readonly labelOf: (item: MediaItem) => string | null;
  /** Draws a diagram whose message is not on the page. */
  readonly renderDiagram?: (source: string) => ReactNode;
  readonly onClosed: () => void;
}

const flightMs = 340;
const glideMs = 260;
const fadeMs = 140;
/** Space the viewport keeps around the media at fit. */
const marginPx = 12;
const easing = springEasing(springProgress);
const isArrow = (key: string): key is ArrowKey => /^Arrow(?:Left|Right|Up|Down)$/.test(key);

function start({ items, index }: OpenRequest): LightboxState {
  const [first, ...rest] = items.map((item): MediaKind => item.kind);
  return first ? stepLightbox(closedLightbox, { type: 'open', kinds: [first, ...rest], index }) : closedLightbox;
}

export function Lightbox({ request, labelOf, renderDiagram, onClosed }: LightboxProps) {
  const [state, send] = useReducer(stepLightbox, request, start);
  const { items } = request;
  // Once closed nothing shows, so a borrowed video goes back and no other takes its place.
  const shown = state.phase === 'closed' ? null : state;
  const index = shown?.index ?? request.index;
  const item = shown ? items[index] : undefined;
  // Flights prefer what the user pressed, then the surface it is on.
  const [origin] = useState(() => ({ picture: pictureIn(request.from), surface: request.from?.closest('[data-mq-surface]') ?? null }));
  const { surface } = origin;
  const pressed = index === request.index ? origin.picture : null;
  const dialog = useRef<HTMLDialogElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const flight = useRef<HTMLDivElement>(null);
  const zoom = useRef<HTMLDivElement>(null);
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const holder = useRef<HTMLElement | null>(null);
  const closed = useRef(onClosed);
  closed.current = onClosed;

  const zoomed = shown?.phase === 'open' && isMoved(shown.view);
  const bounds = shown && currentBounds(shown);
  const natural = shown?.natural ?? null;
  const isReady = item?.kind === 'html' || natural !== null;

  const onNatural = useCallback((size: Size) => send({ type: 'natural', index, size }), [index]);
  const onFailed = useCallback(() => send({ type: 'failed', index }), [index]);
  const onHolder = useCallback((element: HTMLElement | null) => { holder.current = element; }, []);

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    // Not a button: Space belongs to the media.
    element.focus();
    return () => element.close();
  }, []);

  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const measure = () => send({ type: 'viewport', size: {
      width: Math.max(1, element.clientWidth - 2 * marginPx), height: Math.max(1, element.clientHeight - 2 * marginPx),
    } });
    measure();
    addEventListener('resize', measure);
    return () => removeEventListener('resize', measure);
  }, []);

  // While a picture shows here, its place in the page is empty.
  useLayoutEffect(() => {
    const picture = item && item.kind !== 'video' ? findPicture(item, surface, pressed) : null;
    picture?.setAttribute('data-mq-away', '');
    return () => picture?.removeAttribute('data-mq-away');
  }, [item, surface, pressed]);

  /** The keyframe of the media's place in the page, or null when it is not in view. */
  const originFrame = () => {
    const box = flight.current;
    const picture = holder.current?.isConnected ? holder.current : item && item.kind !== 'html' ? findPicture(item, surface, pressed) : null;
    if (!box || !picture || prefersReducedMotion() || typeof box.animate !== 'function') return null;
    const origin = measureOrigin(picture);
    if (origin.box.width < 1 || origin.box.y > innerHeight || origin.box.y + origin.box.height < 0) return null;
    const { x, y, width, height } = viewportPlace(viewport.current, bounds);
    return width > 0 && height > 0 ? flightKeyframe(origin, { x, y, width, height }) : null;
  };

  const [flying, setFlying] = useState(request.via === 'pointer');
  useLayoutEffect(() => {
    const box = flight.current;
    if (!isReady || !flying || !box) return;
    const from = originFrame();
    if (!from) { setFlying(false); return; }
    const animation = box.animate([from, { transform: 'none', clipPath: 'inset(0px 0px 0px 0px round 8px)' }], { duration: flightMs, easing });
    animation.onfinish = () => setFlying(false);
    // The flight runs once, for the media the lightbox opened on.
  }, [isReady]);

  useLayoutEffect(() => {
    if (state.phase !== 'closing') return;
    const box = flight.current;
    const land = () => send({ type: 'landed' });
    if (!box || typeof box.animate !== 'function' || prefersReducedMotion()) { land(); return; }
    const to = isReady ? originFrame() : null;
    const { transform, clipPath } = getComputedStyle(box);
    box.getAnimations().forEach(animation => animation.cancel());
    setFlying(true);
    const animation = to
      ? box.animate([{ transform, clipPath: clipPath === 'none' ? 'inset(0px 0px 0px 0px round 8px)' : clipPath }, to], { duration: flightMs, easing, fill: 'forwards' })
      : box.animate([{ opacity: 1 }, { opacity: 0 }], { duration: fadeMs, fill: 'forwards' });
    animation.onfinish = land;
  }, [state.phase]);

  // Unmounting gives the borrowed video back. The flight's end state holds until then, so nothing flashes.
  useEffect(() => { if (state.phase === 'closed') closed.current(); }, [state.phase]);

  usePaintedView(zoom, shown?.view ?? fitView, shown?.motion ?? 'follow');

  const fromCentre = useCallback((event: { clientX: number; clientY: number }): Point => {
    const box = viewport.current?.getBoundingClientRect();
    return box ? { x: event.clientX - box.x - box.width / 2, y: event.clientY - box.y - box.height / 2 } : { x: 0, y: 0 };
  }, []);

  // React's wheel listeners are passive, and this one must stop the page from zooming.
  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1;
      const [dx, dy] = event.shiftKey && event.deltaX === 0 ? [event.deltaY, 0] : [event.deltaX, event.deltaY];
      if (Math.abs(dx) > Math.abs(dy)) send({ type: 'pan', dx: -dx * unit, dy: 0 });
      else send({ type: 'wheel', deltaY: dy * unit, at: fromCentre(event) });
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, [fromCentre]);

  const togglePlay = useCallback(() => {
    if (!video) return;
    if (video.paused) void video.play().catch(() => { /* The control still offers play. */ });
    else video.pause();
  }, [video]);

  const pointers = usePointers(send, fromCentre, () => send({ type: 'close', via: 'pointer' }), togglePlay);

  const onKeyDown = (event: KeyboardEvent) => {
    // BB's own shortcuts must not run behind the lightbox.
    event.stopPropagation();
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target instanceof Element ? event.target : null;
    const handle = (): boolean => {
      if (event.key === 'Escape') { send({ type: 'escape' }); return true; }
      if (isArrow(event.key)) {
        if (target?.matches('input') && !event.shiftKey) return false;
        send({ type: 'arrow', key: event.key, far: event.shiftKey });
        return true;
      }
      if (event.key === ' ') {
        if (target?.closest('button') || event.repeat) return false;
        if (item?.kind === 'video') togglePlay();
        else if (item?.kind === 'diagram') send({ type: 'close', via: 'key' });
        else return false;
        return true;
      }
      if (event.key === '+' || event.key === '=') { send({ type: 'zoom', by: 'in', via: 'key' }); return true; }
      if (event.key === '-' || event.key === '_') { send({ type: 'zoom', by: 'out', via: 'key' }); return true; }
      if (event.key === '0') { send({ type: 'zoom', by: 'fit', via: 'key' }); return true; }
      if (event.key.toLowerCase() === 'm' && video) { video.muted = !video.muted; return true; }
      return false;
    };
    if (handle()) event.preventDefault();
  };

  // The dialog stays until it unmounts, because closing it returns the focus.
  if (!shown || !item) return <dialog ref={dialog} className="mq-lightbox" data-mq-root="" />;
  // The clock in the dock gives a clip's length.
  const facts = item.kind === 'image' && natural ? `${natural.width}×${natural.height}` : item.kind === 'diagram' ? 'Live SVG' : null;
  const about = [labelOf(item), items.length > 1 && `${index + 1} of ${items.length}`, facts].filter(Boolean).join(' · ');
  const showsZoom = item.kind !== 'html' && (item.kind !== 'video' || zoomed);

  return <dialog ref={dialog} className="mq-lightbox" data-mq-root="" data-phase={shown.phase} data-via={request.via} data-kind={item.kind} data-zoomed={zoomed || undefined}
    data-flying={(flying && isReady) || undefined} data-dragging={shown.grab !== null || undefined}
    tabIndex={-1} aria-modal="true" aria-label={item.name} onKeyDown={onKeyDown} onKeyUp={event => event.stopPropagation()}
    onCancel={event => { event.preventDefault(); send({ type: 'escape' }); }}>
    <div className="mq-scrim" />
    <div ref={viewport} className="mq-viewport" {...pointers} onDoubleClick={event => {
      if (event.target !== viewport.current) send({ type: 'doubleClick', at: fromCentre(event) });
    }}>
      <div ref={flight} className="mq-flight" data-ready={isReady || undefined} style={bounds ? { width: bounds.width, height: bounds.height } : undefined}>
        <div ref={zoom} className="mq-zoom" key={item.id}>
          {item.kind === 'image' && <ImageStage item={item} onNatural={onNatural} onFailed={onFailed} />}
          {item.kind === 'video' && <VideoStage item={item} onNatural={onNatural} onFailed={onFailed} onVideo={setVideo} onHolder={onHolder} pressed={pressed} />}
          {item.kind === 'diagram' && <DiagramStage item={item} onNatural={onNatural} onNotice={setNotice} renderDiagram={renderDiagram} />}
          {item.kind === 'html' && <HtmlStage item={item} />}
        </div>
      </div>
      {shown.isFailed && <p className="mq-message" role="alert">{item.name} could not be loaded. The file may have moved or been deleted.</p>}
    </div>
    <div className="mq-top">
      <div className="mq-pill"><b data-file={isFileName(item.name) || undefined}>{item.name}</b>{about && <span>{about}</span>}</div>
      {item.kind === 'diagram' && notice && <div className="mq-pill mq-notice" role="status">{notice}</div>}
    </div>
    <div className="mq-dock" role="group" aria-label="Viewer controls">
      {items.length > 1 && <>
        <button type="button" aria-label="Previous" title="Previous (←)" onClick={() => send({ type: 'go', offset: -1 })}><PreviousIcon /></button>
        <button type="button" aria-label="Next" title="Next (→)" onClick={() => send({ type: 'go', offset: 1 })}><NextIcon /></button>
        <i />
      </>}
      {item.kind === 'video' && <><VideoControls video={video} onToggle={togglePlay} /><i /></>}
      {showsZoom && <>
        <button type="button" aria-label="Zoom out" title="Zoom out (-)" onClick={event => send({ type: 'zoom', by: 'out', via: viaOf(event) })}><ZoomOutIcon /></button>
        <button type="button" className="mq-percent" aria-label={`Zoom ${percentOf(state)}%. Reset`} title={zoomed ? 'Reset zoom (0 or Esc)' : 'Reset zoom (0)'} onClick={event => send({ type: 'zoom', by: 'fit', via: viaOf(event) })}>{percentOf(state)}%</button>
        <button type="button" aria-label="Zoom in" title="Zoom in (+)" onClick={event => send({ type: 'zoom', by: 'in', via: viaOf(event) })}><ZoomInIcon /></button>
        <i />
      </>}
      <button type="button" aria-label="Close" title={zoomed ? 'Close' : 'Close (Esc)'} onClick={event => send({ type: 'close', via: viaOf(event) })}><CloseIcon /></button>
    </div>
    <p className="mq-hidden" aria-live="polite">{items.length > 1 ? `${item.name}, ${index + 1} of ${items.length}` : ''}</p>
  </dialog>;
}

/** Where the media rests on the page at fit. */
function viewportPlace(viewport: Element | null, size: Size | null) {
  const box = viewport?.getBoundingClientRect();
  if (!box || !size) return { x: 0, y: 0, width: 0, height: 0 };
  return { x: box.x + (box.width - size.width) / 2, y: box.y + (box.height - size.height) / 2, width: size.width, height: size.height };
}

/** Writes the view straight to the element, so a drag or a glide renders nothing. */
function usePaintedView(target: { readonly current: HTMLElement | null }, view: ZoomView, motion: 'follow' | 'glide') {
  const painted = useRef(fitView);
  useLayoutEffect(() => {
    const paint = (next: ZoomView) => {
      painted.current = next;
      if (target.current) target.current.style.transform = isMoved(next) ? `translate(${next.x}px, ${next.y}px) scale(${next.scale})` : '';
    };
    const from = painted.current;
    if (motion === 'follow' || prefersReducedMotion()) { paint(view); return; }
    const began = performance.now();
    let frame = 0;
    const tick = (now: number) => {
      const progress = springProgress(now - began, glideMs);
      const mix = (a: number, b: number) => a + (b - a) * progress;
      paint({ scale: mix(from.scale, view.scale), x: mix(from.x, view.x), y: mix(from.y, view.y) });
      if (progress < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [target, view, motion]);
}

/** One finger or the mouse drags, two fingers pinch, and a press that does not move is a click. */
function usePointers(send: (event: Parameters<typeof stepLightbox>[1]) => void, fromCentre: (event: { clientX: number; clientY: number }) => Point,
  onBackdrop: () => void, onMedia: () => void) {
  const down = useRef(new Map<number, Point>());
  const travelled = useRef(0);
  return {
    onPointerDown(event: PointerEvent<HTMLDivElement>) {
      if (event.button !== 0) return;
      const at = fromCentre(event);
      if (down.current.size === 0) travelled.current = 0;
      down.current.set(event.pointerId, at);
      if (down.current.size > 1) down.current.forEach((_, pointer) => send({ type: 'release', pointer }));
      else send({ type: 'grab', pointer: event.pointerId, ...at });
    },
    onPointerMove(event: PointerEvent<HTMLDivElement>) {
      const last = down.current.get(event.pointerId);
      if (!last) return;
      const at = fromCentre(event);
      travelled.current += Math.hypot(at.x - last.x, at.y - last.y);
      const other = [...down.current].find(([pointer]) => pointer !== event.pointerId)?.[1];
      down.current.set(event.pointerId, at);
      if (other) {
        const spread = (point: Point) => Math.max(1, Math.hypot(point.x - other.x, point.y - other.y));
        send({ type: 'wheel', deltaY: -100 * Math.log(spread(at) / spread(last)), at: { x: (at.x + other.x) / 2, y: (at.y + other.y) / 2 } });
      } else if (travelled.current > 3) {
        // Capture only once it is a drag, so a click still reaches the element under it.
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.setPointerCapture(event.pointerId);
        send({ type: 'drag', pointer: event.pointerId, ...at });
      }
    },
    onPointerUp(event: PointerEvent<HTMLDivElement>) {
      down.current.delete(event.pointerId);
      send({ type: 'release', pointer: event.pointerId });
    },
    onPointerCancel(event: PointerEvent<HTMLDivElement>) {
      down.current.delete(event.pointerId);
      send({ type: 'release', pointer: event.pointerId });
    },
    onClick(event: { target: EventTarget; currentTarget: EventTarget }) {
      if (travelled.current > 3) return;
      if (event.target === event.currentTarget) onBackdrop();
      else if (event.target instanceof Element && event.target.closest('.mq-video')) onMedia();
    },
  };
}
