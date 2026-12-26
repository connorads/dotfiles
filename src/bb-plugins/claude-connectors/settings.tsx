import { useEffect, useRef, useState } from 'react';
import { Retry } from './retry.tsx';
import { loadConnectors, message, reloadChoices, rpc, setProjectDefault, setSkillsDefault, useConnectors } from './store.ts';
import { ToolsPanel } from './tools-panel.tsx';

function ProfileSelect({ value, onChange, inherit, label, busy }: { value: string; onChange: (v: string) => void; inherit?: string; label: string; busy: boolean }) {
  const { view, connectors } = useConnectors();
  const profiles = view?.profiles ?? [];
  // A stored profile whose directory is gone still applies, so the select names it rather than falling back to "Off".
  const missing = value !== 'off' && value !== 'inherit' && !profiles.includes(value);
  const labelFor = (p: string) => {
    const info = connectors.get(p);
    return info && info !== 'loading' && info.error ? `${p} (not available)` : p;
  };
  return <select className="cc-select" aria-label={label} value={value} aria-busy={busy || undefined} onChange={e => onChange(e.target.value)}>
    {inherit && <option value="inherit">{inherit}</option>}
    <option value="off">Off</option>
    {profiles.map(p => <option key={p} value={p}>{labelFor(p)}</option>)}
    {missing && <option value={value}>{value} (not found)</option>}
  </select>;
}

export function ConnectorsSettings() {
  const { view, connectors, stateError } = useConnectors();
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map());
  const [saving, setSaving] = useState<ReadonlyMap<string, string>>(new Map());
  const busy = useRef(new Set<string>());

  // Probe all profiles so unavailable logins are annotated in Global/Project default selects.
  const profilesKey = view?.profiles.join('|') ?? '';
  useEffect(() => { view?.profiles.forEach(p => void loadConnectors(p)); }, [profilesKey]);

  async function run(where: string, value: string, task: () => Promise<unknown>) {
    if (busy.current.has(where)) return;
    busy.current.add(where);
    setErrors(e => { const next = new Map(e); next.delete(where); return next; });
    setSaving(s => new Map(s).set(where, value));
    try { await task(); } catch (cause) { setErrors(e => new Map(e).set(where, message(cause))); }
    finally {
      busy.current.delete(where);
      setSaving(s => { const next = new Map(s); next.delete(where); return next; });
    }
  }

  const errorAt = (where: string, what: string) => errors.has(where)
    ? <p className="cc-error" role="alert">Could not change {what}. {errors.get(where)}</p> : null;

  if (!view) return stateError
    ? <p className="cc-error" role="alert">Could not load Claude connectors. {stateError} <Retry /></p>
    : <p className="cc-muted" role="status">Loading…</p>;

  const projects = [...view.projects].sort((a, b) => a.name.localeCompare(b.name));
  const customProjects = projects.filter(p => p.choice !== null).length;
  const globalVal = saving.get('global') ?? view.defaultChoice;
  const skillsOn = saving.has('skillsDefault') ? saving.get('skillsDefault') === 'on' : view.skillsDefault;
  const globalConn = globalVal !== 'off' ? connectors.get(globalVal) : undefined;
  const globalError = globalConn && globalConn !== 'loading' ? globalConn.error : null;

  return <div className="cc-settings">
    {stateError && <p className="cc-error" role="alert">Could not refresh settings. {stateError} <Retry /></p>}

    <section className="cc-card">
      <h2>Default profile</h2>
      <p className="cc-muted">Threads use their own pick first, then their parent thread, then their project default, then this.</p>
      <div className="cc-toolbar">
        <label className="cc-field-inline">
          <span className="cc-field-label">Global default</span>
          <ProfileSelect label="Global default" value={globalVal} busy={saving.has('global')}
            onChange={value => void run('global', value, async () => { await rpc().call('setDefault', { value }); await reloadChoices(); })} />
        </label>
        {view.profiles.length === 0 && <span className="cc-muted">No profiles found</span>}
      </div>
      {globalError && <p className="cc-error" role="status">Profile "{globalVal}" is not available: {globalError}</p>}
      {errorAt('global', 'the global default')}
      <div className="cc-toolbar">
        <span className="cc-field-label">Include profile org skills</span>
        <div className="cc-seg" role="group" aria-label="Include profile org skills by default" aria-busy={saving.has('skillsDefault') || undefined}>
          <button type="button" aria-pressed={skillsOn} aria-disabled={saving.has('skillsDefault') || undefined}
            onClick={() => { if (!skillsOn) void run('skillsDefault', 'on', () => setSkillsDefault(true)); }}>
            On
          </button>
          <button type="button" aria-pressed={!skillsOn} aria-disabled={saving.has('skillsDefault') || undefined}
            onClick={() => { if (skillsOn) void run('skillsDefault', 'off', () => setSkillsDefault(false)); }}>
            Off
          </button>
        </div>
        <span className="cc-muted">Applies when a profile is active.</span>
      </div>
      {errorAt('skillsDefault', 'the profile skills default')}
    </section>

    <section className="cc-card">
      <div className="cc-card-head">
        <h2>Project defaults</h2>
        {projects.length > 0 && <span className="cc-muted">
          {customProjects > 0 ? `${customProjects} custom of ${projects.length}` : `${projects.length} inheriting`}
        </span>}
      </div>
      {projects.length === 0 ? <p className="cc-muted">No projects yet.</p> : <table className="cc-table">
        <thead><tr><th>Project</th><th>Connectors</th></tr></thead>
        <tbody>{projects.map(p => {
          const val = saving.get(p.id) ?? p.choice ?? 'inherit';
          const conn = val !== 'inherit' && val !== 'off' ? connectors.get(val) : undefined;
          const warn = conn && conn !== 'loading' ? conn.error : null;
          return <tr key={p.id}>
            <td>
              {p.name}
              {warn && <p className="cc-error" role="status">Not available: {warn}</p>}
              {errorAt(p.id, `the default for ${p.name}`)}
            </td>
            <td><ProfileSelect label={`${p.name} default`} value={val} busy={saving.has(p.id)}
              inherit={`Global default (${view.defaultChoice})`}
              onChange={value => void run(p.id, value, () => setProjectDefault(p.id, value))} /></td>
          </tr>;
        })}</tbody>
      </table>}
    </section>

    <section className="cc-card">
      <h2>Tool permissions</h2>
      <p className="cc-muted">Read-only tools run automatically. Write tools ask for inline approval by default, or you can set a connector to Allow all, Read-only, or Off.</p>
      <ToolsPanel />
    </section>
  </div>;
}
