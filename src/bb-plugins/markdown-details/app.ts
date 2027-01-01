import { definePluginApp } from '@get-bb/plugin-sdk/app';
import { mountMarkdownDetails } from './details.ts';
import { mountTableReadability } from './tables.ts';

export default definePluginApp(app => {
  app.contentScripts.register({
    id: 'markdown-details',
    mount: ({ signal }) => mountMarkdownDetails(document, { signal }),
  });
  app.contentScripts.register({
    id: 'markdown-tables',
    mount: ({ signal }) => mountTableReadability(document, { signal }),
  });
});
