import { definePluginApp } from '@get-bb/plugin-sdk/app';
import { SearchOverlay, SearchPage } from './src/ui/overlay.tsx';
import { openOverlay, toggleOverlay } from './src/ui/store.ts';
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
  app.slots.navPanel({
    id: 'search',
    title: 'Semantic search',
    icon: 'Search',
    path: 'search',
    component: SearchPage,
  });
  app.composer.customize({
    id: 'mention-thread',
    plusMenu: [
      {
        id: 'mention-thread',
        label: 'Mention thread',
        description: 'Search threads and insert a @thread reference',
        icon: 'Search',
        run: () => {
          openOverlay('mention');
        },
      },
    ],
  });
});
