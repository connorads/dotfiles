import { useEffect, useLayoutEffect, useReducer, useRef, useState, type MouseEvent, type RefObject } from 'react';
import { experimental_copyToClipboard, useComposer, useComposers } from '@get-bb/plugin-sdk/app';
import {
  QUOTE_CONFIRM_MS,
  QUOTE_SETTLE_MS,
  idleQuote,
  stepQuote,
  visibleOffer,
  type QuoteOffer,
  type QuoteOutcome,
} from '../quote/machine.ts';
import { placeToolbar } from '../quote/place.ts';
import { deliverQuote, formatQuote, quoteSourcePath } from '../quote/quote.ts';
import { rangeBounds, readOffer, selectedRange, visibleBounds } from '../quote/selection.ts';

const FALLBACK_LINE_HEIGHT = 24;

const OUTCOME_TEXT: Record<QuoteOutcome, string> = {
  quoted: 'Quoted in chat',
  copied: 'Quote copied',
  failed: 'Could not copy the quote',
};

export interface QuoteToolbarProps {
  /** The positioned element the toolbar is drawn in, so that it scrolls with the note. */
  rootRef: RefObject<HTMLElement | null>;
  /** The note body, marked with its `data-obs-source`. Selections that start elsewhere are ignored. */
  articleRef: RefObject<HTMLElement | null>;
  /** Sources inside it are named relative to it. */
  workspaceRoot: string | null;
}

/** A Quote button over the settled text selection in a note. */
export function QuoteToolbar({ rootRef, articleRef, workspaceRoot }: QuoteToolbarProps) {
  const [state, dispatch] = useReducer(stepQuote, idleQuote);

  useEffect(() => {
    const article = articleRef.current;
    if (!article) return;
    const doc = article.ownerDocument;
    const listeners = new AbortController();
    const { signal } = listeners;
    let pressed = false;

    const report = () => {
      if (!selectedRange(article)) dispatch({ type: 'cleared' });
      else dispatch({ type: pressed ? 'dragging' : 'changed' });
    };
    const release = () => {
      if (!pressed) return;
      pressed = false;
      report();
    };

    doc.addEventListener('selectionchange', report, { signal });
    article.addEventListener('pointerdown', event => { pressed = event.button === 0; }, { signal });
    window.addEventListener('pointerup', release, { signal });
    window.addEventListener('pointercancel', release, { signal });
    return () => listeners.abort();
  }, [articleRef]);

  // Every change makes a new settling state, so this restarts the wait each time.
  useEffect(() => {
    if (state.phase === 'settling') {
      const timer = setTimeout(() => {
        const article = articleRef.current;
        dispatch({ type: 'settled', offer: article && readOffer(article) });
      }, QUOTE_SETTLE_MS);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [state, articleRef]);

  // Not keyed on the whole state: moving focus to the composer clears the selection and must not extend the message.
  const isConfirmed = state.phase === 'confirmed';
  useEffect(() => {
    if (!isConfirmed) return;
    const timer = setTimeout(() => dispatch({ type: 'expired' }), QUOTE_CONFIRM_MS);
    return () => clearTimeout(timer);
  }, [isConfirmed]);

  const offer = visibleOffer(state);
  const canDismiss = offer !== null && !isConfirmed;
  useEffect(() => {
    if (!canDismiss) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      dispatch({ type: 'escape' });
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [canDismiss]);

  if (!offer) return null;
  return (
    <QuoteBar
      key={offer.ident}
      offer={offer}
      outcome={state.phase === 'confirmed' ? state.outcome : null}
      rootRef={rootRef}
      articleRef={articleRef}
      workspaceRoot={workspaceRoot}
      onStale={() => dispatch({ type: 'changed' })}
      onDelivered={outcome => dispatch({ type: 'delivered', ident: offer.ident, outcome })}
    />
  );
}

interface QuoteBarProps extends QuoteToolbarProps {
  offer: QuoteOffer;
  outcome: QuoteOutcome | null;
  /** The selection is no longer the one on offer. */
  onStale: () => void;
  onDelivered: (outcome: QuoteOutcome) => void;
}

function QuoteBar({ offer, outcome, rootRef, articleRef, workspaceRoot, onStale, onDelivered }: QuoteBarProps) {
  const barRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const composer = useComposer();
  // On a page without a composer, `useComposer` still returns the route's draft, where a quote would land unseen.
  const isComposerOnScreen = useComposers().some(({ key }) => key === composer.key);

  useLayoutEffect(() => {
    const root = rootRef.current;
    const article = articleRef.current;
    const bar = barRef.current;
    if (!root || !article || !bar) return;

    const place = () => {
      const range = selectedRange(article);
      if (!range) return;
      const view = visibleBounds(root);
      const size = bar.getBoundingClientRect();
      const { left, top } = placeToolbar({
        selection: rangeBounds(range, view),
        view,
        size,
        lineHeight: parseFloat(getComputedStyle(article).lineHeight) || FALLBACK_LINE_HEIGHT,
        backward: offer.backward,
      });
      const origin = root.getBoundingClientRect();
      setPosition({ left: left - origin.left, top: top - origin.top });
    };

    place();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(place);
    observer.observe(root);
    observer.observe(bar);
    return () => observer.disconnect();
  }, [rootRef, articleRef, offer]);

  const quote = async (event: MouseEvent<HTMLButtonElement>) => {
    // `selectionchange` arrives a task after the selection moves, so a click can come first.
    if (!articleRef.current || readOffer(articleRef.current)?.ident !== offer.ident) {
      onStale();
      return;
    }
    const bare = event.altKey;
    const path = quoteSourcePath(offer.source, workspaceRoot);
    const result = await deliverQuote(
      formatQuote(offer.text, bare ? { kind: 'bare' } : { kind: 'sourced', path }),
      {
        insert: isComposerOnScreen ? text => composer.insert(text, { at: 'end', block: true }) : null,
        copy: text => experimental_copyToClipboard({ text }),
      },
    );
    onDelivered(result);
    if (result === 'quoted' && !bare) composer.focus();
  };

  const label = isComposerOnScreen ? 'Quote' : 'Copy quote';
  return (
    <div
      ref={barRef}
      role="toolbar"
      aria-label="Quote selection"
      className="obs-quote-bar"
      style={position ?? { left: 0, top: 0, visibility: 'hidden' }}
      // A press would otherwise clear the selection and take focus from the composer.
      onPointerDown={event => event.preventDefault()}
      onMouseDown={event => event.preventDefault()}
    >
      {outcome ? (
        <span role="status" className="obs-quote-status">
          {OUTCOME_TEXT[outcome]}
        </span>
      ) : (
        <>
          {offer.truncated && <span className="obs-quote-note">Long selection, shortened</span>}
          <button
            type="button"
            className="obs-quote-btn"
            title={`${isComposerOnScreen ? 'Quote in chat with its source' : 'Copy as a quote with its source'}. Alt+click for the quote alone.`}
            onClick={event => void quote(event)}
          >
            {label}
          </button>
        </>
      )}
    </div>
  );
}
