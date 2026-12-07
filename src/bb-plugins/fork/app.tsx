import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  ThreadChat,
  definePluginApp,
  experimental_Icon,
  experimental_THREAD_ACTION_GROUPS,
  experimental_useAppPanel,
  experimental_useProviders,
  experimental_useSidebarThreads,
  useBbContext,
  useSdk,
  type ExperimentalMessageMetadataProps,
  type ExperimentalPanelController,
  type ExperimentalThreadActionTabProps,
} from '@get-bb/plugin-sdk/app';
import { CHOICES, createForker, planForChoice, resolveMessageSeqEnd, type ForkPlan, type OpenPanel } from './fork.ts';
import { ForkMenu, type MenuSource } from './menu.tsx';
import { mountChatScroll } from './chat-scroll.ts';
import './app.css';

const forkTab = { id: 'fork', context: { kind: 'thread' }, availability: 'action' } as const;

// BB's command, message, tab and thread-menu contexts reach the focused thread's side panel.
// An app overlay sits outside the thread view and cannot open it.
const panelOpener = (panel: Pick<ExperimentalPanelController, 'openTab'>): OpenPanel => forked =>
  panel.openTab({ tab: forkTab, title: forked.title ?? 'Fork', params: { threadId: forked.id } });

function ForkPanel({ params }: ExperimentalThreadActionTabProps) {
  const threadId = params && typeof params === 'object' && !Array.isArray(params) ? params.threadId : null;
  if (typeof threadId !== 'string') return <p role="alert" className="fork-panel-missing">This fork tab has lost its thread.</p>;
  return <ThreadChat threadId={threadId} variant="compact" layout="contained" permissionPolicy="editable" className="fork-panel" />;
}

export default definePluginApp(app => {
  const forker = createForker();
  app.contentScripts.register({ id: 'chat-scroll', mount: () => mountChatScroll(document) });

  interface Open { source: MenuSource; openPanel: OpenPanel; focus: HTMLElement | null }
  let opened: Open | null = null;
  const menuListeners = new Set<() => void>();
  const setOpened = (next: Open | null) => { opened = next; menuListeners.forEach(listener => listener()); };
  const subscribeMenu = (listener: () => void) => { menuListeners.add(listener); return () => { menuListeners.delete(listener); }; };
  const openMenu = (source: MenuSource, openPanel: OpenPanel) =>
    setOpened({ source, openPanel, focus: document.activeElement instanceof HTMLElement ? document.activeElement : null });

  const fork = (plan: ForkPlan, openPanel: OpenPanel) => forker.run(plan, openPanel);

  // Commands get no SDK client, and BB only logs their errors.
  // This overlay lends them its client, hosts the menu and shows fork progress and failures.
  function Overlay() {
    const sdk = useSdk();
    useEffect(() => forker.attach(sdk), [sdk]);
    const notice = useSyncExternalStore(forker.subscribe, forker.notice);
    const menu = useSyncExternalStore(subscribeMenu, () => opened);
    useEffect(() => {
      if (notice?.kind !== 'error' && notice?.kind !== 'info') return;
      const timer = setTimeout(forker.dismiss, 6000);
      return () => clearTimeout(timer);
    }, [notice]);
    return <>
      {menu ? <ForkMenu source={menu.source} returnFocus={menu.focus} onClose={() => setOpened(null)}
        onRun={plan => { setOpened(null); void fork(plan, menu.openPanel); }} /> : null}
      {!notice ? null
        : notice.kind === 'busy' ? <p role="status" className="fork-notice">Forking…</p>
        : notice.kind === 'info' ? <p role="status" className="fork-notice">{notice.message}</p>
        : <p role="alert" className="fork-notice fork-notice-error">{notice.message}</p>}
    </>;
  }
  app.slots.experimental_appOverlay({ id: 'notices', component: Overlay });

  app.commands.register({
    id: 'menu',
    title: 'Fork: choose where to fork this thread',
    defaultShortcut: { key: 'b', alt: true },
    isAvailable: ({ threadId }) => threadId !== null,
    run: context => { if (context.threadId) openMenu({ threadId: context.threadId }, panelOpener(context.experimental_panel)); },
  });

  function ForkMessageButton({ message }: ExperimentalMessageMetadataProps) {
    const sdk = useSdk();
    const panel = experimental_useAppPanel();
    const { threadId: contextThreadId } = useBbContext();
    const sidebar = experimental_useSidebarThreads();
    const providers = experimental_useProviders();
    const [loading, setLoading] = useState(false);

    const threadId = contextThreadId ?? message.threadId;
    const thread = sidebar.threads.find(item => item.id === threadId);
    const provider = thread ? providers.providers.find(item => item.id === thread.providerId) : undefined;
    if (provider && !provider.capabilities.supportsFork) return null;

    const handleClick = async () => {
      if (loading) return;
      setLoading(true);
      try {
        const sourceSeqEnd = await resolveMessageSeqEnd(sdk.threads, threadId, message.id);
        if (sourceSeqEnd === null) {
          forker.show({ kind: 'error', message: 'Fork failed: Could not locate that message in the thread timeline.' });
          return;
        }
        openMenu({ threadId, sourceSeqEnd }, panelOpener(panel));
      } catch (cause) {
        const reason = cause instanceof Error ? cause.message : String(cause);
        forker.show({ kind: 'error', message: `Fork failed: ${reason}` });
      } finally {
        setLoading(false);
      }
    };

    const Icon = experimental_Icon;
    return <button type="button" className="fork-message-action" aria-label="Fork from here" title="Fork from here"
      disabled={loading} onClick={() => void handleClick()}>
      <Icon name="Fork" aria-hidden />
    </button>;
  }

  app.slots.experimental_messageMetadata({
    id: 'fork-here',
    placement: 'actionRow',
    component: ForkMessageButton,
  });

  // The panel launcher's entry forks the panel's thread into a new tab.
  app.slots.experimental_tab({
    ...forkTab,
    title: 'Fork',
    icon: 'Fork',
    component: ForkPanel,
    layout: 'flush',
    run: context =>
      fork({ sourceThreadId: context.threadId, placement: 'sidebar' }, panelOpener(context.experimental_panel)),
  });

  app.slots.experimental_threadAction({
    id: 'fork',
    title: 'Fork',
    icon: 'Fork',
    group: experimental_THREAD_ACTION_GROUPS.open,
    order: 100,
    item: ({ thread, sdk, experimental_panel }) => ({
      label: 'Fork',
      icon: 'Fork',
      choices: { items: CHOICES },
      run: ({ value }) => {
        const plan = planForChoice(thread.id, value);
        return plan ? forker.run(plan, panelOpener(experimental_panel), sdk) : undefined;
      },
    }),
  });
});
