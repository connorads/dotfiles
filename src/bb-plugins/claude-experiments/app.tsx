import { useCallback, useEffect, useRef, useState } from 'react';
import { definePluginApp, experimental_Icon as Icon, useRealtime, useRpc } from '@get-bb/plugin-sdk/app';
import { Chip, ChipDot, ChipValue } from '@bb-plugins/chip';
import { registerThreadHeaderChip, type ThreadHeaderChipProps } from '@bb-plugins/chip/header';
import type { rpcContract } from './contracts.ts';
import { formatModel, shortToken, type ExperimentState } from './src/experiment.ts';
import { ExperimentPopover } from './popover.tsx';
import './app.css';

function describe(state: ExperimentState): string {
  const current = (state.active
    ? state.experiments.find(hit => hit.atis === state.active)
    : state.experiments.at(-1)) ?? state.experiments[0]!;
  const lines = [
    state.active ? `Active Claude experiment: ${current.atis}` : `Claude experiment seen earlier: ${current.atis}`,
  ];
  if (current.experimentKey) lines.push(`Key: ${current.experimentKey}`);
  const model = formatModel(current.models.at(-1) ?? state.lastModel);
  lines.push(`${model}${state.lastEffort ? ` (${state.lastEffort})` : ''} · ${current.latches} latch${current.latches === 1 ? '' : 'es'}`);
  if (state.experiments.length > 1) lines.push(`${state.experiments.length} distinct tokens in thread`);
  return lines.join('\n');
}

function ExperimentChip({ threadId, isCompactViewport }: ThreadHeaderChipProps) {
  const rpc = useRpc<typeof rpcContract>();
  const [state, setState] = useState<ExperimentState | null>(null);
  const [open, setOpen] = useState(false);
  const chip = useRef<HTMLButtonElement | null>(null);
  const latest = useRef(0);
  const shown = useRef(0);

  const load = useCallback(() => {
    const call = ++latest.current;
    rpc.call('thread', { threadId }).then(next => {
      if (call <= shown.current) return;
      shown.current = call;
      setState(next);
    }, () => {});
  }, [rpc, threadId]);

  useEffect(() => {
    setState(null);
    setOpen(false);
    load();
    return () => { shown.current = ++latest.current; };
  }, [load]);

  useRealtime('experiment-changed', (payload: unknown) => {
    if ((payload as { threadId?: unknown } | null)?.threadId === threadId) load();
  });

  if (!state || state.experiments.length === 0) {
    if (open) setOpen(false);
    return null;
  }

  const current = (state.active
    ? state.experiments.find(hit => hit.atis === state.active)
    : state.experiments.at(-1)) ?? state.experiments[0]!;
  const active = state.active !== null;
  const label = active ? `exp ${shortToken(current.atis)}` : `was ${shortToken(current.atis)}`;
  const summary = describe(state);

  return (
    <>
      <Chip
        className="claude-experiments"
        tone={active ? 'warn' : undefined}
        icon={<Icon name="claude-experiments/flask" />}
        expanded={open}
        aria-label={`Claude experiment ${current.atis}. ${summary}`}
        title={summary}
        onClick={event => {
          chip.current = event.currentTarget;
          setOpen(prev => !prev);
        }}
      >
        {!isCompactViewport && <ChipValue>{label}</ChipValue>}
        <ChipDot tone="warn" className={active ? undefined : 'ce-inactive'}>
          {state.experiments.length > 1 ? state.experiments.length : null}
        </ChipDot>
      </Chip>
      {open && <ExperimentPopover state={state} trigger={() => chip.current} onClose={() => setOpen(false)} />}
    </>
  );
}

export default definePluginApp(app => {
  registerThreadHeaderChip(app, { id: 'claude-experiments', title: 'Claude experiment', component: ExperimentChip });
});
