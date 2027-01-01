import { definePluginApp } from '@get-bb/plugin-sdk/app';
import { registerThreadHeaderChip } from '@bb-plugins/chip/header';
import { lightboxStore, MediaChip, MediaOverlay, mediaStore, MediaTab, mediaTab, TurnMedia } from './src/bridge.tsx';
import { decorate } from './src/decorator.ts';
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
  registerThreadHeaderChip(app, { id: 'media', title: 'Media', component: MediaChip });
  app.commands.register({
    id: 'toggle-media', title: 'Toggle media by turn',
    isAvailable: ({ threadId }) => threadId !== null,
    run: ({ panel }) => { panel.toggleTab({ tab: mediaTab, title: 'Media' }); },
  });
});
