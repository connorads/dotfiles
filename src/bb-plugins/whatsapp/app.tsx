import { useEffect, useRef } from 'react';
import { definePluginApp, useRealtime, useRealtimeConnectionState, useRpc } from '@get-bb/plugin-sdk/app';
import { registerThreadHeaderChip } from '@bb-plugins/chip/header';
import { DRAFTS_CHANGED, THREAD_CHANGED, type rpcContract } from './contracts.ts';
import { WhatsAppChip } from './chip.tsx';
import { DraftWhatsApp } from './draft.tsx';
import { WhatsAppDraftCard, WhatsAppDraftPanel } from './draft-panel.tsx';
import { WhatsAppPopover } from './popover.tsx';
import {
  close,
  loadDrafts,
  loadThreadState,
  refreshHealth,
  setClient,
  toggle,
  useWhatsApp,
} from './store.ts';
import './app.css';

function useSync() {
  setClient(useRpc<typeof rpcContract>());

  useRealtime(THREAD_CHANGED, (payload) => {
    if (payload && typeof payload === 'object' && 'threadId' in payload && typeof payload.threadId === 'string') {
      void loadThreadState(payload.threadId);
    }
  });

  useRealtime(DRAFTS_CHANGED, (payload) => {
    if (payload && typeof payload === 'object' && 'threadId' in payload && typeof payload.threadId === 'string') {
      void loadDrafts(payload.threadId);
    }
  });

  const connection = useRealtimeConnectionState();
  const previous = useRef(connection);
  useEffect(() => {
    if (connection === 'connected' && previous.current !== 'connected') {
      void refreshHealth();
    }
    previous.current = connection;
  }, [connection]);

  useEffect(() => {
    void refreshHealth();
    const onFocus = () => {
      void refreshHealth();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);
}

function Overlay() {
  useSync();
  const { grants, pendingGrant, gateway, open } = useWhatsApp();
  if (!open) return null;
  const grant = open.threadId !== null ? (grants.get(open.threadId) ?? null) : pendingGrant;
  return (
    <WhatsAppPopover
      threadId={open.threadId}
      grant={grant}
      gateway={gateway}
      anchor={open.anchor}
      instant={open.instant}
      onClose={close}
    />
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_appOverlay({ id: 'popover', component: Overlay });
  registerThreadHeaderChip(app, { id: 'chip', title: 'WhatsApp access', component: WhatsAppChip });
  app.composer.customize({
    id: 'whatsapp',
    scopes: ['new-thread'],
    actions: [{ id: 'whatsapp', component: DraftWhatsApp }],
  });
  app.slots.messageDirective({ id: 'whatsapp-draft', component: WhatsAppDraftCard });
  app.slots.threadPanelAction({
    id: 'drafts',
    title: 'WhatsApp drafts',
    icon: 'MessageSquare',
    layout: 'flush',
    component: ({ threadId }) => <WhatsAppDraftPanel key={threadId} threadId={threadId} />,
  });
  app.commands.register({
    id: 'toggle',
    title: 'Manage WhatsApp access',
    defaultShortcut: { key: 'm', alt: true },
    run: ({ threadId }) => toggle(threadId ?? null, 'keyboard'),
  });
});
