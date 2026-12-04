import { definePluginApp } from '@get-bb/plugin-sdk/app';
import { mountMarkdownDetails } from './details.ts';

export default definePluginApp(app => {
  app.contentScripts.register({
    id: 'markdown-details',
    mount: ({ signal }) => mountMarkdownDetails(document, { signal }),
  });
});
