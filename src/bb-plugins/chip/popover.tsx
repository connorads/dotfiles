import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type DialogHTMLAttributes, type ReactNode, type Ref } from 'react';
import { useBrowserDimmingModal } from './browser-dimming.ts';
import './elevation.css';
import './popover.css';

/**
 * Where the chip sat when the popover opened. Null centres the popover near the top.
 * With `top`, the popover can open above a chip that sits low on screen.
 */
type ChipAnchor = { right: number; bottom: number; top?: number } | null;
/** `bottom`, when set, pins the panel's bottom edge that far above the window's bottom, and `top` is ignored. */
type PopoverPlacement = { top: number; left: number; width: number; origin: string; bottom?: number };

const margin = 12;
const gap = 8;
/** The height a popover needs below its chip to stay there, whatever the room above. */
const minRoom = 280;
/** The least height worth pinning beside a chip. With less, the panel leaves the chip and takes the visible window. */
const minPinned = 160;

type Span = { top: number; bottom: number };

/** The part of the window that shows, in the window's own coordinates: an on-screen keyboard covers the rest. */
function visibleSpan(): Span {
  const viewport = window.visualViewport;
  // A pinch zoom shrinks the visual viewport too, but covers nothing.
  if (!viewport || viewport.scale !== 1) return { top: 0, bottom: window.innerHeight };
  return { top: viewport.offsetTop, bottom: viewport.offsetTop + viewport.height };
}

/** Where a popover without a usable chip starts: a tenth of the way down what shows. */
function freeTop(visible: Span) {
  return Math.max(visible.top + margin, Math.round(visible.top + (visible.bottom - visible.top) * 0.1));
}

/**
 * Right edge on the chip's right edge, 8 px below it. Opens above only when less than `minRoom` is left below and
 * there is more above. Only the chip's place decides the side, so content that grows never moves the popover across.
 */
function placeUnder(anchor: ChipAnchor, width: number, visible: Span): PopoverPlacement {
  const w = Math.min(width, window.innerWidth - margin * 2);
  if (!anchor) return { width: w, top: freeTop(visible), left: (window.innerWidth - w) / 2, origin: 'top center' };
  const left = Math.min(Math.max(margin, anchor.right - w), window.innerWidth - w - margin);
  const top = anchor.bottom + gap;
  const below = visible.bottom - top - margin;
  if (anchor.top !== undefined && below < minRoom && anchor.top - gap - visible.top - margin > below) {
    return { width: w, top, bottom: window.innerHeight - anchor.top + gap, left, origin: `${anchor.right - left}px 100%` };
  }
  return { width: w, top, left, origin: `${anchor.right - left}px 0` };
}

/**
 * The dialog's style for a placement, with the pinned edge and the height kept inside what shows. This holds for
 * `place` too, which may know nothing of keyboards.
 */
function fitToView({ top, bottom, left, width, origin }: PopoverPlacement, visible: Span) {
  const first = visible.top + margin;
  const last = visible.bottom - margin;
  if (bottom === undefined) {
    const start = Math.max(top, first);
    if (last - start >= minPinned) return { left, width, top: start, maxHeight: last - start, transformOrigin: origin };
  } else {
    const end = Math.min(window.innerHeight - bottom, last);
    if (end - first >= minPinned) return { left, width, bottom: window.innerHeight - end, maxHeight: end - first, transformOrigin: origin };
  }
  const start = freeTop(visible);
  return { left, width, top: start, maxHeight: Math.max(0, last - start), transformOrigin: 'top center' };
}

/** A pointer event on the dialog itself, outside its box: the ::backdrop. */
function onBackdrop(event: { target: EventTarget; currentTarget: HTMLDialogElement; clientX: number; clientY: number }) {
  if (event.target !== event.currentTarget) return false;
  const box = event.currentTarget.getBoundingClientRect();
  return event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom;
}

type ChipPopoverProps = Omit<DialogHTMLAttributes<HTMLDialogElement>, 'open' | 'style' | 'onCancel' | 'onPointerDown'> & {
  ref?: Ref<HTMLDialogElement>;
  'aria-label': string;
  /** The chip that opens the popover. Placement follows it, and focus returns to it on close. */
  trigger: () => HTMLElement | null;
  /** Where the chip was at open time, for when `trigger` finds no chip. */
  anchor: ChipAnchor;
  width: number;
  /** Opened by keyboard: no entrance, so a shortcut used all day feels instant. */
  instant?: boolean;
  /** Replaces the placement under the chip, for a popover with a second layout. */
  place?: () => PopoverPlacement;
  panelClassName?: string;
  onClose: () => void;
  /** Escape's action when it does more than close, such as leaving a sub-screen. Defaults to `onClose`. */
  onEscape?: () => void;
  children: ReactNode;
};

