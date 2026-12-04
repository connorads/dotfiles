// No SDK slot hides only BB's model picker or an ACP mode menu; replacing the whole composer is the
// alternative. Both selectors follow BB's bundled composer markup, so a markup change shows the native
// control again rather than hiding anything else.
export const NATIVE_PICKER = '[data-promptbox-standard-actions] > button[aria-label^="Provider, model and reasoning"]';
export const REDUNDANT_ANTIGRAVITY_MODE =
  '[data-promptbox-shell]:has(button[data-antigravity-mode-redundant]) button[aria-label="Agent options"]:not(:has([title="Mode: Plan"]))';
const OWNER = 'hide-native-picker';

export function hideNativePicker(doc: Document): () => void {
  const existing = doc.head.querySelector<HTMLStyleElement>(`style[data-agent-switcher="${OWNER}"]`);
  if (existing) return () => {};
  const style = doc.createElement('style');
  style.dataset.agentSwitcher = OWNER;
  style.textContent = `${NATIVE_PICKER} { display: none !important; }\n${REDUNDANT_ANTIGRAVITY_MODE} { display: none !important; }`;
  doc.head.append(style);
  return () => { style.remove(); };
}
