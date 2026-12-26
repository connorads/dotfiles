/** A row waiting for its second press, and when the first press armed it. */
export interface Armed { row: string; at: number }

/** A second press sooner than this is the same gesture as the first, such as a key tapped twice by reflex. */
export const SECOND_PRESS_MS = 400;

export type Press = { go: true } | { go: false; armed: Armed };

/**
 * The lid confirm: a lid session takes a second, deliberate press of the same row unless BB knows
 * the Mac is on mains. A press too soon after the first keeps the row armed from its first press.
 * No short expiry timer: the row stays armed until focus leaves, Escape, or another action, so
 * screen-reader users can hear the full warning before confirming.
 */
export function press(armed: Armed | null, row: string, now: number, onMains: boolean): Press {
  if (onMains) return { go: true };
  if (armed?.row === row) {
    return now - armed.at >= SECOND_PRESS_MS ? { go: true } : { go: false, armed };
  }
  return { go: false, armed: { row, at: now } };
}
