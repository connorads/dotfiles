import { useCallback, useEffect, useRef, useState } from 'react';
import { definePluginApp, experimental_Icon as Icon, useBbNavigate, useRealtime, useRpc } from '@get-bb/plugin-sdk/app';
import { Chip, ChipPopover, ChipValue } from '@bb-plugins/chip';
import { registerThreadHeaderChip, type ThreadHeaderChipProps } from '@bb-plugins/chip/header';
import type { rpcContract, ThreadView } from './contracts.ts';
import { describeThread, threadSpend, ThreadCostSummary } from './thread-summary.tsx';
import { PeriodSwitch, UsagePage } from './page.tsx';
import { useMinuteClock } from './stale.tsx';
import { ago } from './src/format.ts';
import './app.css';
export { describeThread };

function CostChip({ threadId, isCompactViewport }: ThreadHeaderChipProps) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  // The estimate on screen and when it loaded.
  const [shown, setShown] = useState<{ view: ThreadView | null; at: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const latest = useRef(0);
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  // Only the newest reply lands. A failed refresh keeps the last estimate and marks it, rather than hiding the chip.
  const load = useCallback(() => {
    const request = ++latest.current;
    rpc.call('thread', { threadId }).then(
      view => { if (request === latest.current) { setShown({ view, at: Date.now() }); setFailed(false); } },
      () => { if (request === latest.current) setFailed(true); });
  }, [rpc, threadId]);
  useEffect(() => { setShown(null); setFailed(false); setTrigger(null); load(); }, [load]);
  useRealtime('usage-changed', load);
  const now = useMinuteClock(failed);
  const view = shown?.view;
  const spend = view && threadSpend(view);
  if (trigger && !spend?.split) setTrigger(null);
  if (!view || !spend) return null;
  const { amount, split } = spend;
  const stale = failed ? `Refresh failed · last updated ${ago(shown.at, now)}` : null;
  const summary = [stale, describeThread(view, spend)].filter(Boolean).join('\n');
  const openUsage = () => {
    setTrigger(null);
    navigate.toPluginPanel('usage', { subPath: `thread/${threadId}` });
  };
  return <>
    <Chip className="cost-chip" icon={<Icon name="cost/coins" />} aria-label={`Thread cost. ${summary}`} title={summary}
      data-stale={failed || undefined} expanded={split ? trigger !== null : undefined}
      onClick={event => split ? setTrigger(trigger ? null : event.currentTarget) : openUsage()}>
      {!isCompactViewport && <ChipValue>{amount}</ChipValue>}
    </Chip>
    {split && trigger && <ChipPopover aria-label="Thread cost" trigger={() => trigger} anchor={null} width={330} onClose={() => setTrigger(null)}>
      <ThreadCostSummary spend={spend} stale={stale} onOpenUsage={openUsage} />
    </ChipPopover>}
  </>;
}

export default definePluginApp(app => {
  registerThreadHeaderChip(app, { id: 'cost', title: 'Thread cost', component: CostChip });
  app.slots.navPanel({ id: 'usage', title: 'Usage', icon: 'cost/coins', path: 'usage', component: UsagePage, headerContent: PeriodSwitch });
});
