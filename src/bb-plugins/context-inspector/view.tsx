import { useState, type ReactNode } from 'react';
import { describeObservation, reconcileMessage, targetKey, type Target, type ObservationState } from './observation';
import { previewIntroduction } from './patch-preview';
import { fixtures, fixtureOwner, fixtureTarget, fixtureInventory } from './fixtures';
import { contextInput } from './src/context-input';
import { formatShare } from './src/format';
import { ShareBar } from './src/share-bar';
import { buildContextView } from './src/view-model';
import './src/context-panel.css';
import './view.css';

export interface ContextInspectorViewProps {
  target: Target;
  state: ObservationState;
  ownerText: string;
  synthetic?: boolean;
  ownerUnavailable?: string;
  savedIntroduction?: boolean;
  onExportPatch?: (patch: string) => void;
  inventory?: { rows: { pluginId: string; enabled: boolean; kind: string; id: string; label: string }[]; truncated: boolean } | null;
  inventoryError?: string;
  controls?: ReactNode;
  native?: ReactNode;
  providerId?: string;
  /** Absent on a BB that cannot open thread tabs. */
  onOpenPanel?: () => void;
  panelOpen?: boolean;
}
export function ContextInspectorView(props: ContextInspectorViewProps) {
  // A target change discards the previous target's draft.
  return <InspectorTarget key={targetKey(props.target)} {...props} />;
}
function InspectorTarget({ target, state, ownerText, synthetic = false, ownerUnavailable, savedIntroduction, onExportPatch, inventory, inventoryError, controls, native, providerId = '', onOpenPanel, panelOpen = false }: ContextInspectorViewProps) {
  const [tab, setTab] = useState<'recorded' | 'sources' | 'future'>('recorded');
  const [sourceQuery, setSourceQuery] = useState('');
  const [introduction, setIntroduction] = useState(() => {
    const current = previewIntroduction(ownerText, false);
    return current.ok ? current.previous ?? savedIntroduction ?? true : savedIntroduction ?? true;
  });
  const observation = describeObservation(target, state);
  const preview = ownerUnavailable ? { ok: false as const, error: ownerUnavailable } : previewIntroduction(ownerText, introduction);
  const usage = observation.kind === 'recorded' ? observation.usage : undefined;
  const capacityKnown = usage && Number.isFinite(usage.modelContextWindow) && usage.modelContextWindow > 0 && Number.isFinite(usage.usedTokens) && usage.usedTokens >= 0;
  const unmeasured = observation.kind === 'unmeasured';
  const summary = buildContextView(contextInput({ observation, sessionId: target.providerSessionId, providerId, model: null, report: null }));
  const reconcile = observation.reconcile;
  const reconcileNote = reconcile ? reconcileMessage(reconcile) : null;
  const percent = capacityKnown ? Math.min(100, usage.usedTokens / usage.modelContextWindow * 100) : undefined;
  return <section className="context-inspector" aria-label="Context inspector">
    <header className="ci-header">
      <div className="ci-eyebrow"><span className="ci-status-dot" /> Context inspector<span className="ci-spacer" />{controls}</div>
      <div className="ci-headline"><h2 aria-label={unmeasured ? 'Not measured' : undefined}>{usage ? usage.usedTokens.toLocaleString('en-GB') : unmeasured ? '--' : 'Context'}</h2>
        <span>{usage ? 'tokens in this session' : unmeasured ? 'not measured yet' : 'Session overview'}</span>
        {percent !== undefined && <span className="ci-pill">{Math.round(percent)}% used</span>}</div>
      {capacityKnown && summary.kind === 'measured' && <div className="cx"><ShareBar view={summary} /></div>}
      <div className="ci-capacity">{usage ? <><span>{capacityKnown ? `${usage.usedTokens.toLocaleString('en-GB')} / ${usage.modelContextWindow.toLocaleString('en-GB')} tokens` : `${usage.usedTokens.toLocaleString('en-GB')} tokens, window size unknown`}</span><span>{usage.estimated ? 'Estimated' : 'Reported'} usage</span></> : <span>{unmeasured ? observation.message : 'No usage report available'}</span>}</div>
      {onOpenPanel && <button className="ci-inline-action ci-open-panel" type="button" onClick={onOpenPanel}>{panelOpen ? 'Show side panel' : 'Open in side panel'} <span aria-hidden="true">→</span></button>}
    </header>
    {synthetic && <p className="ci-fixture">Synthetic fixture. Values are for rendering tests.</p>}
    <nav className="ci-tabs" aria-label="Context views">
      <button type="button" aria-pressed={tab === 'recorded'} onClick={() => setTab('recorded')}>Overview</button>
      <button type="button" aria-pressed={tab === 'sources'} onClick={() => setTab('sources')}>Sources{inventory && <span title="Tool and skill registrations">{inventory.rows.length}</span>}</button>
      <button type="button" aria-pressed={tab === 'future'} onClick={() => setTab('future')}>Configure</button>
    </nav>
    <div className="ci-content" role="region" aria-label="Scrollable context details" tabIndex={0}
      onMouseDown={event => event.stopPropagation()} onWheel={event => event.stopPropagation()}
      onKeyDown={event => {
        if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) event.stopPropagation();
      }}>
    {/* The native panel stays mounted on other tabs so its report and pending read survive a tab change. */}
    {native && <div hidden={tab !== 'recorded'}>{native}</div>}
    {tab === 'recorded' ? <div aria-label="Recorded context">
      {observation.kind === 'recorded' && observation.snapshot && <div className="ci-section-heading"><h3>Context breakdown</h3><span>Share of context window</span></div>}
      {observation.kind === 'recorded' && observation.snapshot ? <>
        {reconcile?.kind === 'mismatch' && <p className="ci-alert" role="status">{reconcileNote}</p>}
        <div className="ci-categories">{observation.categories.map((category, index) => <div className="ci-category" key={`${category.id}-${index}`}>
          <div><span>{category.label} <small className="ci-category-kind">{category.kind}</small></span><span className="ci-number">{category.shown.toLocaleString('en-GB')} <small>tokens</small></span></div>
          {reconcile?.kind !== 'mismatch' && <div className="ci-category-track" data-kind={category.kind}><i style={{ width: `${capacityKnown ? Math.min(100, Math.max(0, category.shown / usage.modelContextWindow * 100)) : 0}%` }} /></div>}
          {category.entries.length > 0 && <details className="ci-recorded-entries"><summary>{category.entries.length} reported sources</summary>
            {[...category.entries].sort((a, b) => b.tokens - a.tokens).map((entry, entryIndex) => <div className="ci-native-entry" key={`${entry.id}-${entryIndex}`}><span>{entry.label}</span><span className="ci-number">{entry.tokens.toLocaleString('en-GB')} tokens</span></div>)}
            {category.entries.reduce((sum, entry) => sum + entry.tokens, 0) !== category.tokens && <p className="ci-note">Source estimates and category total are independently reported.</p>}
          </details>}
        </div>)}
          {reconcile?.kind === 'under' && <div className="ci-category" data-residual="">
            <div><span>Unattributed <small className="ci-category-kind">{formatShare(reconcile.share)} of used</small></span><span className="ci-number">{reconcile.residual.toLocaleString('en-GB')} <small>tokens</small></span></div>
            <div className="ci-category-track" data-kind="unattributed"><i style={{ width: `${capacityKnown ? Math.min(100, reconcile.residual / usage.modelContextWindow * 100) : 0}%` }} /></div>
          </div>}
        </div>
        {reconcileNote && reconcile?.kind !== 'mismatch' && <p className="ci-note">{reconcileNote}</p>}
        <p className="ci-note" role="status">{observation.message}</p>
      </> : <div className="ci-report-summary">
        {capacityKnown && <div className="ci-remaining"><span>Remaining capacity</span><strong>{Math.max(0, usage.modelContextWindow - usage.usedTokens).toLocaleString('en-GB')} <small>tokens</small></strong></div>}
        <p role="status">{observation.message.startsWith('Attribution unavailable') ? 'BB reports the total for this session, but no counts by file, tool or skill.' : observation.message}</p>
        {usage && <button className="ci-inline-action" type="button" onClick={() => setTab('sources')}>Browse current plugin sources <span aria-hidden="true">→</span></button>}
      </div>}

      {observation.kind === 'recorded' && observation.snapshot && <p className="ci-note">Category labels do not prove that a specific file, skill or plugin entered this session.</p>}
    </div> : tab === 'sources' ? <SourceInventory inventory={inventory} error={inventoryError} query={sourceQuery} onQueryChange={setSourceQuery} /> : <div aria-label="Future owner preview">
      <div className="ci-section-heading"><h3>Future sessions</h3><span>Patch preview only</span></div>
      <p className="ci-intro">Review a change to your declarative configuration, then export it for Git.</p>
      <div className="ci-setting"><label><span><strong>BB Guide introduction</strong><small>Include BB guidance when a session starts.</small></span>
        <input type="checkbox" disabled={!preview.ok} checked={introduction} onChange={event => setIntroduction(event.target.checked)} /></label>
        <div className="ci-setting-state"><span>Saved <b>{savedIntroduction === undefined ? 'Unknown' : savedIntroduction ? 'On' : 'Off'}</b></span>
          <span>Owner <b>{!preview.ok ? 'Unknown' : preview.previous === undefined ? 'Unmanaged' : preview.previous ? 'On' : 'Off'}</b></span>
          <span className={preview.ok && preview.patch ? 'ci-change-label' : undefined}>Draft <b>{introduction ? 'On' : 'Off'}</b></span></div>
      </div>
      {!preview.ok ? <p className="ci-alert" role="alert">{preview.error}</p> : <>
        <div className="ci-patch-heading"><span>{preview.patch ? '1 setting changed' : 'No desired-value change.'}</span>{onExportPatch && <button className="ci-primary" type="button" disabled={!preview.patch} onClick={() => onExportPatch(preview.patch)}>Export private patch <span aria-hidden="true">↓</span></button>}</div>
        {preview.patch && <pre className="ci-diff" aria-label="Patch preview">{preview.patch.split('\n').map((line, index) => <span key={index} data-kind={line.startsWith('+') ? 'add' : line.startsWith('-') ? 'remove' : 'context'}>{line}{'\n'}</span>)}</pre>}
        <details className="ci-disclosure"><summary>Desired-owner JSON</summary><pre>{preview.desiredJson}</pre></details>
      </>}
      <p className="ci-owner-path">.config/bb/plugin-config.json</p>
      <p className="ci-note">Export changes no files. Apply through the owner reconciler after review. Earlier conversation content remains.</p>
      <p className="ci-note">Historical session configuration is unknown. Saved values describe current settings.</p>
    </div>}
    </div>
    <details className="ci-session ci-disclosure"><summary>Session details{state.kind === 'recorded' && <span title={state.observation.receivedAt}>Read {new Date(state.observation.receivedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}</span>}</summary>
      <dl><dt>Thread</dt><dd>{target.threadId}</dd><dt>Host</dt><dd>{target.hostId}</dd><dt>Provider session</dt><dd>{target.providerSessionId ?? 'Unknown'}</dd>
        {state.kind === 'recorded' && <><dt>Received</dt><dd>{state.observation.receivedAt}</dd></>}
        {observation.kind === 'recorded' && observation.snapshot && <><dt>Model</dt><dd>{observation.snapshot.model}</dd><dt>Captured</dt><dd>{observation.snapshot.capturedAt}</dd><dt>Snapshot session</dt><dd>{observation.snapshot.providerSessionId}</dd></>}
      </dl>
    </details>
  </section>;
}

