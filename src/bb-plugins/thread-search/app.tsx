import { definePluginApp } from '@get-bb/plugin-sdk/app';
import { SearchOverlay } from './src/ui/overlay.tsx';
import { toggleOverlay } from './src/ui/store.ts';
import './app.css';

export default definePluginApp(app => {
  app.commands.register({
    id: 'open',
    title: 'Search threads (semantic)',
    defaultShortcut: { key: 'k', mod: true, shift: true },
    run: () => {
      toggleOverlay();
    },
  });
  app.slots.experimental_appOverlay({
    id: 'search-overlay',
    component: SearchOverlay,
  });
});
