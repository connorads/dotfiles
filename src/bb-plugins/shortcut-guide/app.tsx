import { useSyncExternalStore } from 'react';
import { definePluginApp, type PluginThreadActionRegistration } from '@get-bb/plugin-sdk/app';
import { ShortcutPopover } from './popover.tsx';
import './app.css';

interface Open { focus: readonly HTMLElement[]; instant: boolean }
let opened: Open | null = null;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }
export function close() { opened = null; listeners.forEach(listener => listener()); }
/** The focused element, then the button that opened each menu around it. BB unmounts a menu once its item runs. */
function focusTargets(): HTMLElement[] {
  const targets: HTMLElement[] = [];
  let element = document.activeElement;
  while (element instanceof HTMLElement && !targets.includes(element)) {
    targets.push(element);
    const menu = element.closest('[role="menu"], [role="dialog"]')?.id;
    element = Array.from(document.querySelectorAll('[aria-controls]')).find(trigger => menu && trigger.getAttribute('aria-controls') === menu) ?? null;
  }
  return targets;
}
function toggle(instant: boolean) {
  if (opened) { close(); return; }
  opened = { focus: focusTargets(), instant };
  listeners.forEach(listener => listener());
}
function Overlay() {
  const open = useSyncExternalStore(subscribe, () => opened);
  return open ? <ShortcutPopover returnFocus={open.focus} instant={open.instant} onClose={close} /> : null;
}
// The pinned SDK types have no `placement`, which BB 0.51 reads. Without it the action joins every thread menu instead.
const headerAction = {
  id: 'guide', title: 'Shortcut guide', icon: 'Keyboard', group: 'shortcut-guide', placement: 'header',
  item: () => ({ label: 'Shortcuts', detail: 'Shortcut guide (⌥/)', icon: 'Keyboard', run: () => toggle(false) }),
} satisfies PluginThreadActionRegistration & { placement: 'header' };

export default definePluginApp(app => {
  app.slots.experimental_appOverlay({ id: 'guide', component: Overlay });
  app.slots.experimental_threadAction(headerAction);
  app.commands.register({ id: 'toggle', title: 'Show shortcut guide', defaultShortcut: { key: '/', alt: true }, run: () => toggle(true) });
});
