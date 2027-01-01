import { definePluginApp } from '@get-bb/plugin-sdk/app';
import { Dock, openTree } from './hub';
import { TimerBridge } from './bridge';
import { getSetThreadRowStatus, mountWorkflowRowStatus } from './sidebar-status';
import { mountWorkflowTimers } from './timers';
import '../chip/elevation.css';
import './app.css';

export default definePluginApp(app => {
  app.slots.experimental_appOverlay({ id: 'workflow-timers', component: TimerBridge });
  app.composer.customize({
    id: 'activity', scopes: ['thread', 'new-thread'],
    banners: [{ id: 'activity', chrome: 'bare', component: Dock }],
  });
  app.commands.register({ id: 'orchestration', title: 'Open orchestration tree', run: openTree });
  app.contentScripts.register({
    id: 'workflow-timers',
    mount: ctx => {
      const disposeTimers = mountWorkflowTimers(document);
      const disposeRowStatus = mountWorkflowRowStatus(getSetThreadRowStatus(ctx));
      return () => {
        disposeRowStatus();
        disposeTimers();
      };
    },
  });
});
