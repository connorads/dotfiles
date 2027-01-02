import {
  definePluginApp,
  experimental_MESSAGE_ACTION_GROUPS,
  experimental_showErrorToast,
} from '@get-bb/plugin-sdk/app';
import { toast } from 'sonner';
import { writeClipboard } from './src/clipboard.ts';
import { DESTINATION_META } from './src/formats.ts';
import { buildSelectionPayload } from './src/selection.ts';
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

  app.slots.messageAction({
    id: 'copy-selection-for-slack',
    title: DESTINATION_META.slack.copyLabel,
    icon: 'Copy',
    experimental_group: experimental_MESSAGE_ACTION_GROUPS.compose,
    experimental_order: 20,
    experimental_selectionItem: ({ message, selection }) => {
      if (!message.experimental_settled) return null;
      const payload = buildSelectionPayload(selection);
      if (payload.text.trim().length === 0) return null;
      return {
        label: DESTINATION_META.slack.copyLabel,
        run: async () => {
          const result = await writeClipboard(payload);
          if (result === 'copied') {
            toast.success('Copied for Slack');
            return;
          }
          if (result === 'fallback') {
            toast.success('Copied as HTML (Slack format unavailable)');
            return;
          }
          const fallbackMessage = "Couldn't copy for Slack";
          experimental_showErrorToast({ error: new Error(fallbackMessage), fallbackMessage });
        },
      };
    },
  });
});
