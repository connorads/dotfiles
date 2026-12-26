import { BrandIcon } from './brand-icon.tsx';
import { RollingValue } from './rolling-value.tsx';
import type { AmpOverview } from '../../src/accounts/usage/amp-reading.ts';
import { Icon } from '../components/ui/icon.tsx';
import { presentAmpUsage } from '../../src/accounts/usage/amp-presentation.ts';
import { readingAge, readingState } from '../../src/accounts/usage/format.ts';

/** `machinesNamed` says the overlay shows machine headings, so Amp names its machine too and sits at their heading level. */
export function AmpUsage({ value, message, loading, now, machinesNamed }: {
  value: AmpOverview | null; message: string | null; loading: boolean; now: Date; machinesNamed: boolean;
}) {
  const Heading = machinesNamed ? 'h2' : 'h3';
  return <section className="au-provider" role="region" aria-label="Amp usage" aria-busy={loading}>
    <Heading className="au-provider-heading"><BrandIcon brand="amp" />Amp</Heading>
    {loading && !value?.machines.length && <p className="au-note">Checking Amp…</p>}
    {!loading && !message && value?.machines.length === 0 && <p className="au-note">No machine reported Amp usage.</p>}
    {value?.machines.map(machine => {
      const reading = machine.reading;
      const presentation = reading.status === 'ok' ? presentAmpUsage(reading.text) : null;
      const host = machinesNamed || value.machines.length > 1 ? machine.hostName : null;
      const stale = reading.status === 'ok' && readingState(reading.observedAt, [], now) !== 'fresh';
      return <section className="au-account" key={machine.hostId}>
        <header className="au-line">
          {(presentation?.account || host) && <div className="au-account-heading">
            {host && <span className="au-account-name" title={host}>{host}</span>}
            {presentation?.account && <span className="au-email" title={presentation.account}>{presentation.account}</span>}
          </div>}
          {(stale || presentation?.settingsUrl) && <span className="au-status">
            {stale && <span data-tone="warning" title={new Date(reading.observedAt).toLocaleString()}>{readingAge(reading.observedAt, now)}</span>}
            {presentation?.settingsUrl && <a className="au-amp-link" href={presentation.settingsUrl} target="_blank" rel="noopener noreferrer">
              Manage credits<Icon name="ArrowUpRight" className="size-3" aria-hidden="true" />
            </a>}
          </span>}
        </header>
        {presentation ? <>
          {/* Balances have no limit to measure against, so the amount takes the meter's place. */}
          {presentation.balances.length > 0 && <div role="table" aria-label="Amp balances" className="au-rows">
            {presentation.balances.map(balance => <div className="au-row au-amp-row" role="row" key={balance.label}>
              <span className="au-row-label" role="rowheader">{balance.label}</span>
              <span className="au-amp-amount" role="cell"><RollingValue value={balance.amount} /></span>
              <span className="au-row-detail" role="cell">remaining</span>
            </div>)}
          </div>}
          {presentation.details.length > 0 && <p className="au-note au-amp-details">{presentation.details.join('\n')}</p>}
          {machine.message && <p className="au-note">Showing previous reading. {machine.message}</p>}
        </> : reading.status === 'unavailable' && <p className="au-note">{reading.message}</p>}
      </section>;
    })}
    {message && <p className="au-note">{message}</p>}
  </section>;
}
