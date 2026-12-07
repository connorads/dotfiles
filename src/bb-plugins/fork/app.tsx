import { useEffect, useSyncExternalStore } from 'react';
import { ThreadChat, definePluginApp, experimental_THREAD_ACTION_GROUPS, useSdk, type PluginTargetedPanelActionOpenOptions, type PluginThreadPanelProps } from '@get-bb/plugin-sdk/app';
import { CHOICES, createForker, planForChoice, type ForkPlan, type OpenPanel } from './fork.ts';
import { ForkMenu, type MenuSource } from './menu.tsx';
import { mountChatScroll } from './chat-scroll.ts';
import './app.css';

const panelId = 'fork';
// BB's command, message and thread-menu contexts reach the focused thread's side panel.
// An app overlay's useBbNavigate() does not: it sits outside the thread view and always declines.
const panelOpener = (open: (options: PluginTargetedPanelActionOpenOptions) => boolean): OpenPanel => fork =>
  open({ actionId: panelId, title: fork.title ?? 'Fork', params: { threadId: fork.id } });

function ForkPanel({ params }: PluginThreadPanelProps) {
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

  // Commands and message actions get no SDK client, and BB only logs their errors.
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
    run: context => { if (context.threadId) openMenu({ threadId: context.threadId }, panelOpener(options => context.openPanel(options))); },
  });

  app.slots.messageAction({
    id: 'fork-here',
    title: 'Fork from here',
    icon: 'Fork',
    run: context => openMenu({ threadId: context.threadId, sourceSeqEnd: context.message.sourceSeqEnd }, panelOpener(options => context.openPanel(options))),
  });

  // The panel launcher's entry forks the panel's thread into a new tab.
  app.slots.threadPanelAction({
    id: panelId,
    title: 'Fork',
    icon: 'Fork',
    component: ForkPanel,
    layout: 'flush',
    run: context =>
      fork({ sourceThreadId: context.threadId, placement: 'sidebar' },
        forked => context.openPanel({ title: forked.title ?? 'Fork', params: { threadId: forked.id } })),
  });

  app.slots.experimental_threadAction({
    id: 'fork',
    title: 'Fork',
    icon: 'Fork',
    group: experimental_THREAD_ACTION_GROUPS.open,
    order: 100,
    item: ({ thread, sdk, navigate }) => ({
      label: 'Fork',
      icon: 'Fork',
      choices: { items: CHOICES },
      run: ({ value }) => {
        const plan = planForChoice(thread.id, value);
        return plan ? forker.run(plan, panelOpener(options => navigate.openThreadPanel(options)), sdk) : undefined;
      },
    }),
  });
});
