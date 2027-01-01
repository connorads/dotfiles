import './app.css';
import { definePluginApp, useBbContext, useBbNavigate, useRealtime, useSdk, useSettings } from '@get-bb/plugin-sdk/app';
import { channel, notice, policy, route, schedule, soundLock, type Notice } from './src/attention.ts';
import { mountNotices } from './src/notices.ts';

const focused = () => document.visibilityState === 'visible' && document.hasFocus();
const focusLock = 'worker-attention:focused';

function mountAlerts(signal: AbortSignal) {
  const notices = mountNotices(signal);
  let audio: AudioContext | undefined;
  let busyUntil = 0;
  let releaseFocus: (() => void) | undefined;

  // A focused window advertises itself even before audio has been unlocked.
  function syncFocus() {
    releaseFocus?.();
    releaseFocus = undefined;
    if (!navigator.locks || !focused()) return;
    const held = new Promise<void>(resolve => { releaseFocus = resolve; });
    void navigator.locks.request(focusLock, { mode: 'shared', signal }, () => held).catch(() => {});
  }
  window.addEventListener('focus', syncFocus, { signal });
  window.addEventListener('blur', syncFocus, { signal });
  document.addEventListener('visibilitychange', syncFocus, { signal });
  syncFocus();

  // Only a user gesture can resume a browser-blocked context. Never replay a backlog.
  function unlock() {
    try {
      if (!window.AudioContext) return;
      audio ??= new AudioContext();
      if (audio.state === 'suspended') void audio.resume().catch(() => {});
    } catch { /* Audio may be disabled in the host. */ }
  }
  window.addEventListener('pointerdown', unlock, { capture: true, signal });
  window.addEventListener('keydown', unlock, { capture: true, signal });

  function play({ cue }: Notice) {
    if (!audio || audio.state !== 'running' || signal.aborted) return;
    for (const { hz, start, end } of schedule(cue, audio.currentTime, busyUntil)) {
      const oscillator = audio.createOscillator();
      const volume = audio.createGain();
      oscillator.frequency.value = hz;
      volume.gain.setValueAtTime(0, start);
      volume.gain.linearRampToValueAtTime(0.055, start + 0.009);
      volume.gain.exponentialRampToValueAtTime(0.0001, end);
      oscillator.connect(volume).connect(audio.destination);
      oscillator.start(start);
      oscillator.stop(end);
      busyUntil = end;
    }
  }

  async function sound(item: Notice, blurredOnly: boolean) {
    if (audio?.state !== 'running') return;
    if (!navigator.locks) return play(item);
    const key = soundLock(item);
    await navigator.locks.request(key, { ifAvailable: true }, async lock => {
      if (!lock || signal.aborted) return;
      if (blurredOnly && (await navigator.locks.query()).held?.some(entry => entry.name === focusLock)) return;
      play(item);
      // Cover delivery skew between windows without blocking a different prompt.
      await new Promise<void>(resolve => {
        const timer = setTimeout(finish, 1000);
        function finish() {
          clearTimeout(timer);
          signal.removeEventListener('abort', finish);
          resolve();
        }
        signal.addEventListener('abort', finish);
      });
    });
  }

  return {
    show: notices.show,
    sound,
    dispose() {
      releaseFocus?.();
      notices.dispose();
      void audio?.close().catch(() => {});
    },
  };
}

let alerts: ReturnType<typeof mountAlerts> | undefined;
function Receiver() {
  const { values } = useSettings();
  const { threadId } = useBbContext();
  const navigate = useBbNavigate();
  const sdk = useSdk();
  useRealtime(channel, payload => {
    const message = notice.safeParse(payload);
    if (!message.success || !alerts) return;
    const audio = policy.safeParse(values?.audio).data ?? 'Blurred';
    const delivery = route({
      visual: policy.safeParse(values?.visual).data ?? 'Always',
      workerCompletions: values?.workerCompletions === true,
      audio,
    }, focused(), message.data, threadId);
    if (delivery.visual) alerts.show({ ...message.data, open: () => navigate.toThread(message.data.threadId) }, sdk);
    if (delivery.audio) void alerts.sound(message.data, audio === 'Blurred').catch(() => {});
  });
  return null;
}

export default definePluginApp(app => {
  app.contentScripts.register({
    id: 'alerts',
    mount({ signal }) {
      const instance = mountAlerts(signal);
      alerts = instance;
      return () => {
        if (alerts === instance) alerts = undefined;
        instance.dispose();
      };
    },
  });
  app.slots.experimental_appOverlay({ id: 'receiver', component: Receiver });
});
