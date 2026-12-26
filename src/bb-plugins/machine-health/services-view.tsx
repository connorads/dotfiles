import { useState } from 'react';
import type { AppProcess } from './src/triage.ts';
import type { Service } from './src/services.ts';
import { serviceThreadEvidence } from './src/services.ts';
import { humanMb } from './src/format.ts';

export type EndProcess = (pid: number, command: string, started: string) => Promise<void>;

export function ProcessRows({ processes, busy, onEnd }: { processes: AppProcess[]; busy: boolean; onEnd: EndProcess }) {
  return <ul className="mh-procs">
    {processes.map(proc => <li key={`${proc.pid}-${proc.started}`}>
      <span className="mh-mb">≈{humanMb(proc.mb)}</span>
      <code title={proc.command}>{proc.pid} {proc.command}</code>
      {proc.owner !== null ? <span className="mh-why">{proc.owner === 'thread' ? 'BB thread' : 'BB infrastructure'}</span>
        // Without a start time a later process with this PID looks the same, so no stop is offered, and the row says why.
        : !proc.started ? <span className="mh-why">start time unknown</span>
        : <details className="mh-stop">
          <summary className="mh-button" aria-label={`Stop process ${proc.pid}`} aria-disabled={busy}
            onClick={event => { if (busy) event.preventDefault(); }}>Stop…</summary>
          <div className="mh-confirm">
            <span>Stop PID {proc.pid}?</span>
            <button type="button" className="mh-button" aria-disabled={busy} onClick={event => {
              if (busy) return;
              const detail = event.currentTarget.closest('details');
              if (detail) { detail.open = false; detail.querySelector('summary')?.focus(); }
              if (proc.started) void onEnd(proc.pid, proc.command, proc.started);
            }}>Stop process</button>
            <button type="button" className="mh-button" data-mh-cancel onClick={event => {
              const detail = event.currentTarget.closest('details');
              if (detail) { detail.open = false; detail.querySelector('summary')?.focus(); }
            }}>Cancel</button>
          </div>
        </details>}
    </li>)}
  </ul>;
}

function age(seconds: number | null): string {
  if (seconds === null) return 'Age unknown';
  if (seconds < 60) return 'Under a minute';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m old`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h old`;
  return `${Math.floor(seconds / 86400)}d old`;
}

export function Services({ services, error, busy, onEnd }: { services: Service[]; error: string | null; busy: boolean; onEnd: EndProcess }) {
  const [all, setAll] = useState(false);
  return <section aria-label="Development services">
    {error && <p role="status" className="mh-error">{error}</p>}
    {services.length === 0 && <p className="mh-note">No recognised development services found. Check Apps for other processes.</p>}
    <ul className="mh-list mh-services">
      {(all ? services : services.slice(0, 5)).map(service => <li key={service.rootPid}>
        <details className="mh-service" data-thread-status={service.threadStatus}>
          <summary className="mh-disclosure">
            <span className="mh-service-name"><strong>{service.cwd?.split('/').filter(Boolean).slice(-2).join(' / ') ?? service.name}</strong>
              <span>{[service.cwd ? service.name : null, age(service.ageSec), `${service.processes.length} ${service.processes.length === 1 ? 'process' : 'processes'}`].filter(Boolean).join(' · ')}</span>
              {service.threadStatus && <span className="mh-service-thread">{serviceThreadEvidence(service)}</span>}</span>
            <span className="mh-mb">≈{humanMb(service.mb)}</span>
          </summary>
          <div className="mh-service-detail">
            <p className="mh-note">{service.evidence}</p>
            <dl className="mh-rows">
              <div><dt>Directory</dt><dd className={service.cwd ? 'mh-path' : undefined}>{service.cwd ?? 'Unavailable'}</dd></div>
              <div><dt>Listeners</dt><dd>{service.listeners.join(', ') || 'None reported'}</dd></div>
            </dl>
            <p className="mh-note">Check the owning work before stopping a process. Workers may remain after their server exits.</p>
            <ProcessRows processes={service.processes} busy={busy} onEnd={onEnd} />
          </div>
        </details>
      </li>)}
    </ul>
    {services.length > 5 && <button type="button" className="mh-link mh-more" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${services.length} services`}</button>}
    {services.length === 50 && <p className="mh-note">Showing the first 50 services by footprint.</p>}
  </section>;
}
