import { Fragment } from 'react';
import type { ConnectionAppView } from './contracts.ts';

/** App names in one line. Accounts show inline while there are at most two apps, and in each name's title always. */
export function AppList({ apps, max }: { apps: readonly ConnectionAppView[]; max: number }) {
  const hidden = Math.max(0, apps.length - max);
  return <span className="ex-app-list">
    {apps.slice(0, max).map((app, index) => <Fragment key={`${app.app}:${app.account ?? ''}`}>
      {index > 0 && <span className="ex-sep" aria-hidden="true">·</span>}
      <span data-ok={app.ok ? 'true' : 'false'} title={app.reason ?? (app.account ? `${app.app} · ${app.account}` : app.app)}>
        {!app.ok && <span className="ex-dot ex-app-dot" data-state="warn" aria-hidden="true" />}
        <span>{app.app}</span>
        {apps.length <= 2 && app.account && <span className="ex-muted"> ({app.account})</span>}
      </span>
    </Fragment>)}
    {hidden > 0 && <span className="ex-muted"> +{hidden} more</span>}
  </span>;
}
