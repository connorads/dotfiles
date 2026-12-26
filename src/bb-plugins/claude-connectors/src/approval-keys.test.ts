import assert from 'node:assert/strict';
import { test } from 'node:test';
import { approvalKeyAction, readApprovalKeyContext, type ApprovalKeyContext, type ApprovalKeyEvent } from './approval-keys.ts';

const press = (key: string, extra: Partial<ApprovalKeyEvent> = {}): ApprovalKeyEvent => ({
  key, defaultPrevented: false, repeat: false, isComposing: false, metaKey: false, ctrlKey: false, altKey: false, ...extra,
});
const page: ApprovalKeyContext = { inOwnNote: false, inOtherControl: false, otherModalOpen: false, cards: 1, cardHasFocus: false };

test('one visible card answers 1 to 4 and Escape with focus elsewhere on the page', () => {
  assert.equal(approvalKeyAction(press('1'), page), 'allow-once');
  assert.equal(approvalKeyAction(press('2'), page), 'allow-thread');
  assert.equal(approvalKeyAction(press('3'), page), 'always-tool');
  assert.equal(approvalKeyAction(press('4'), page), 'always-all');
  assert.equal(approvalKeyAction(press('Escape'), page), 'deny');
  assert.equal(approvalKeyAction(press('5'), page), null);
  assert.equal(approvalKeyAction(press('Enter'), page), null);
});

test('handled, repeating, composing and modified keys never answer a card', () => {
  for (const extra of [
    { defaultPrevented: true }, { repeat: true }, { isComposing: true }, { metaKey: true }, { ctrlKey: true }, { altKey: true },
  ]) {
    for (const key of ['1', '4', 'Escape']) {
      assert.equal(approvalKeyAction(press(key, extra), page), null, `${key} ${JSON.stringify(extra)}`);
      assert.equal(approvalKeyAction(press(key, extra), { ...page, inOwnNote: true }), null, `note ${key} ${JSON.stringify(extra)}`);
    }
  }
});

test('keys typed in a field, dialog, menu or list belong to that control', () => {
  for (const key of ['1', '2', '3', '4', 'Escape']) assert.equal(approvalKeyAction(press(key), { ...page, inOtherControl: true }), null);
});

test('an open modal elsewhere keeps its keys, including Escape', () => {
  for (const key of ['1', 'Escape']) assert.equal(approvalKeyAction(press(key), { ...page, otherModalOpen: true }), null);
});

test('with several cards only the focused one answers', () => {
  assert.equal(approvalKeyAction(press('1'), { ...page, cards: 2 }), null);
  assert.equal(approvalKeyAction(press('Escape'), { ...page, cards: 2 }), null);
  assert.equal(approvalKeyAction(press('1'), { ...page, cards: 2, cardHasFocus: true }), 'allow-once');
});

test('Escape in the card\'s own note closes the note, and digits there are text', () => {
  const note = { ...page, inOwnNote: true, cardHasFocus: true };
  assert.equal(approvalKeyAction(press('Escape'), note), 'close-note');
  assert.equal(approvalKeyAction(press('1'), note), null);
});

/** Just enough of an element for `closest`, `contains` and `querySelectorAll`. */
class FakeElement {
  tag: string;
  attrs: Record<string, string>;
  parent: FakeElement | null;
  constructor(tag: string, attrs: Record<string, string> = {}, parent: FakeElement | null = null) {
    this.tag = tag; this.attrs = attrs; this.parent = parent;
  }
  matches(selectors: string): boolean {
    return selectors.split(',').map(s => s.trim()).some(selector => {
      const rejected = [...selector.matchAll(/:not\(\[([\w-]+)="([^"]*)"\]\)/g)];
      const rest = selector.replace(/:not\([^)]*\)/g, '');
      const tag = /^[a-z]+/.exec(rest)?.[0];
      const wanted = [...rest.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)];
      return (!tag || tag === this.tag)
        && wanted.every(([, name, value]) => name! in this.attrs && (value === undefined || this.attrs[name!] === value))
        && rejected.every(([, name, value]) => this.attrs[name!] !== value);
    });
  }
  closest(selectors: string): FakeElement | null {
    return this.matches(selectors) ? this : this.parent?.closest(selectors) ?? null;
  }
  contains(other: FakeElement | null): boolean {
    return other !== null && (other === this || this.contains(other.parent));
  }
}

