import { useCallback, useEffect, useRef, useState } from 'react';
import { definePluginApp, experimental_Icon as Icon, useBbNavigate, useRealtime, useRpc } from '@get-bb/plugin-sdk/app';
import { Chip, ChipPopover, ChipValue } from '@bb-plugins/chip';
import type { PluginThreadHeaderActionProps } from '@get-bb/plugin-sdk';
import type { rpcContract, ThreadView } from './contracts.ts';
import { describeThread, threadSpend, ThreadCostSummary } from './thread-summary.tsx';
import { PeriodSwitch, UsagePage } from './page.tsx';
import './app.css';
export { describeThread };

function CostChip({ threadId, isCompactViewport }: PluginThreadHeaderActionProps) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [view, setView] = useState<ThreadView | null>(null);
  const latest = useRef(0);
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  // Only the newest reply lands, and a failed refresh keeps the last estimate rather than hiding the chip.
  const load = useCallback(() => {
    const request = ++latest.current;
    rpc.call('thread', { threadId }).then(value => { if (request === latest.current) setView(value); }, () => {});
  }, [rpc, threadId]);
  useEffect(() => { setView(null); setTrigger(null); load(); }, [load]);
  useRealtime('usage-changed', load);
  const spend = view && threadSpend(view);
  if (trigger && !spend?.split) setTrigger(null);
  if (!view || !spend) return null;
  const { amount, split } = spend;
  const summary = describeThread(view, spend);
  const openUsage = () => {
    setTrigger(null);
    navigate.toPluginPanel('usage', { subPath: `thread/${threadId}` });
  };
  return <>
    <Chip className="cost-chip" icon={<Icon name="cost/coins" />} aria-label={`Thread cost. ${summary}`} title={summary}
      expanded={split ? trigger !== null : undefined}
      onClick={event => split ? setTrigger(trigger ? null : event.currentTarget) : openUsage()}>
      {!isCompactViewport && <ChipValue>{amount}</ChipValue>}
    </Chip>
    {split && trigger && <ChipPopover aria-label="Thread cost" trigger={() => trigger} anchor={null} width={330} onClose={() => setTrigger(null)}>
      <ThreadCostSummary spend={spend} onOpenUsage={openUsage} />
    </ChipPopover>}
  </>;
}

export default definePluginApp(app => {
  app.slots.experimental_threadHeaderAction({ id: 'cost', title: 'Thread cost', component: CostChip });
  app.slots.navPanel({ id: 'usage', title: 'Usage', icon: 'cost/coins', path: 'usage', component: UsagePage, headerContent: PeriodSwitch });
});
