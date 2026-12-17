import { useEffect, useRef, useState } from 'react';
import { ChipPopover } from '@bb-plugins/chip';
import { formatModel, formatTimeRange, type ExperimentState } from './src/experiment.ts';

export const EV_PROBE_PROMPT = 'Print your reasoning effort as a number (no tools).';

type Props = {
  state: ExperimentState;
  trigger: () => HTMLButtonElement | null;
  onClose: () => void;
};

export function ExperimentPopover({ state, trigger, onClose }: Props) {
  const [copied, setCopied] = useState<'hash' | 'probe' | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(timer.current), []);

  const primary = (state.active
    ? state.experiments.find(hit => hit.atis === state.active)
    : state.experiments.at(-1)) ?? state.experiments[0]!;
  const isActive = state.active !== null;
  const baselineLatches = Math.max(0, state.totalLatches - state.experimentLatches);
  const range = formatTimeRange(primary.firstSeenAt, primary.lastSeenAt);

  function copyText(kind: 'hash' | 'probe', text: string) {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(kind);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(null), 1600);
    }, () => {});
  }

  return (
    <ChipPopover aria-label="Claude experiment details" trigger={trigger} anchor={null} width={340} panelClassName="ce-panel" onClose={onClose}>
      <header className="ce-status" data-active={isActive || undefined}>
        <div className="ce-headline">
          <strong>{isActive ? 'Active experiment' : 'Seen earlier in thread'}</strong>
          {range && <span className="ce-range">{range}</span>}
        </div>
        <div className="ce-token-row">
          <code className="ce-token" title={primary.atis}>{primary.atis}</code>
          <button type="button" className="ce-btn" onClick={() => copyText('hash', primary.atis)}>
            {copied === 'hash' ? 'Copied' : 'Copy'}
          </button>
        </div>
        {primary.experimentKey && (
          <p className="ce-key">
            <span>Key</span>
            <code>{primary.experimentKey}</code>
          </p>
        )}
      </header>

      <dl className="ce-stats">
        <div className="ce-stat">
          <dt>Experiment</dt>
          <dd>{primary.requests > 0 ? `${primary.requests} req` : `${primary.latches} latch`}</dd>
          <dd className="ce-sub">
            {primary.latches} latch{primary.latches === 1 ? '' : 'es'}
            {baselineLatches > 0 ? ` · ${baselineLatches} baseline` : ''}
          </dd>
        </div>
        <div className="ce-stat">
          <dt>Public model</dt>
          <dd>{formatModel(primary.models.at(-1) ?? state.lastModel)}</dd>
          <dd className="ce-sub">{state.lastEffort ? `effort ${state.lastEffort}` : 'effort unknown'}</dd>
        </div>
      </dl>

      {state.experiments.length > 1 && (
        <section className="ce-history">
          <h3>Tokens seen in this thread ({state.experiments.length})</h3>
          <ul>
            {state.experiments.map(hit => (
              <li key={hit.atis} data-current={hit.atis === state.active || undefined}>
                <code>{hit.atis}</code>
                <span>
                  {hit.requests > 0 ? `${hit.requests} req` : `${hit.latches} latch`}
                  {hit.atis === state.active ? ' · now' : ''}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="ce-probe">
        <p className="ce-note">
          <code>atis</code> flags any server-side experiment, including new checkpoints or behaviour tweaks.
        </p>
        <div className="ce-probe-row">
          <span className="ce-ref">On xhigh: Sonnet 15 vs 30 · Opus 25 vs 40</span>
          <button type="button" className="ce-btn" onClick={() => copyText('probe', EV_PROBE_PROMPT)}>
            {copied === 'probe' ? 'Copied probe' : 'Copy EV probe'}
          </button>
        </div>
      </section>
    </ChipPopover>
  );
}
