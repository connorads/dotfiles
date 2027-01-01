/**
 * Keeps page work out of a streaming reply. The first change closes the gate. Work runs once the page has
 * been quiet for a moment, or after a limit when it never is.
 */
export type GateState = { readonly phase: 'open' } | { readonly phase: 'closed'; readonly since: number; readonly last: number };
export type GateEvent = { type: 'mutation'; now: number } | { type: 'ran' };

export const openGate: GateState = { phase: 'open' };
const quietMs = 200;
const limitMs = 2000;

export function stepGate(state: GateState, event: GateEvent): GateState {
  if (event.type === 'ran') return openGate;
  return { phase: 'closed', since: state.phase === 'closed' ? state.since : event.now, last: event.now };
}

export function dueAt(state: GateState): number | null {
  return state.phase === 'open' ? null : Math.min(state.last + quietMs, state.since + limitMs);
}
