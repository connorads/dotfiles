import { useEffect, useId, useRef, useState, type KeyboardEvent, type MutableRefObject } from 'react';
import type { ToolRow } from './contracts.ts';
import { Retry } from './retry.tsx';
import { connectorPolicyKey, DEFAULT_CONNECTOR_MODE, type Access, type ConnectorMode } from './src/policy.ts';
import {
  CONNECTOR_MODES, connectorModeShortLabel, filterConnectors, filterTools,
  pickDefaultProfile, summarizeTools, type ToolFilter,
} from './src/tools-view.ts';
import {
  loadConnectors, message, rpc, setConnectorModeLocal, setToolError, toolErrorKey, useConnectors,
} from './store.ts';

/** One profile's connector, so saves and errors stay with the list they were made in. */
const sourceKey = (profile: string, connector: string) => JSON.stringify([profile, connector]);
const toolKey = (source: string, tool: string) => JSON.stringify([source, tool]);

export type ReadOnlyNotice = {
  profile: string;
  busy?: boolean;
  error?: string | null;
  onUseDirectly?: () => void;
};

export function ToolsPanel({
  fixedProfile,
  compact = false,
  autoFocusSearch = false,
  readOnlyNotice,
  excludedConnectors,
  onEnableConnector,
  enableConnectorBusy = false,
  statusAnnouncement,
  clearFilterRef,
}: {
  fixedProfile?: string;
  compact?: boolean;
  autoFocusSearch?: boolean;
  readOnlyNotice?: ReadOnlyNotice;
  excludedConnectors?: ReadonlySet<string>;
  onEnableConnector?: (connector: string) => void;
  enableConnectorBusy?: boolean;
  statusAnnouncement?: string | null;
  /** Allows parent Escape handler to clear an active search filter from anywhere inside Tools. */
  clearFilterRef?: MutableRefObject<(() => boolean) | null>;
}) {
  const { view, connectors, revision, toolErrors } = useConnectors();
  const [profile, setProfile] = useState<string>(fixedProfile ?? '');
  const [connector, setConnector] = useState<string>('');
  const [connectorQuery, setConnectorQuery] = useState('');
  const [loaded, setLoaded] = useState<{ source: string; mode: ConnectorMode; rows: ToolRow[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState(0);
  const [filter, setFilter] = useState('');
  const [mode, setMode] = useState<ToolFilter>('all');
  const [saving, setSaving] = useState<ReadonlyMap<string, Access>>(new Map());
  const [savingMode, setSavingMode] = useState(false);
  const [resetting, setResetting] = useState(false);
  const savingNow = useRef(saving);
  savingNow.current = saving;
  /** Synchronous lock so rapid clicks never fire duplicate setAccess calls before React commits. */
  const inFlight = useRef(new Set<string>());
  /** Most recent confirmed save per toolKey, protecting against an earlier tools response arriving late. */
  const confirmed = useRef(new Map<string, { access: Access; seq: number }>());
  const mutationSeq = useRef(0);
  const fetchSeq = useRef(0);

  const connectorSearchRef = useRef<HTMLInputElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const tabRefs = useRef(new Map<string, HTMLButtonElement>());
  const hadReadOnlyNotice = useRef(Boolean(readOnlyNotice));
  const idPrefix = useId();

  useEffect(() => {
    if (!clearFilterRef) return;
    clearFilterRef.current = () => {
      if (filter) {
        setFilter('');
        searchRef.current?.focus({ preventScroll: true });
        return true;
      }
      if (connectorQuery) {
        setConnectorQuery('');
        connectorSearchRef.current?.focus({ preventScroll: true });
        return true;
      }
      return false;
    };
    return () => { clearFilterRef.current = null; };
  }, [clearFilterRef, filter, connectorQuery]);

  const profiles = view?.profiles ?? [];

  // Lock the initial Settings profile once so later project-default edits never yank it mid-task.
  useEffect(() => {
    if (fixedProfile || profiles.length === 0) return;
    if (profile && profiles.includes(profile)) return;
    const picked = pickDefaultProfile(profiles, view?.defaultChoice, view?.projects ?? [], connectors);
    if (picked) setProfile(picked);
  }, [fixedProfile, profile, profiles, view?.defaultChoice, view?.projects, connectors]);

  const chosen = fixedProfile ?? (profile && profiles.includes(profile)
    ? profile
    : pickDefaultProfile(profiles, view?.defaultChoice, view?.projects ?? [], connectors));

  const list = chosen ? connectors.get(chosen) : undefined;
  const connectorNames = list && list !== 'loading' && !list.error ? list.list : [];
  const connectorModes = (chosen ? view?.modes?.[chosen] : undefined)
    ?? (list && list !== 'loading' && !list.error ? list.modes : undefined)
    ?? {};
  const visibleConnectors = filterConnectors(connectorNames, connectorQuery);

  useEffect(() => {
    if (chosen) void loadConnectors(chosen);
  }, [chosen]);

  useEffect(() => {
    if (connectorNames.length === 0) return;
    if (connector && connectorNames.includes(connector)) return;
    setConnector(connectorNames[0]!);
  }, [chosen, connectorNames.join('\0'), connector]);

  const activeConnector = connectorNames.includes(connector) ? connector : '';
  const source = sourceKey(chosen, activeConnector);
  const tools = loaded?.source === source ? loaded.rows : null;
  const activeMode: ConnectorMode = loaded?.source === source
    ? loaded.mode
    : (activeConnector ? (connectorModes[connectorPolicyKey(activeConnector)] ?? DEFAULT_CONNECTOR_MODE) : DEFAULT_CONNECTOR_MODE);

  const useConnectorPills = connectorNames.length > 0 && connectorNames.length <= 8;

  // Move focus cleanly to the connector filter (many connectors) or tool search box on entry.
  const didAutoFocus = useRef(false);
  useEffect(() => {
    if (!autoFocusSearch || didAutoFocus.current) return;
    if (!useConnectorPills && connectorNames.length > 8) {
      didAutoFocus.current = true;
      const active = document.activeElement;
      const neutral = !active || active === document.body || active.tagName === 'DIALOG'
        || active.getAttribute('aria-label') === 'Back to profiles';
      if (neutral) connectorSearchRef.current?.focus({ preventScroll: true });
      return;
    }
    if (!tools || tools.length === 0) return;
    didAutoFocus.current = true;
    const active = document.activeElement;
    const neutral = !active || active === document.body || active.tagName === 'DIALOG'
      || active.getAttribute('aria-label') === 'Back to profiles';
    if (neutral) searchRef.current?.focus({ preventScroll: true });
  }, [autoFocusSearch, tools, useConnectorPills, connectorNames.length]);

  useEffect(() => {
    const nowHas = Boolean(readOnlyNotice);
    if (hadReadOnlyNotice.current && !nowHas) {
      const active = document.activeElement;
      const lost = !active || active === document.body || active.tagName === 'DIALOG'
        || active.getAttribute('aria-label') === 'Back to profiles';
      if (lost) searchRef.current?.focus({ preventScroll: true });
    }
    hadReadOnlyNotice.current = nowHas;
  }, [readOnlyNotice]);

  // Fetch tools on source change, manual retry, or store revision bump (cross-surface sync).
  const previousSource = useRef(source);
  useEffect(() => {
    const sourceChanged = previousSource.current !== source;
    previousSource.current = source;
    if (sourceChanged) {
      setLoaded(null);
      setError(null);
    }
    if (!chosen || !activeConnector) return;
    let live = true;
    const myFetch = ++fetchSeq.current;
    const startedAtMutation = mutationSeq.current;
    rpc().call('tools', { profile: chosen, connector: activeConnector }).then(result => {
      if (!live || fetchSeq.current !== myFetch) return;
      if (result.error) {
        setError(result.error);
        return;
      }
      setLoaded({
        source,
        mode: result.mode,
        rows: result.tools.map(row => {
          const key = toolKey(source, row.name);
          const pending = savingNow.current.get(key);
          if (pending) return { ...row, access: pending };
          const recent = confirmed.current.get(key);
          if (recent && recent.seq > startedAtMutation) return { ...row, access: recent.access };
          return row;
        }),
      });
      setError(null);
    }).catch(cause => {
      if (!live || fetchSeq.current !== myFetch) return;
      setError(message(cause));
    });
    return () => { live = false; };
  }, [chosen, activeConnector, source, retryTick, revision]);

  /** Optimistic: the toggle moves at once and moves back if the save fails. */
  async function setAccess(tool: string, access: Access) {
    const key = toolKey(source, tool);
    const before = tools?.find(row => row.name === tool)?.access;
    if (!before || before === access || inFlight.current.has(key) || !activeConnector) return;
    inFlight.current.add(key);
    const targetProfile = chosen;
    const targetConnector = activeConnector;
    const targetSource = source;
    const put = (value: Access, overridden?: boolean) => setLoaded(current => current?.source !== targetSource ? current
      : {
        ...current,
        rows: current.rows.map(row => row.name === tool
          ? { ...row, access: value, ...(overridden !== undefined ? { overridden } : {}) }
          : row),
      });
    const drop = <T,>(map: ReadonlyMap<string, T>) => { const next = new Map(map); next.delete(key); return next; };
    setToolError(targetProfile, targetConnector, tool, null);
    setSaving(current => new Map(current).set(key, access));
    put(access, true);
    try {
      await rpc().call('setAccess', { profile: targetProfile, connector: targetConnector, tool, access });
      confirmed.current.set(key, { access, seq: ++mutationSeq.current });
      put(access, true);
    } catch (cause) {
      put(before);
      setToolError(targetProfile, targetConnector, tool, message(cause));
    } finally {
      inFlight.current.delete(key);
      setSaving(drop);
    }
  }

  async function setConnectorMode(nextMode: ConnectorMode) {
    if (!chosen || !activeConnector || savingMode || nextMode === activeMode) return;
    const prevMode = activeMode;
    setSavingMode(true);
    setError(null);
    setConnectorModeLocal(chosen, activeConnector, nextMode);
    setLoaded(current => current?.source !== source ? current : { ...current, mode: nextMode });
    try {
      await rpc().call('setConnectorMode', { profile: chosen, connector: activeConnector, mode: nextMode });
      confirmed.current.clear();
      setRetryTick(n => n + 1);
    } catch (cause) {
      setConnectorModeLocal(chosen, activeConnector, prevMode);
      setLoaded(current => current?.source !== source ? current : { ...current, mode: prevMode });
      setError(message(cause));
    } finally {
      setSavingMode(false);
    }
  }

  async function resetOverrides() {
    if (!chosen || !activeConnector || resetting) return;
    setResetting(true);
    setError(null);
    try {
      await rpc().call('clearConnectorOverrides', { profile: chosen, connector: activeConnector });
      confirmed.current.clear();
      setRetryTick(n => n + 1);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setResetting(false);
    }
  }

  function selectConnector(name: string) {
    if (name === activeConnector) return;
    setConnector(name);
    setFilter('');
    setMode('all');
  }

  function onTabKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (connectorNames.length <= 1) return;
    const idx = connectorNames.indexOf(activeConnector);
    if (idx < 0) return;
    let nextIdx = -1;
    if (event.key === 'ArrowRight') nextIdx = (idx + 1) % connectorNames.length;
    else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + connectorNames.length) % connectorNames.length;
    else if (event.key === 'Home') nextIdx = 0;
    else if (event.key === 'End') nextIdx = connectorNames.length - 1;
    if (nextIdx < 0) return;
    event.preventDefault();
    const nextName = connectorNames[nextIdx]!;
    selectConnector(nextName);
    tabRefs.current.get(nextName)?.focus({ preventScroll: true });
  }

  if (!fixedProfile && view && profiles.length === 0) {
    return <p className="cc-muted">No Claude profiles found. Sign in to Claude Code in a profile to list its connectors.</p>;
  }

  const summary = tools ? summarizeTools(tools) : null;
  const shown = tools ? filterTools(tools, filter, mode) : [];
  const panelId = `${idPrefix}-tabpanel`;
  const activeTabId = `${idPrefix}-tab-${connectorNames.indexOf(activeConnector)}`;
  const isExcluded = Boolean(activeConnector && excludedConnectors?.has(activeConnector.toLowerCase()));
  const otherConnectorErrors = [...toolErrors.values()].filter(
    item => item.profile === chosen && item.connector !== activeConnector,
  );
  const modeOf = (name: string): ConnectorMode => connectorModes[connectorPolicyKey(name)] ?? DEFAULT_CONNECTOR_MODE;

  const connectorPicker = !useConnectorPills && connectorNames.length > 0 ? <div className="cc-conn-picker">
    <div className="cc-search-wrap">
      <input ref={connectorSearchRef} className="cc-input cc-search-input" type="search" aria-label="Filter connectors"
        placeholder={`Search ${connectorNames.length} connectors…`} value={connectorQuery}
        onChange={e => {
          const next = e.target.value;
          setConnectorQuery(next);
          const matches = filterConnectors(connectorNames, next);
          if (matches.length > 0 && !matches.includes(activeConnector)) selectConnector(matches[0]!);
        }} />
      {connectorQuery && <button type="button" className="cc-search-clear" aria-label="Clear connector filter"
        onClick={() => { setConnectorQuery(''); connectorSearchRef.current?.focus({ preventScroll: true }); }}>×</button>}
    </div>
    <div className={compact ? 'cc-conn-list cc-conn-list-compact' : 'cc-conn-list'} role="listbox" aria-label="Connectors">
      {visibleConnectors.length === 0
        ? <span className="cc-muted cc-conn-empty">No matching connectors.</span>
        : visibleConnectors.map(name => {
          const selected = name === activeConnector;
          const m = modeOf(name);
          const excluded = Boolean(excludedConnectors?.has(name.toLowerCase()));
          return <button key={name} type="button" role="option" className="cc-conn-option"
            aria-selected={selected} data-excluded={excluded ? '' : undefined}
            onClick={() => selectConnector(name)}>
            <span className="cc-conn-option-name">{name}</span>
            {excluded
              ? <span className="cc-conn-mode-tag">scope off</span>
              : m !== DEFAULT_CONNECTOR_MODE && <span className="cc-conn-mode-tag" data-mode={m}>{connectorModeShortLabel(m)}</span>}
          </button>;
        })}
    </div>
  </div> : null;

  const detail = <div id={panelId} role={useConnectorPills ? 'tabpanel' : undefined}
    aria-labelledby={useConnectorPills && activeConnector ? activeTabId : undefined}
    className="cc-tools-body">
    {isExcluded && <div className="cc-callout cc-callout-info" role="note">
      <p><strong>{activeConnector}</strong> is turned off in this thread's scope.</p>
      {onEnableConnector && <button type="button" className="cc-btn-inline"
        aria-disabled={enableConnectorBusy || undefined} aria-busy={enableConnectorBusy || undefined}
        onClick={() => onEnableConnector(activeConnector)}>
        {enableConnectorBusy ? 'Enabling…' : `Enable ${activeConnector} for this thread`}
      </button>}
    </div>}

    {activeConnector && <div className="cc-mode-bar">
      <div className="cc-mode-head">
        <strong className="cc-mode-title">{activeConnector}</strong>
        <span className="cc-muted">connector policy</span>
      </div>
      <div className="cc-seg cc-mode-seg" role="group" aria-label={`${activeConnector} write policy`} aria-busy={savingMode || undefined}>
        {CONNECTOR_MODES.map(item => <button key={item.value} type="button"
          data-kind={item.value === 'allow-all' ? 'allow' : item.value === 'ask-writes' ? 'ask' : 'off'}
          data-tone={item.value === 'allow-all' ? 'write' : 'read'}
          aria-pressed={activeMode === item.value} aria-disabled={savingMode || undefined}
          onClick={() => void setConnectorMode(item.value)}>
          {item.label}
        </button>)}
      </div>
    </div>}

    {error && <p className="cc-error cc-inline-alert" role="alert">
      <span>{error}</span>
      <button type="button" className="cc-link cc-link-inline" onClick={() => { setError(null); setRetryTick(n => n + 1); }}>
        <span className="cc-link-label">Retry</span>
      </button>
    </p>}
    {activeConnector && !tools && !error && <p className={compact ? 'cc-muted' : 'cc-muted cc-tools-loading'} role="status">Loading {activeConnector} tools…</p>}
    {tools && tools.length === 0 && !error && <p className="cc-muted">{activeConnector} has no tools.</p>}

    {tools && tools.length > 0 && summary && <>
      <div className="cc-tools-controls">
        <div className="cc-search-wrap">
          <input ref={searchRef} className="cc-input cc-search-input" type="search" aria-label="Filter tools"
            placeholder="Filter tools…" value={filter} onChange={e => setFilter(e.target.value)} />
          {filter && <button type="button" className="cc-search-clear" aria-label="Clear filter"
            onClick={() => { setFilter(''); searchRef.current?.focus({ preventScroll: true }); }}>×</button>}
        </div>
        <div className="cc-filter-tabs" role="group" aria-label="Filter tools by type">
          <button type="button" className="cc-filter-pill" aria-pressed={mode === 'all'} onClick={() => setMode('all')}>
            All <span className="cc-count">{summary.total}</span>
          </button>
          <button type="button" className="cc-filter-pill" aria-pressed={mode === 'writes'} onClick={() => setMode('writes')}>
            Writes <span className="cc-count">{summary.writes}</span>
          </button>
          <button type="button" className="cc-filter-pill" aria-pressed={mode === 'allowed'} onClick={() => setMode('allowed')}>
            Allowed <span className="cc-count">{summary.allowed}</span>
          </button>
        </div>
      </div>

      <div className="cc-tools-meta" role="status" aria-live="polite">
        <span className="cc-muted">
          {filter.trim() || mode !== 'all'
            ? `Showing ${shown.length} of ${summary.total}`
            : `${summary.allowed} allow · ${summary.ask} ask · ${summary.off} off`}
          {readOnlyNotice && summary.writes > 0 ? ' · writes blocked here' : ''}
        </span>
        {summary.overridden > 0 && <button type="button" className="cc-link cc-link-inline cc-reset-link"
          aria-disabled={resetting || undefined} onClick={() => void resetOverrides()}>
          <span className="cc-link-label">{resetting ? 'Resetting…' : 'Reset overrides'}</span>
        </button>}
      </div>

      {shown.length === 0 ? <p className="cc-muted cc-tools-empty">
        No tools match{filter.trim() ? ` “${filter.trim()}”` : ''}{mode !== 'all' ? ` in ${mode}` : ''}.
      </p> : <ul className={compact ? 'cc-tools cc-tools-scroll' : 'cc-tools cc-tools-settings-scroll'}>
        {shown.map(t => {
          const key = toolKey(source, t.name);
          const busy = saving.has(key) || undefined;
          const failure = toolErrors.get(toolErrorKey(chosen, activeConnector, t.name))?.error;
          const writeAllowed = !t.readOnly && t.access === 'allow';
          return <li key={t.name} className="cc-tool" data-write-allowed={writeAllowed ? '' : undefined}>
            <div className="cc-tool-text">
              <div className="cc-tool-head">
                <code>{t.name}</code>
                {!t.readOnly && <span className="cc-badge cc-badge-write">writes</span>}
                {!t.readOnly && readOnlyNotice && <span className="cc-badge cc-badge-blocked">blocked here</span>}
              </div>
              {t.description && <span className="cc-tool-desc" title={t.description}>{t.description.split('\n')[0]}</span>}
              {failure && <span className="cc-error cc-tool-error" role="alert">Could not change access. {failure}</span>}
            </div>
            <span className="cc-seg" role="group" aria-label={`${t.name} access`} aria-busy={busy}>
              <button type="button" data-kind="allow" data-tone={!t.readOnly ? 'write' : 'read'}
                aria-pressed={t.access === 'allow'} aria-disabled={busy}
                onClick={() => void setAccess(t.name, 'allow')}>Allow</button>
              <button type="button" data-kind="ask"
                aria-pressed={t.access === 'ask'} aria-disabled={busy}
                onClick={() => void setAccess(t.name, 'ask')}>Ask</button>
              <button type="button" data-kind="off"
                aria-pressed={t.access === 'off'} aria-disabled={busy}
                onClick={() => void setAccess(t.name, 'off')}>Off</button>
            </span>
          </li>;
        })}
      </ul>}
    </>}
  </div>;

  return <div className={compact ? 'cc-tools-panel cc-tools-panel-compact' : 'cc-tools-panel'}>
    {statusAnnouncement && <p className="cc-sr-only" role="status" aria-live="polite">{statusAnnouncement}</p>}

    {readOnlyNotice && <div className="cc-callout" role="note">
      <p>
        This thread inherited read-only access from its parent thread, so write tools stay blocked here even when allowed on <strong>{readOnlyNotice.profile}</strong>.
      </p>
      {readOnlyNotice.onUseDirectly && <button type="button" className="cc-btn-inline"
        aria-disabled={readOnlyNotice.busy || undefined} aria-busy={readOnlyNotice.busy || undefined}
        onClick={readOnlyNotice.onUseDirectly}>
        {readOnlyNotice.busy ? 'Switching…' : `Use ${readOnlyNotice.profile} directly for this thread`}
      </button>}
      {readOnlyNotice.error && <p className="cc-error cc-callout-error" role="alert">{readOnlyNotice.error}</p>}
    </div>}

    {otherConnectorErrors.length > 0 && <div className="cc-alert-inline" role="alert">
      {otherConnectorErrors.map(item => <div key={toolErrorKey(item.profile, item.connector, item.tool)} className="cc-alert-row">
        <span>Could not change {item.connector}/{item.tool}. {item.error}</span>
        <button type="button" className="cc-link cc-link-inline"
          onClick={() => setToolError(item.profile, item.connector, item.tool, null)}>
          <span className="cc-link-label">Dismiss</span>
        </button>
      </div>)}
    </div>}

    {!fixedProfile && <div className="cc-toolbar">
      <label className="cc-field-inline">
        <span className="cc-field-label">Profile</span>
        <select className="cc-select" aria-label="Profile" value={chosen}
          onChange={e => { setProfile(e.target.value); setConnector(''); setConnectorQuery(''); setFilter(''); setMode('all'); }}>
          {profiles.map(p => <option key={p} value={p}>{p}</option>)}
        </select>
      </label>
    </div>}

    {fixedProfile && (!list || list === 'loading') && <p className="cc-muted" role="status">Loading {fixedProfile} connectors…</p>}
    {fixedProfile && list && list !== 'loading' && !list.error && connectorNames.length === 0 && <p className="cc-muted">No connectors found on {fixedProfile}.</p>}
    {list && list !== 'loading' && list.error && <p className="cc-error" role="alert">{list.error} <Retry /></p>}

    {useConnectorPills && <div className="cc-connector-pills" role="tablist" aria-label="Connectors" onKeyDown={onTabKeyDown}>
      {connectorNames.map((name, idx) => {
        const selected = name === activeConnector;
        const excluded = Boolean(excludedConnectors?.has(name.toLowerCase()));
        const m = modeOf(name);
        return <button key={name} ref={el => { if (el) tabRefs.current.set(name, el); else tabRefs.current.delete(name); }}
          id={`${idPrefix}-tab-${idx}`} type="button" role="tab" className="cc-conn-pill"
          data-excluded={excluded ? '' : undefined}
          aria-selected={selected} aria-controls={panelId} tabIndex={selected ? 0 : -1}
          onClick={() => selectConnector(name)}>
          {name}
          {excluded
            ? <span className="cc-pill-off">off</span>
            : m !== DEFAULT_CONNECTOR_MODE && <span className="cc-conn-mode-tag" data-mode={m}>{connectorModeShortLabel(m)}</span>}
        </button>;
      })}
    </div>}

    {!compact && connectorPicker ? <div className="cc-tools-split">
      {connectorPicker}
      {detail}
    </div> : <>
      {connectorPicker}
      {detail}
    </>}
  </div>;
}
