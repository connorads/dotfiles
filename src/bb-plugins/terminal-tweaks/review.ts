import type { Review } from './guard.ts';
import './review.css';

const headings = {
  safe: 'Paste text?',
  tabs: 'Paste tabs?',
  multiline: 'Paste multiple lines?',
  controls: 'Control characters detected',
  breakout: 'Paste terminator detected',
};

export const reviewPaste: Review = ({ kind, text }, signal) => new Promise(resolve => {
  const dialog = document.createElement('dialog');
  dialog.className = 'bb-terminal-review';
  const heading = document.createElement('h2');
  heading.textContent = headings[kind];
  dialog.setAttribute('aria-label', heading.textContent);
  const description = document.createElement('p');
  const replaced = kind === 'controls' || kind === 'breakout';
  description.textContent = (replaced ? 'Control characters have been replaced with visible text. ' : '')
    + (text.includes('\t') ? 'Tabs can trigger shell completion. ' : '')
    + 'Some shells run pasted lines immediately. Check the text before pasting.';
  const preview = document.createElement('pre');
  preview.textContent = text;
  preview.tabIndex = 0;
  const actions = document.createElement('div');
  const cancel = document.createElement('button');
  cancel.textContent = 'Cancel';
  cancel.autofocus = true;
  const paste = document.createElement('button');
  paste.textContent = 'Paste text';
  actions.append(cancel, paste);
  dialog.append(heading, description, preview, actions);
  function dismiss() { finish(false); }
  function finish(accepted: boolean) {
    signal.removeEventListener('abort', dismiss);
    dialog.close();
    dialog.remove();
    resolve(accepted);
  }
  cancel.onclick = dismiss;
  paste.onclick = () => finish(true);
  dialog.oncancel = dismiss;
  signal.addEventListener('abort', dismiss, { once: true });
  document.body.append(dialog);
  dialog.showModal();
});
