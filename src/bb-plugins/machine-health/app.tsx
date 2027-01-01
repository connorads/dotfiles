import { useMemo, useState, useSyncExternalStore } from 'react';
import { definePluginApp, useRpc } from '@get-bb/plugin-sdk/app';
import type { ExperimentalSidebarFooterDisclosureProps } from '@get-bb/plugin-sdk';
import { registerThreadHeaderChip, type ThreadHeaderChipProps } from '@bb-plugins/chip/header';
import type { rpcContract } from './contracts.ts';
import { chipEl, MachineDialog, Rows, type Anchor } from './dialog.tsx';
import { chip, detailRows, sharedTone, type Chip as ChipView, type LabelMode, type Machine } from './src/present.ts';
import { createPoll, createPolls, type Page, type Poll } from './src/poll.ts';
import { MetricIcon } from './icons.tsx';
import '@bb-plugins/chip';
import './app.css';

/** The server shares one sample per machine across every chip, window and split pane. */
const pollMs = 10_000;

// Window-local store: the label mode and the open dialog.
const labelKey = 'bb-plugin-machine-health:label';
type Open = { threadId: string; anchor: Anchor } | null;
let labelMode: LabelMode = localStorage.getItem(labelKey) === 'full' ? 'full' : 'short';
let opened: Open = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const emit = () => listeners.forEach(listener => listener());
const useLabelMode = () => useSyncExternalStore(subscribe, () => labelMode);
function toggleLabel() {
  labelMode = labelMode === 'full' ? 'short' : 'full';
  localStorage.setItem(labelKey, labelMode);
  emit();
}
function toggle(threadId: string) {
  if (opened?.threadId === threadId) { opened = null; emit(); return; }
  const box = chipEl(threadId)?.getBoundingClientRect();
  opened = { threadId, anchor: box ? { right: box.right, bottom: box.bottom } : null };
  emit();
}
function close() {
  opened = null;
  emit();
}

const page: Page = {
  isVisible: () => document.visibilityState === 'visible',
  watch: wake => {
    const timer = setInterval(wake, pollMs);
    document.addEventListener('visibilitychange', wake);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', wake); };
  },
};
const usePoll = <T,>(poll: Poll<T>) => useSyncExternalStore(poll.subscribe, poll.get);

const threadPolls = createPolls<Machine | null>(page);
/** The chip and the dialog of one thread share a poll, so they never disagree. */
function useThreadPoll(threadId: string): Poll<Machine | null> {
  const rpc = useRpc<typeof rpcContract>();
  return threadPolls(threadId, async () => (await rpc.call('thread', { threadId })).machine);
}

/** The machine label only when it adds something: a remote machine, or the footer's list. */
function Pills({ view, withLabel }: { view: ChipView; withLabel: boolean }) {
  return <>
    {withLabel && <span className="mh-label">{view.remote && <span className="mh-remote" aria-label="remote" title="Remote machine">⇄</span>}<span className="mh-label-text">{view.label}</span></span>}
    {view.segments.map(segment => <span key={segment.key} className="mh-metric" data-metric={segment.key} data-tone={segment.tone} title={segment.title}>
      <MetricIcon metric={segment.key} /><span className="mh-value">{segment.value}</span>
    </span>)}
  </>;
}

function Chip({ threadId, isCompactViewport }: ThreadHeaderChipProps) {
  const { value: machine } = usePoll(useThreadPoll(threadId));
  const mode = useLabelMode();
  const isOpen = useSyncExternalStore(subscribe, () => opened?.threadId === threadId);
  if (!machine) return null;
  const view = chip(machine, isCompactViewport, mode);
  return <button type="button" className="bbp-chip mh-chip" data-machine-health={threadId} data-tone={sharedTone[view.tone]}
    aria-expanded={isOpen} aria-haspopup="dialog" aria-label={view.summary} title={`${view.summary} (⌥H)`}
    onClick={() => toggle(threadId)}>
    <Pills view={view} withLabel={view.remote} />
  </button>;
}

function Dialog({ threadId, anchor }: NonNullable<Open>) {
  const poll = useThreadPoll(threadId);
  const { value: machine, error } = usePoll(poll);
  return <MachineDialog threadId={threadId} anchor={anchor} machine={machine} machineError={error}
    onRefreshMachine={poll.refresh} onClose={close} />;
}

function Overlay() {
  const current = useSyncExternalStore(subscribe, () => opened);
  return current ? <Dialog key={current.threadId} {...current} /> : null;
}

/** Every machine at once, not only the thread's own host. */
function Machines(_props: ExperimentalSidebarFooterDisclosureProps) {
  const rpc = useRpc<typeof rpcContract>();
  const { value: machines, error } = usePoll(useMemo(() => createPoll(async () => (await rpc.call('machines', {})).machines, page), [rpc]));
  const mode = useLabelMode();
  const [expanded, setExpanded] = useState<string | null>(null);
  return <div className="mh-machines">
    {!machines && !error && <p className="mh-note">Sampling machines…</p>}
    {error && <p role="alert" className="mh-error">{error}</p>}
    {machines?.length === 0 && <p className="mh-note">No machines enrolled.</p>}
    {machines?.map(machine => {
      const view = chip(machine, false, mode);
      return <div key={machine.hostId} className="mh-machine">
        <button type="button" className="mh-machine-row" aria-label={view.summary}
          aria-expanded={expanded === machine.hostId} onClick={() => setExpanded(expanded === machine.hostId ? null : machine.hostId)}>
          <Pills view={view} withLabel />
        </button>
        {expanded === machine.hostId && <Rows rows={detailRows(machine, Date.now(), 'list')} />}
      </div>;
    })}
  </div>;
}

export default definePluginApp(app => {
  app.slots.experimental_appOverlay({ id: 'dialog', component: Overlay });
  registerThreadHeaderChip(app, { id: 'chip', title: 'Machine health', component: Chip });
  app.experimental_sidebarFooter.register({ kind: 'disclosure', id: 'machines', label: 'Machines', icon: 'Laptop', component: Machines });
  app.commands.register({
    id: 'toggle', title: 'Toggle machine health', defaultShortcut: { key: 'h', alt: true },
    isAvailable: ({ threadId }) => threadId !== null,
    run: ({ threadId }) => { if (threadId) toggle(threadId); },
  });
  // No default: Alt+Shift+H is BB's previous-thread binding on macOS.
  app.commands.register({ id: 'toggle-hostname', title: 'Toggle full hostname', run: toggleLabel });
});
