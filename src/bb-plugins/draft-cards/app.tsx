import { definePluginApp } from '@get-bb/plugin-sdk/app';
import { DRAFT_LANGUAGES, PROSE_LANGUAGES } from './src/types.ts';
import { DraftCard } from './ui/DraftCard.tsx';
import { ProseMarkdownCard } from './ui/ProseMarkdownCard.tsx';
import './app.css';

export default definePluginApp(app => {
  app.slots.experimental_codeFenceRenderer({
    id: 'prose-markdown',
    languages: [...PROSE_LANGUAGES],
    component: ProseMarkdownCard,
  });

  app.slots.experimental_codeFenceRenderer({
    id: 'draft-cards',
    languages: [...DRAFT_LANGUAGES],
    component: DraftCard,
  });
});
