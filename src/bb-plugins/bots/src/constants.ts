export const BOTS_CHANGED_CHANNEL = 'bots-changed';

export const BOT_INSPECTOR_TAB = {
  id: 'bot-inspector',
  context: { kind: 'nav-panel', panelId: 'bots' },
  availability: 'fixed',
} as const;

export const BOTS_SKILL_NAME = 'bots';

export const PROVISIONAL_BOT_NAME = 'New bot';

export const CONFIRM_EXECUTOR_RENDERER_ID = 'bots-confirm-executor';

export const BOT_TOOL_NAMES = ['bot_report', 'bot_remember', 'bot_configure'] as const;

export const ORDINARY_THREAD_TOOL_NAMES = [
  'bots_create',
  'bots_list',
  'bots_get',
  'bots_update',
  'bots_run',
  'bots_archive',
] as const;
