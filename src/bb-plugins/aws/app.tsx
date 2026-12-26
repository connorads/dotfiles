import { useCallback, useEffect, useRef } from 'react';
import { definePluginApp, useRealtime, useRealtimeConnectionState, useRpc } from '@get-bb/plugin-sdk/app';
import { registerThreadHeaderChip } from '@bb-plugins/chip/header';
import { CHANGED, type rpcContract } from './contracts.ts';
import { AwsChip } from './chip.tsx';
import { AwsPicker } from './picker.tsx';
import {
  close, openAndSignIn, refreshActive, refreshPicker, setClient, toggleFromCommand, useAws,
} from './store.ts';
import './app.css';

function Overlay() {
  const rpc = useRpc<typeof rpcContract>();
  setClient(rpc);
  const { state, stateError, threads, threadErrors, open } = useAws();

  useRealtime(CHANGED, () => { void refreshActive(); });

  // Realtime is not replayed, so resync active chips and any open picker on reconnect or focus.
  const connection = useRealtimeConnectionState();
  const previous = useRef(connection);
  useEffect(() => {
    if (connection === 'connected' && previous.current !== 'connected') void refreshActive();
    previous.current = connection;
  }, [connection]);
  useEffect(() => {
    const onFocus = () => { void refreshActive(); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  const threadId = open?.threadId ?? null;
  const refresh = useCallback(async () => {
    if (!threadId) return;
    await refreshPicker(threadId);
  }, [threadId]);

  if (!open) return null;
  const thread = threads.get(open.threadId) ?? null;
  const threadError = threadErrors.get(open.threadId) ?? null;
  return (
    <AwsPicker
      key={open.id}
      rpc={rpc}
      threadId={open.threadId}
      state={state}
      thread={thread}
      loadError={stateError}
      threadError={threadError}
      anchor={open.anchor}
      instant={open.instant}
      fromChip={open.fromChip}
      autoSignIn={open.autoSignIn}
      refresh={refresh}
      onClose={close}
    />
  );
}

export default definePluginApp(app => {
  app.slots.experimental_appOverlay({ id: 'picker', component: Overlay });
  registerThreadHeaderChip(app, { id: 'chip', title: 'AWS profile', component: AwsChip });
  app.commands.register({
    id: 'choose', title: 'Choose AWS profile', defaultShortcut: { key: 'w', alt: true },
    // A thread's agent reads its credentials live, so the choice needs a thread, not a draft.
    run: ({ threadId }) => toggleFromCommand(threadId ?? null),
  });
  app.commands.register({
    id: 'sign-in', title: 'Sign in to AWS profile',
    run: ({ threadId }) => openAndSignIn(threadId ?? null),
  });
});
