import { useEffect, useRef } from 'react';
import { definePluginApp, useRealtime, useRealtimeConnectionState, useRpc } from '@get-bb/plugin-sdk/app';
import { registerThreadHeaderChip } from '@bb-plugins/chip/header';
import { DRAFTS_CHANGED, GRANTS_CHANGED, THREAD_CHANGED, type rpcContract } from './contracts.ts';
import { WhatsAppChip } from './chip.tsx';
import { DraftWhatsApp } from './draft.tsx';
import { WhatsAppDraftCard, WhatsAppDraftPanel } from './draft-panel.tsx';
import { WhatsAppPopover } from './popover.tsx';
import { WhatsAppSettings } from './settings.tsx';
import {
  clearPendingGrant,
  close,
  loadAllGrants,
  loadDrafts,
  loadThreadState,
  refreshHealth,
  resolvePendingGrant,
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
      if ('claimedProjectId' in payload) {
        const claimed = payload.claimedProjectId;
        if (claimed === null || typeof claimed === 'string') {
          clearPendingGrant(claimed);
        }
      }
    }
  });

  useRealtime(DRAFTS_CHANGED, (payload) => {
    if (payload && typeof payload === 'object' && 'threadId' in payload && typeof payload.threadId === 'string') {
      void loadDrafts(payload.threadId);
    }
  });

  useRealtime(GRANTS_CHANGED, () => {
    void loadAllGrants();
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
  const { grants, pendingGrants, gateway, open } = useWhatsApp();
  if (!open) return null;
  const resolvedPending = open.threadId === null ? resolvePendingGrant(pendingGrants, open.projectId) : null;
  const grant =
    open.threadId !== null
      ? (grants.get(open.threadId) ?? null)
      : (resolvedPending?.grant ?? null);
  return (
    <WhatsAppPopover
      threadId={open.threadId}
      projectId={open.projectId}
      pendingProjectId={resolvedPending ? resolvedPending.bucketProjectId : open.projectId}
      grant={grant}
      gateway={gateway}
      anchor={open.anchor}
      instant={open.instant}
      onClose={close}
    />
  );
}

function Settings() {
  useSync();
  return <WhatsAppSettings />;
}

export default definePluginApp((app) => {
  app.slots.experimental_appOverlay({ id: 'popover', component: Overlay });
  registerThreadHeaderChip(app, { id: 'chip', title: 'WhatsApp access', component: WhatsAppChip });
  app.slots.settingsSection({ id: 'grants', component: Settings });
  app.composer.customize({
    id: 'whatsapp',
    scopes: ['new-thread'],
    actions: [{ id: 'whatsapp', component: DraftWhatsApp }],
  });
  app.slots.messageDirective({ id: 'whatsapp-draft', component: WhatsAppDraftCard });
  app.slots.experimental_tab({
    id: 'drafts',
    context: { kind: 'thread' },
    availability: 'action',
    title: 'WhatsApp drafts',
    icon: 'MessageSquare',
    layout: 'flush',
    component: ({ threadId }) => <WhatsAppDraftPanel key={threadId} threadId={threadId} />,
  });
  app.commands.register({
    id: 'toggle',
    title: 'Manage WhatsApp access',
    defaultShortcut: { key: 'm', alt: true },
    run: ({ threadId, projectId }) => toggle(threadId ?? null, 'keyboard', undefined, projectId ?? null),
  });
});
