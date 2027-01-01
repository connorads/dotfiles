import { definePluginApp } from '@get-bb/plugin-sdk/app';
import { headerLabel, lightboxStore, MediaOverlay, mediaStore, MediaTab, mediaTab, TurnMedia, useHeaderMedia } from './src/bridge.tsx';
import { decorate } from './src/decorator.ts';
import '../chip/elevation.css';
import './app.css';

export default definePluginApp(app => {
  app.contentScripts.register({ id: 'chat-media', mount: () => decorate(document, {
    turnOf: rowId => mediaStore.turnOf(rowId),
    miss: rowId => mediaStore.miss(rowId),
    open: request => lightboxStore.open(request),
    hasMouse: () => matchMedia('(hover: hover) and (pointer: fine)').matches,
  }) });
  app.slots.experimental_appOverlay({ id: 'media', component: MediaOverlay });
  app.slots.experimental_messageMetadata({ id: 'turn-media', placement: 'above', component: TurnMedia });
  app.slots.experimental_tab({ ...mediaTab, title: 'Media', icon: 'Image', layout: 'flush', component: MediaTab });
  app.slots.experimental_threadAction({
    id: 'media', title: 'Media', icon: 'Image', group: 'media', placement: 'header',
    useData: useHeaderMedia,
    item: ({ thread, data, panel }) => {
      const text = headerLabel(data.get(thread.id));
      return text && { ...text, icon: 'Image', run: () => { panel.toggleTab({ tab: mediaTab, title: 'Media' }); } };
    },
  });
  app.commands.register({
    id: 'toggle-media', title: 'Toggle media by turn',
    isAvailable: ({ threadId }) => threadId !== null,
    run: ({ panel }) => { panel.toggleTab({ tab: mediaTab, title: 'Media' }); },
  });
});
