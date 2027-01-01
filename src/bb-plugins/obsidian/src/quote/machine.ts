/** When the Quote toolbar shows over a note selection. The caller owns the timers and reads the selection. */

/** How long a selection must hold still before the toolbar reads it. */
export const QUOTE_SETTLE_MS = 150;
/** How long the result of a quote stays up. */
export const QUOTE_CONFIRM_MS = 1600;

export interface QuoteOffer {
  /** Tells one selection from another, across re-renders of the same note. */
  readonly ident: string;
  readonly text: string;
  readonly truncated: boolean;
  /** Selected from the end towards the start. */
  readonly backward: boolean;
  /** The absolute path of the note the text belongs to, which may be an embedded one. */
  readonly source: string;
}

export type QuoteOutcome = 'quoted' | 'copied' | 'failed';

type Idle = { readonly phase: 'idle' };
type Dismissed = { readonly phase: 'dismissed'; readonly ident: string };

export type QuoteState =
  | Idle
  /** The pointer is still selecting. */
  | { readonly phase: 'pressing' }
  /** Nothing is on offer, because the last text read may no longer be what is selected. */
  | { readonly phase: 'settling'; readonly dismissed: string | null }
  | { readonly phase: 'shown'; readonly offer: QuoteOffer }
  /** Closed for this selection until it changes or clears. */
  | Dismissed
  | {
      readonly phase: 'confirmed';
      readonly offer: QuoteOffer;
      readonly outcome: QuoteOutcome;
      readonly next: Idle | Dismissed;
    };

export type QuoteEvent =
  | { type: 'dragging' }
  | { type: 'changed' }
  | { type: 'cleared' }
  | { type: 'settled'; offer: QuoteOffer | null }
  | { type: 'escape' }
  | { type: 'delivered'; ident: string; outcome: QuoteOutcome }
  | { type: 'expired' };

export const idleQuote: Idle = { phase: 'idle' };

/** The offer the toolbar draws, or null while it is closed. */
export function visibleOffer(state: QuoteState): QuoteOffer | null {
  return state.phase === 'shown' || state.phase === 'confirmed' ? state.offer : null;
}

/** The `ident` of the selection that stays closed, if any. */
function dismissedIdent(state: QuoteState): string | null {
  switch (state.phase) {
    case 'dismissed':
      return state.ident;
    case 'settling':
      return state.dismissed;
    case 'confirmed':
      return dismissedIdent(state.next);
    case 'idle':
    case 'pressing':
    case 'shown':
      return null;
  }
}

/** An event that does not apply returns the same state. Each `changed` returns a new one, which restarts the wait. */
export function stepQuote(state: QuoteState, event: QuoteEvent): QuoteState {
  switch (event.type) {
    case 'dragging':
      return state.phase === 'pressing' ? state : { phase: 'pressing' };
    case 'changed':
      return { phase: 'settling', dismissed: dismissedIdent(state) };
    case 'cleared':
      if (state.phase === 'confirmed') return { ...state, next: idleQuote };
      return state.phase === 'idle' ? state : idleQuote;
    case 'settled':
      if (state.phase !== 'settling') return state;
      if (!event.offer) return idleQuote;
      if (event.offer.ident === state.dismissed) return { phase: 'dismissed', ident: state.dismissed };
      return { phase: 'shown', offer: event.offer };
    case 'escape': {
      const offer = visibleOffer(state);
      return offer ? { phase: 'dismissed', ident: offer.ident } : state;
    }
    case 'delivered': {
      const offer = visibleOffer(state);
      if (offer?.ident !== event.ident) return state;
      return { phase: 'confirmed', offer, outcome: event.outcome, next: { phase: 'dismissed', ident: event.ident } };
    }
    case 'expired':
      return state.phase === 'confirmed' ? state.next : state;
  }
}
