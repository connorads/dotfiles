import { definePluginApp } from '@get-bb/plugin-sdk/app';
import { TimestampBridge } from './bridge';
import { ExactTime, GapMarker } from './metadata';
import './app.css';

export default definePluginApp(app => {
  app.slots.experimental_appOverlay({ id: 'timestamps', component: TimestampBridge });
  app.slots.experimental_messageMetadata({ id: 'gap-marker', placement: 'above', component: GapMarker });
  app.slots.experimental_messageMetadata({ id: 'exact-time', placement: 'actionRow', component: ExactTime });
});
