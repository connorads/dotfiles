import { useEffect, useLayoutEffect, useRef } from 'react';
import { definePluginApp, useRealtime, useRealtimeConnectionState, useRpc } from '@get-bb/plugin-sdk/app';
import { registerThreadHeaderChip } from '@bb-plugins/chip/header';
import { CHANGED, type rpcContract } from './contracts.ts';
import { DraftChip, HeaderChip } from './chip.tsx';
import { ConnectorsPopover } from './popover.tsx';
import { ConnectorsSettings } from './settings.tsx';
import { loadKey, refresh, setClient, targetFor, toggle, useConnectors } from './store.ts';
import './app.css';

/** Only one mounted surface attaches global window focus listeners at a time. */
let focusOwner = 0;

function useSync() {
  const rpcClient = useRpc<typeof rpcContract>();
  useLayoutEffect(() => { setClient(rpcClient); }, [rpcClient]);
  useRealtime(CHANGED, () => { void refresh(); });
  const connection = useRealtimeConnectionState();
  const previous = useRef(connection);
  useEffect(() => {
    if (connection === 'connected' && previous.current !== 'connected') void refresh();
    previous.current = connection;
  }, [connection]);
  useEffect(() => {
    setClient(rpcClient);
    void refresh();
    focusOwner++;
    if (focusOwner !== 1) return () => { focusOwner--; };
    const focus = () => { void refresh(); };
    window.addEventListener('focus', focus);
    return () => {
      focusOwner--;
      window.removeEventListener('focus', focus);
    };
  }, [rpcClient]);
}

function Overlay() {
  useSync();
  const { open } = useConnectors();
  return open ? <ConnectorsPopover key={loadKey(open.target)} open={open} /> : null;
}

function Settings() {
  useSync();
  return <ConnectorsSettings />;
}

export default definePluginApp(app => {
  app.slots.experimental_appOverlay({ id: 'popover', component: Overlay });
  registerThreadHeaderChip(app, { id: 'chip', title: 'Claude connectors', component: HeaderChip });
  app.slots.settingsSection({ id: 'connectors', component: Settings });
  app.composer.customize({ id: 'connectors', scopes: ['new-thread'], actions: [{ id: 'connectors', component: DraftChip }] });
  app.commands.register({
    id: 'toggle', title: 'Choose Claude connectors', defaultShortcut: { key: 'e', alt: true, shift: true },
    run: ({ threadId }) => toggle(targetFor(threadId ?? null), 'keyboard'),
  });
});
