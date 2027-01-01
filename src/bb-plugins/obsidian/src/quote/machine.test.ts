import { describe, expect, it } from 'vitest';
import { idleQuote, stepQuote, visibleOffer, type QuoteEvent, type QuoteOffer, type QuoteState } from './machine.ts';

const offer = (ident: string): QuoteOffer => ({ ident, text: `Text ${ident}`, truncated: false, backward: false, source: '/synthetic/vault/alpha.md' });
const run = (events: QuoteEvent[], from: QuoteState = idleQuote) => events.reduce(stepQuote, from);
const showing = (ident: string) => run([{ type: 'changed' }, { type: 'settled', offer: offer(ident) }]);
const dismissed = (ident: string) => run([{ type: 'escape' }], showing(ident));

describe('stepQuote', () => {
  it('shows nothing until a changed selection settles', () => {
    const settling = run([{ type: 'changed' }]);
    expect(settling.phase).toBe('settling');
    expect(visibleOffer(settling)).toBeNull();
    expect(visibleOffer(showing('a'))).toEqual(offer('a'));
  });

  it('returns a new settling state for each change, so the wait restarts', () => {
    const first = run([{ type: 'changed' }]);
    expect(run([{ type: 'changed' }], first)).not.toBe(first);
  });

  it('withdraws the last offer while a new selection settles', () => {
    const settling = run([{ type: 'changed' }], showing('a'));
    expect(visibleOffer(settling)).toBeNull();
    expect(run([{ type: 'delivered', ident: 'a', outcome: 'quoted' }], settling)).toBe(settling);
  });

  it('hides while the pointer is still selecting', () => {
    expect(run([{ type: 'dragging' }], showing('a')).phase).toBe('pressing');
  });

  it('stays closed for the selection Escape dismissed, however often it is reported', () => {
    const again: QuoteEvent[] = [{ type: 'changed' }, { type: 'settled', offer: offer('a') }];
    const state = run([...again, ...again], dismissed('a'));
    expect(visibleOffer(state)).toBeNull();
  });

  it('opens again for another selection, or for the same one after it cleared', () => {
    expect(visibleOffer(run([{ type: 'changed' }, { type: 'settled', offer: offer('b') }], dismissed('a')))).toEqual(offer('b'));
    expect(
      visibleOffer(run([{ type: 'cleared' }, { type: 'changed' }, { type: 'settled', offer: offer('a') }], dismissed('a'))),
    ).toEqual(offer('a'));
  });

  it('ignores a settle that no longer applies and an Escape with nothing open', () => {
    expect(run([{ type: 'settled', offer: offer('a') }])).toBe(idleQuote);
    expect(run([{ type: 'escape' }])).toBe(idleQuote);
  });

  it('closes when the settled selection holds nothing to quote', () => {
    expect(run([{ type: 'changed' }, { type: 'settled', offer: null }], showing('a')).phase).toBe('idle');
  });

  it('confirms a delivery even when focus moves to the composer and clears the selection', () => {
    const confirmed = run([{ type: 'delivered', ident: 'a', outcome: 'quoted' }], showing('a'));
    expect(confirmed).toMatchObject({ phase: 'confirmed', outcome: 'quoted' });

    const cleared = run([{ type: 'cleared' }], confirmed);
    expect(cleared.phase).toBe('confirmed');
    expect(run([{ type: 'expired' }], cleared).phase).toBe('idle');
  });

  it('does not offer the quoted selection again while it stays selected', () => {
    const state = run(
      [{ type: 'delivered', ident: 'a', outcome: 'copied' }, { type: 'expired' }, { type: 'changed' }, { type: 'settled', offer: offer('a') }],
      showing('a'),
    );
    expect(state).toEqual({ phase: 'dismissed', ident: 'a' });
  });

  it('drops a delivery for a selection the toolbar has left', () => {
    const state = showing('b');
    expect(run([{ type: 'delivered', ident: 'a', outcome: 'copied' }], state)).toBe(state);
  });
});