function context(target: unknown, { extra = [], active = null, card, note = null }: {
  extra?: FakeElement[]; active?: FakeElement | null; card: FakeElement; note?: FakeElement | null;
}) {
  const previous = Reflect.get(globalThis, 'Element');
  Reflect.set(globalThis, 'Element', FakeElement);
  try {
    const all = [card, ...extra];
    const doc = { activeElement: active, querySelectorAll: (selectors: string) => all.filter(e => e.matches(selectors)) };
    return Reflect.apply(readApprovalKeyContext, undefined, [target, card, note, doc]) as ApprovalKeyContext;
  } finally {
    Reflect.set(globalThis, 'Element', previous);
  }
}

test('reading the page accepts a target that is not an element, such as window', () => {
  const card = new FakeElement('div', { 'data-bb-approval-card': '' });
  assert.deepEqual(context({}, { card }), page);
  assert.deepEqual(context(null, { card }), page);
});

test('reading the page finds fields, editable content, dialogs, menus and lists around the target', () => {
  const card = new FakeElement('div', { 'data-bb-approval-card': '' });
  for (const holder of [
    new FakeElement('input'), new FakeElement('textarea'), new FakeElement('select'),
    new FakeElement('div', { contenteditable: 'true' }), new FakeElement('div', { contenteditable: '' }),
    new FakeElement('div', { contenteditable: 'plaintext-only' }), new FakeElement('div', { role: 'textbox' }),
    new FakeElement('dialog'), new FakeElement('div', { role: 'dialog' }), new FakeElement('div', { role: 'alertdialog' }),
    new FakeElement('div', { role: 'menu' }), new FakeElement('div', { role: 'listbox' }),
  ]) {
    const inner = new FakeElement('span', {}, holder);
    assert.equal(context(inner, { card }).inOtherControl, true, JSON.stringify([holder.tag, holder.attrs]));
  }
  assert.equal(context(new FakeElement('div', { contenteditable: 'false' }), { card }).inOtherControl, false);
  assert.equal(context(new FakeElement('button', {}, card), { card }).inOtherControl, false);
});

test('reading the page tells the card\'s own note from another field', () => {
  const card = new FakeElement('div', { 'data-bb-approval-card': '' });
  const note = new FakeElement('input', {}, card);
  assert.equal(context(note, { card, note, active: note }).inOwnNote, true);
  assert.equal(context(new FakeElement('input'), { card, note }).inOwnNote, false);
  assert.equal(context(new FakeElement('input'), { card }).inOwnNote, false);
});

test('reading the page counts cards and ignores a modal that holds the card', () => {
  const modal = new FakeElement('div', { 'aria-modal': 'true' });
  const card = new FakeElement('div', { 'data-bb-approval-card': '' }, modal);
  const button = new FakeElement('button', {}, card);
  assert.equal(context(null, { card, extra: [modal] }).otherModalOpen, false);
  assert.equal(context(null, { card, extra: [new FakeElement('dialog', { open: '' })] }).otherModalOpen, true);
  assert.equal(context(null, { card, extra: [new FakeElement('dialog')] }).otherModalOpen, false);
  const other = new FakeElement('div', { 'data-bb-approval-card': '' });
  assert.deepEqual(context(button, { card, extra: [other], active: button }), { ...page, cards: 2, cardHasFocus: true });
});

test('a dialog that holds the card leaves its keys alone, and any other dialog, field or menu does not', () => {
  for (const host of [
    new FakeElement('dialog', { open: '' }), new FakeElement('div', { role: 'dialog', 'aria-modal': 'true' }),
    new FakeElement('div', { role: 'alertdialog', 'aria-modal': 'true' }),
  ]) {
    const name = JSON.stringify([host.tag, host.attrs]);
    const card = new FakeElement('div', { 'data-bb-approval-card': '' }, host);
    const button = new FakeElement('button', {}, card);
    const read = context(button, { card, extra: [host], active: button });
    assert.deepEqual(read, { ...page, cardHasFocus: true }, name);
    assert.equal(approvalKeyAction(press('1'), read), 'allow-once', name);
    assert.equal(approvalKeyAction(press('Escape'), read), 'deny', name);

    const field = new FakeElement('input', {}, card);
    assert.equal(context(field, { card, extra: [host], active: field }).inOtherControl, true, `field in ${name}`);
    const menu = new FakeElement('div', { role: 'menu' }, host);
    assert.equal(context(new FakeElement('span', {}, menu), { card, extra: [host] }).inOtherControl, true, `menu in ${name}`);
    const nested = new FakeElement('div', { role: 'dialog' }, host);
    assert.equal(context(new FakeElement('button', {}, nested), { card, extra: [host] }).inOtherControl, true, `dialog in ${name}`);
  }
});
