/**
 * Decides whether a keydown on `window` answers an approval card. A stray key must never approve a write,
 * so every doubt resolves to "ignore": the buttons still work.
 * The claude-connectors and executor plugins each hold an identical copy. Change both together.
 */
export type ApprovalKeyAction = 'allow-once' | 'allow-thread' | 'always-tool' | 'always-all' | 'deny' | 'close-note';

export type ApprovalKeyEvent = Pick<KeyboardEvent, 'key' | 'defaultPrevented' | 'repeat' | 'isComposing' | 'metaKey' | 'ctrlKey' | 'altKey'>;

export type ApprovalKeyContext = {
  /** The key was typed in this card's own note field. */
  inOwnNote: boolean;
  /** The key was typed in a field, editable content, a menu, a listbox, or a dialog that does not hold this card. */
  inOtherControl: boolean;
  /** A modal that does not hold this card is open. */
  otherModalOpen: boolean;
  /** Approval cards in the document, from every plugin. */
  cards: number;
  cardHasFocus: boolean;
};

const ACTIONS: Readonly<Record<string, ApprovalKeyAction>> = {
  1: 'allow-once', 2: 'allow-thread', 3: 'always-tool', 4: 'always-all', Escape: 'deny',
};

export function approvalKeyAction(event: ApprovalKeyEvent, context: ApprovalKeyContext): ApprovalKeyAction | null {
  // Approvals queue, so a held key would answer the next card too.
  if (event.defaultPrevented || event.repeat || event.isComposing) return null;
  if (event.metaKey || event.ctrlKey || event.altKey) return null;
  if (context.inOwnNote) return event.key === 'Escape' ? 'close-note' : null;
  if (context.inOtherControl || context.otherModalOpen) return null;
  if (context.cards > 1 && !context.cardHasFocus) return null;
  return ACTIONS[event.key] ?? null;
}

const CARDS = '[data-bb-approval-card]';
const MODALS = 'dialog[open], [aria-modal="true"]';
const CONTROLS = [
  'input', 'textarea', 'select', '[contenteditable]:not([contenteditable="false"])', '[role="textbox"]',
  '[role="menu"]', '[role="listbox"]',
].join(', ');
const DIALOGS = 'dialog, [role="dialog"], [role="alertdialog"]';

/** `target` can be `window` or `document`, which have no `closest`. */
function inOtherControl(target: EventTarget | null, card: Element): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest(CONTROLS) !== null) return true;
  const dialog = target.closest(DIALOGS);
  return dialog !== null && !dialog.contains(card);
}

export function readApprovalKeyContext(
  target: EventTarget | null,
  card: Element,
  note: Element | null,
  doc: Pick<Document, 'activeElement' | 'querySelectorAll'> = document,
): ApprovalKeyContext {
  return {
    inOwnNote: note !== null && target === note,
    inOtherControl: inOtherControl(target, card),
    otherModalOpen: Array.from(doc.querySelectorAll(MODALS)).some(modal => !modal.contains(card)),
    cards: doc.querySelectorAll(CARDS).length,
    cardHasFocus: card.contains(doc.activeElement),
  };
}