function SourceInventory({ inventory, error, query, onQueryChange }: Pick<ContextInspectorViewProps, 'inventory'> & { error?: string; query: string; onQueryChange: (query: string) => void }) {
  const rows = inventory?.rows ?? [];
  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    if (!`${row.pluginId} ${row.label} ${row.id} ${row.kind}`.toLowerCase().includes(query.toLowerCase())) continue;
    const group = groups.get(row.pluginId) ?? [];
    group.push(row);
    groups.set(row.pluginId, group);
  }
  return <div aria-label="Current source inventory">
    <div className="ci-section-heading"><h3>Plugin sources</h3><span>Current registrations</span></div>
    <p className="ci-intro">Available tools and skills, grouped by the plugin that supplies them.</p>
    <input className="ci-search" type="search" aria-label="Filter sources" placeholder="Filter plugins, tools and skills…" value={query} onChange={event => onQueryChange(event.target.value)} />
    {error && <p className="ci-alert" role="status">{error}</p>}
    {[...groups].map(([pluginId, items]) => <details className="ci-source-group" key={pluginId} open={query ? true : undefined}>
      <summary><span className="ci-source-name">{pluginId}</span><span className="ci-source-count">{items.filter(row => row.kind === 'agent-tool').length} {items.filter(row => row.kind === 'agent-tool').length === 1 ? 'tool' : 'tools'} · {items.filter(row => row.kind === 'skill').length} {items.filter(row => row.kind === 'skill').length === 1 ? 'skill' : 'skills'}</span><span className="ci-pill" data-disabled={!items[0]?.enabled}>{items[0]?.enabled ? 'Enabled' : 'Disabled'}</span></summary>
      <ul>{items.map((row, index) => <li key={`${row.id}-${index}`}><span>{row.label}<small>{row.id}</small></span><span className="ci-kind">{row.kind === 'agent-tool' ? 'Tool' : 'Skill'}</span></li>)}</ul>
    </details>)}
    {!error && groups.size === 0 && <div className="ci-empty"><strong>{query ? 'No matching sources' : 'No tool or skill registrations'}</strong><p>{query ? 'Try a plugin name or capability.' : 'No plugin inventory is available for this view.'}</p></div>}
    {inventory?.truncated && <p className="ci-note">Limited to 200 registrations.</p>}
    <p className="ci-note">Registrations do not prove inclusion in this session. External MCP tools and instruction bodies are outside this inventory.</p>
  </div>;

}

/** Plain React driver. No BB hooks, network requests or provider launches. */
export function FixtureContextInspector() {
  const [selected, setSelected] = useState<keyof typeof fixtures>('Count only');
  return <>
    <label> Synthetic scenario <select value={selected} onChange={event => {
      const name = event.target.value;
      const selectedName = Object.keys(fixtures).find(key => key === name);
      if (selectedName === 'Count only' || selectedName === 'Categories' || selectedName === 'Unavailable' || selectedName === 'Late other target') setSelected(selectedName);
    }}>{Object.keys(fixtures).map(name => <option key={name}>{name}</option>)}</select></label>
    <ContextInspectorView target={fixtureTarget} state={fixtures[selected]} ownerText={fixtureOwner} inventory={fixtureInventory} synthetic />
  </>;
}
