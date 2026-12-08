import {
  definePluginApp,
  experimental_THREAD_CONTEXT_SEGMENT_GROUPS,
  experimental_THREAD_INFO_SECTION_GROUPS,
  type ExperimentalBadge,
  type ExperimentalPageTitle,
  type PluginNavPanelProps,
} from '@get-bb/plugin-sdk/app';
import { BOT_INSPECTOR_TAB, CONFIRM_EXECUTOR_RENDERER_ID } from './src/constants.ts';
import { BotInspectorTab } from './src/ui/BotInspectorTab.tsx';
import { BotsSidebar } from './src/ui/BotsSidebar.tsx';
import { BotHeaderContent, BotsWorkspace } from './src/ui/BotsWorkspace.tsx';
import {
  BotCardDirective,
  BotDraftDirective,
  ConfirmExecutorInteraction,
  LinkedBotsContextDetails,
  LinkedBotsContextSummary,
  LinkedBotsInfoSection,
  useLinkedBotsContextVisible,
} from './src/ui/CrossThreadSurfaces.tsx';
import { NotificationSettings } from './src/ui/NotificationSettings.tsx';
import {
  navigateToBotsPanel,
  parseBotId,
  useBotsBootstrap,
} from './src/ui/useBotsState.ts';
import './app.css';

function useBotsBadge(): ExperimentalBadge | null {
  const { data } = useBotsBootstrap();
  const count = data?.needsYouCount ?? 0;
  if (count <= 0) return null;
  return {
    count,
    tone: 'warning',
    label: `${count} ${count === 1 ? 'bot needs' : 'bots need'} you`,
  };
}

function useBotsPageTitle({ subPath }: PluginNavPanelProps): ExperimentalPageTitle | null {
  const botId = parseBotId(subPath);
  const { data } = useBotsBootstrap();
  if (!botId || !data) return null;
  const bot = data.bots.find(item => item.id === botId);
  return bot ? { title: bot.name } : null;
}

export default definePluginApp(app => {
  app.slots.navPanel({
    id: 'bots',
    title: 'Bots',
    icon: 'Bot',
    path: 'bots',
    component: BotsWorkspace,
    experimental_sidebar: BotsSidebar,
    experimental_usePageTitle: useBotsPageTitle,
    experimental_useBadge: useBotsBadge,
    headerContent: BotHeaderContent,
  });

  app.slots.experimental_tab({
    ...BOT_INSPECTOR_TAB,
    title: 'Bot',
    icon: 'SlidersHorizontal',
    tooltip: 'Inspect bot schedule, access, and activity',
    layout: 'flush',
    useVisible: ({ subPath }) => parseBotId(subPath) !== null,
    component: BotInspectorTab,
  });

  app.slots.settingsSection({
    id: 'notifications',
    title: 'Delivery check',
    description: 'Check notification routes and send a policy-aware test alert.',
    component: NotificationSettings,
  });

  app.slots.messageDirective({
    id: 'bot-card',
    component: BotCardDirective,
  });

  app.slots.messageDirective({
    id: 'bot-draft',
    component: BotDraftDirective,
  });

  app.slots.pendingInteraction({
    id: CONFIRM_EXECUTOR_RENDERER_ID,
    component: ConfirmExecutorInteraction,
  });

  app.slots.experimental_threadInfoSection({
    id: 'linked-bots',
    group: experimental_THREAD_INFO_SECTION_GROUPS.related,
    component: LinkedBotsInfoSection,
  });

  app.slots.experimental_threadContextSegment({
    id: 'linked-bots-attention',
    title: 'Linked bots',
    group: experimental_THREAD_CONTEXT_SEGMENT_GROUPS.thread,
    useVisible: useLinkedBotsContextVisible,
    summary: LinkedBotsContextSummary,
    details: LinkedBotsContextDetails,
  });

  app.commands.register({
    id: 'open',
    title: 'Bots: Open Bots',
    run: () => {
      navigateToBotsPanel('');
    },
  });

  app.commands.register({
    id: 'new',
    title: 'Bots: New Bot',
    run: () => {
      navigateToBotsPanel('');
    },
  });
});
