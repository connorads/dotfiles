import { definePluginApp, experimental_copyToClipboard } from '@get-bb/plugin-sdk/app';
import { guardPastes } from './guard.ts';
import { trackMarks } from './marks.ts';
import { reviewPaste } from './review.ts';
import { mountTouchKeys } from './touch.ts';
import { supportsTweaks, tweak, watchTerminals } from './xterm.ts';
import './app.css';

const writeClipboard = (text: string) => { void experimental_copyToClipboard({ text }); };

function supportsPaste(term: object): term is { paste(text: string): void } {
  return 'paste' in term && typeof term.paste === 'function';
}

export default definePluginApp(app => {
  app.contentScripts.register({
    id: 'kitty-like-terminal',
    mount({ signal }) {
      const clear = watchTerminals((element, { term, replaying }) => {
        if (!supportsTweaks(term)) return () => {};
        const restore = tweak(term, writeClipboard);
        const unguard = supportsPaste(term) ? guardPastes(term, element, reviewPaste) : null;
        const removeMarks = trackMarks(term, element, replaying);
        const removeKeys = mountTouchKeys(element, term);
        return () => {
          removeKeys();
          removeMarks();
          unguard?.();
          restore();
        };
      });
      signal.addEventListener('abort', clear, { once: true });
      return clear;
    },
  });
});