/**
 * A chip's pop-up: a modal <dialog> under the chip. aria-modal sets BB's `modalOpen`,
 * which BB does not derive from showModal(). Other keys stop here so BB's global shortcuts
 * ignore them; Escape goes on to the dialog's cancel.
 */
export function ChipPopover({ ref, trigger, anchor, width, instant, place, panelClassName, onClose, onEscape, onKeyDown, onClick, className, children, ...dialog }: ChipPopoverProps) {
  useBrowserDimmingModal(true);
  const element = useRef<HTMLDialogElement>(null);
  const pressedBackdrop = useRef(false);
  useImperativeHandle(ref, () => element.current!, []);
  useLayoutEffect(() => {
    const node = element.current;
    node?.showModal();
    // A focused control that unmounts, turns disabled or hides, such as a sub-screen's input or a Save button
    // during a save, drops focus to <body>, where keys miss the key guard and the plugin's shortcuts. Keep focus on
    // the dialog instead. Not when focus leaves a control that is still usable, such as Tab out of the page.
    const keepFocus = () => {
      if (node?.open && (!document.activeElement || document.activeElement === document.body)) node.focus({ preventScroll: true });
    };
    const lostControl = (event: FocusEvent) => {
      const lost = event.target as HTMLElement;
      if (event.relatedTarget === null && (lost.matches(':disabled') || lost.closest('[inert]') || lost.checkVisibility?.() === false)) keepFocus();
    };
    // Removal fires no focusout in some engines, hence the observer as well.
    const removals = new MutationObserver(keepFocus);
    if (node) removals.observe(node, { childList: true, subtree: true });
    node?.addEventListener('focusout', lostControl);
    return () => {
      removals.disconnect();
      node?.removeEventListener('focusout', lostControl);
      // Return focus only from the popover: an action that moved it elsewhere keeps it there.
      const active = document.activeElement;
      const restore = !active || active === document.body || (node?.contains(active) ?? false);
      node?.close();
      if (restore) trigger()?.focus({ preventScroll: true });
    };
  }, []);
  const [, relayout] = useState(0);
  useEffect(() => {
    const resize = () => relayout(count => count + 1);
    // The on-screen keyboard resizes or pans the visual viewport only; the window stays as it was.
    const viewport = window.visualViewport;
    window.addEventListener('resize', resize);
    viewport?.addEventListener('resize', resize);
    viewport?.addEventListener('scroll', resize);
    return () => {
      window.removeEventListener('resize', resize);
      viewport?.removeEventListener('resize', resize);
      viewport?.removeEventListener('scroll', resize);
    };
  }, []);
  const visible = visibleSpan();
  const style = fitToView(place?.() ?? placeUnder(trigger()?.getBoundingClientRect() ?? anchor, width, visible), visible);

  return <dialog tabIndex={-1} {...dialog} ref={element} className={className ? `bbp-popover ${className}` : 'bbp-popover'} aria-modal="true"
    data-instant={instant || undefined}
    // Plugins size their own lists from the panel's top.
    style={{ ...style, ...style.top !== undefined && { '--bbp-popover-top': `${style.top}px` } }}
    onKeyDown={event => {
      if (event.key !== 'Escape') event.stopPropagation();
      onKeyDown?.(event);
    }}
    onCancel={event => { event.preventDefault(); (onEscape ?? onClose)(); }}
    // Close on the backdrop click, not the press: closing on press lets the rest of a tap land on whatever lies
    // under the backdrop, such as the chip, which then reopens the popover.
    onPointerDown={event => { pressedBackdrop.current = onBackdrop(event); }}
    onClick={event => {
      onClick?.(event);
      if (pressedBackdrop.current && onBackdrop(event)) onClose();
      pressedBackdrop.current = false;
    }}>
    <div className={panelClassName ? `bbp-popover-panel ${panelClassName}` : 'bbp-popover-panel'}>{children}</div>
  </dialog>;
}
