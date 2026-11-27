import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { ChipPopover } from '@bb-plugins/chip';
import { Retry } from './retry.tsx';
import { inScope } from './src/choice.ts';
import {
  choose, clearToolErrorsForProfile, close, loadConnectors, loadKey, loadSkills, save, setOnly,
  setProjectDefault, setShare, setSkillsEnabled, snapshot, useConnectors, visibleChip, type Open,
} from './store.ts';
import { ToolsPanel } from './tools-panel.tsx';

type Row = { id: string; keycap: string; value: string; label: string; aside: string; warn?: boolean; dividerBefore?: boolean };
const PREVIEW = 14;
const HOVER_REST = 150;
const DEFAULT_SET = 'default:set:';
const DEFAULT_CLEAR = 'default:clear:';
const ONLY_ROW = 'only';
const SHARE_ROW = 'share';
const SKILLS_ROW = 'skills';

/** Names the change a failed save tried to make, from its save row. */
function failedChange(row: string, inheritedFrom: string) {
  if (row === ONLY_ROW) return 'Could not change this thread\'s connectors.';
  if (row === SHARE_ROW) return 'Could not change what subthreads get.';
  if (row === SKILLS_ROW) return 'Could not change profile skills for this thread.';
  if (row.startsWith(DEFAULT_SET) || row.startsWith(DEFAULT_CLEAR)) return `Could not update this project's default.`;
  if (row.startsWith('p:')) return `Could not switch to ${row.slice(2)}.`;
  return row === 'inherit' ? `Could not switch to the ${inheritedFrom}.` : 'Could not turn connectors off.';
}

/** Left-aligned placement above the composer chip so the popover aligns cleanly with the composer box. */
function placeDraftPopover(trigger: () => HTMLElement | null, fallbackAnchor: NonNullable<Open>['anchor'], width: number) {
  const margin = 12;
  const gap = 8;
  const rect = trigger()?.getBoundingClientRect() ?? fallbackAnchor;
  const w = Math.min(width, window.innerWidth - margin * 2);
  if (!rect) return { width: w, top: Math.round(window.innerHeight * 0.1), left: (window.innerWidth - w) / 2, origin: 'top center' };
  const left = Math.min(Math.max(margin, rect.left), window.innerWidth - w - margin);
  const top = rect.bottom + gap;
  if (rect.top - gap > window.innerHeight - top) {
    return { width: w, top, bottom: window.innerHeight - rect.top + gap, left, origin: `${Math.max(16, rect.left - left + 24)}px 100%` };
  }
  return { width: w, top, left, origin: `${Math.max(16, rect.left - left + 24)}px 0` };
}

export function ConnectorsPopover({ open }: { open: NonNullable<Open> }) {
  const { view, threads, drafts, connectors, skills, stateError, loadErrors, saves, toolErrors } = useConnectors();
  const dialog = useRef<HTMLDialogElement>(null);
  const backBtnRef = useRef<HTMLButtonElement>(null);
  const toolsBtnRef = useRef<HTMLButtonElement>(null);
  const clearFilterRef = useRef<(() => boolean) | null>(null);
  const mounted = useRef(true);
  const hover = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; clearTimeout(hover.current); }; }, []);

  const { target } = open;
  const pending = saves.get(loadKey(target));
  const saving = pending && pending.error === null ? pending.row : null;
  const error = pending?.error ?? null;
  const shown = target.kind === 'thread' ? threads.get(target.threadId) : undefined;
  const current = target.kind === 'thread' ? shown : drafts.get(target.projectId);
  const loadError = loadErrors.get(loadKey(target))?.error;
  const own = current?.own ?? null;
  const resolved = current?.resolved;
  const project = view?.projects.find(p => p.id === target.projectId);
  const ownerInfo = target.kind === 'thread' ? (shown?.owner ?? null) : null;
  const hasOwner = Boolean(ownerInfo) || (target.kind === 'thread' && resolved?.source === 'owner');
  const isOwnerInherited = target.kind === 'thread' && resolved?.source === 'owner';
  const ownerProfile = ownerInfo ? (ownerInfo.share ? ownerInfo.profile : null) : (isOwnerInherited ? resolved.profile : null);
  const inherited = hasOwner ? (ownerProfile ?? 'off') : (project?.choice ?? view?.defaultChoice ?? 'off');
  const inheritedFrom = hasOwner ? 'parent thread' : (project?.choice ? 'project default' : 'global default');
  const profiles = view?.profiles ?? [];

  const [focusedRow, setFocusedRow] = useState<string | null>(null);
  const [hoveredProfile, setHoveredProfile] = useState<string | null>(null);
  const [toolsView, setToolsView] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const inToolsRef = useRef(false);
  inToolsRef.current = toolsView !== null;

  const profileOf = (id: string) => id.startsWith('p:') ? id.slice(2) : id === 'inherit' && inherited !== 'off' ? inherited : null;
  const focused = focusedRow === null ? resolved?.profile ?? null : profileOf(focusedRow);
  const previewProfile = hoveredProfile ?? focused;
  const rowsBox = useRef<HTMLElement>(null);

  useEffect(() => { profiles.forEach(p => { void loadConnectors(p); void loadSkills(p); }); }, [profiles.join('|')]);

  const connectorInfo = (profile: string | null) => profile ? connectors.get(profile) : undefined;
  const hasConnectorError = (profile: string | null) => {
    const c = connectorInfo(profile);
    return Boolean(c && c !== 'loading' && c.error);
  };

  const count = (profile: string): { text: string; warn?: boolean } => {
    const c = connectors.get(profile);
    if (!c || c === 'loading') return { text: '…' };
    if (c.error) return { text: 'not available', warn: true };
    return { text: `${c.list.length} connector${c.list.length === 1 ? '' : 's'}` };
  };

  const inheritAside = hasOwner
    ? (ownerProfile ? `${ownerProfile} · read-only` : 'off · read-only')
    : (inherited === 'off' ? 'off' : inherited);

  const rows: Row[] = [
    ...profiles.map((p, i) => {
      const info = count(p);
      return { id: `p:${p}`, keycap: i < 9 ? String(i + 1) : '', value: p, label: p, aside: info.text, warn: info.warn };
    }),
    {
      id: 'inherit',
      keycap: 'i',
      value: 'inherit',
      label: hasOwner ? 'Inherit from parent' : `Use ${inheritedFrom}`,
      aside: inheritAside,
      dividerBefore: profiles.length > 0,
    },
    { id: 'off', keycap: 'o', value: 'off', label: 'Off', aside: 'no connector tools' },
  ];
  const pressed = !current ? null : own === null ? 'inherit' : own === 'off' ? 'off' : `p:${own}`;
  const validPressed = pressed && rows.some(r => r.id === pressed) ? pressed : null;
  const activeRowId = (focusedRow && rows.some(r => r.id === focusedRow)) ? focusedRow : (validPressed ?? rows[0]?.id ?? null);

  const focusRow = useCallback((id: string) => {
    dialog.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
  }, []);

  const didFocus = useRef(false);
  const wasInTools = useRef(false);
  useEffect(() => {
    if (toolsView) {
      wasInTools.current = true;
      backBtnRef.current?.focus({ preventScroll: true });
      return;
    }
    if (wasInTools.current) {
      wasInTools.current = false;
      if (toolsBtnRef.current) toolsBtnRef.current.focus({ preventScroll: true });
      else if (activeRowId) focusRow(activeRowId);
      return;
    }
    if (!view || didFocus.current || !(current || loadError)) return;
    didFocus.current = true;
    if (activeRowId) focusRow(activeRowId);
  }, [view, current, loadError, activeRowId, focusRow, toolsView]);

  async function pick(row: Row) {
    // Re-selecting the already-active row closes cleanly without resetting narrowed `onlys` (unless retrying this exact row).
    if (row.id === pressed && !saving && pending?.row !== row.id) {
      close();
      return;
    }
    const rowProfile = profileOf(row.id);
    const ok = await save(target, row.id, () => choose(target, row.value));
    if (!mounted.current) return;
    if (!ok) {
      // Return focus to the still-active row so the failed target does not visually outrank the active choice.
      if (validPressed && validPressed !== row.id) focusRow(validPressed);
      return;
    }
    // Check live store snapshot after save completes so shortcut keys never close on an unavailable profile.
    const liveConnectorState = rowProfile ? snapshot().connectors.get(rowProfile) : undefined;
    const erroredProfile = Boolean(liveConnectorState && liveConnectorState !== 'loading' && liveConnectorState.error);
    if (!inToolsRef.current && !erroredProfile) close();
    else if (erroredProfile) setFocusedRow(row.id);
  }

  const thread = target.kind === 'thread' && shown ? { target, share: shown.share } : null;
  const only = resolved?.only ?? null;
  const editable = thread !== null && previewProfile !== null && previewProfile === resolved?.profile && resolved.source !== 'owner';

  const preview = connectorInfo(previewProfile);
  // Keep `t Tools` anchored to the active profile so hovering past another row never retargets it.
  const toolsTarget = resolved?.profile ?? focused ?? null;
  const canOpenTools = Boolean(view && toolsTarget && profiles.includes(toolsTarget) && !hasConnectorError(toolsTarget));
  const activeConnectorsInfo = connectorInfo(toolsTarget);
  const activeModes = (toolsTarget ? view?.modes?.[toolsTarget] : undefined)
    ?? (activeConnectorsInfo && activeConnectorsInfo !== 'loading' && !activeConnectorsInfo.error ? activeConnectorsInfo.modes : undefined)
    ?? {};
  const autoAllowedCount = Object.values(activeModes).filter(m => m === 'allow-all').length;

  const savingDefaultRow = saving?.startsWith(DEFAULT_SET) || saving?.startsWith(DEFAULT_CLEAR) ? saving : null;
  const savingDefaultAction = savingDefaultRow?.startsWith(DEFAULT_CLEAR) ? 'clear' : savingDefaultRow ? 'set' : null;
  const savingDefaultProfile = savingDefaultRow ? savingDefaultRow.slice(savingDefaultAction === 'clear' ? DEFAULT_CLEAR.length : DEFAULT_SET.length) : null;
  const rawDefaultTarget = profiles.length === 0 ? null : savingDefaultProfile ?? focused ?? resolved?.profile ?? null;
  // Allow clearing an existing broken project default, while preventing setting a new default to an errored profile.
  const isClearingExisting = Boolean(rawDefaultTarget && project?.choice === rawDefaultTarget);
  const projectDefaultTarget = rawDefaultTarget && (!hasConnectorError(rawDefaultTarget) || isClearingExisting) ? rawDefaultTarget : null;
  const isCurrentProjectDefault = Boolean(projectDefaultTarget && project?.choice === projectDefaultTarget);

  function toggleProjectDefault() {
    const profile = projectDefaultTarget;
    if (!profile || profiles.length === 0) return;
    const clearing = project?.choice === profile;
    const rowKey = (clearing ? DEFAULT_CLEAR : DEFAULT_SET) + profile;
    void save(target, rowKey, () => setProjectDefault(target.projectId, clearing ? 'inherit' : profile));
  }

  function toggleConnector(name: string, all: string[]) {
    if (!thread) return;
    const next = all.filter(n => (n === name) !== inScope(only, n));
    void save(target, ONLY_ROW, () => setOnly(thread.target, next.length === all.length ? null : next));
  }

  function enableConnectorForThread(name: string) {
    if (!thread || !toolsView) return;
    const list = connectors.get(toolsView);
    if (!list || list === 'loading' || list.error) return;
    const next = list.list.filter(n => n.toLowerCase() === name.toLowerCase() || inScope(only, n));
    void save(target, ONLY_ROW, () => setOnly(thread.target, next.length === list.list.length ? null : next));
  }

  function toggleShare() {
    if (thread) void save(target, SHARE_ROW, () => setShare(thread.target, !thread.share));
  }

  const canToggleSkills = Boolean(resolved?.profile && resolved.source !== 'owner');
  function toggleSkills() {
    if (!canToggleSkills || !resolved) return;
    const next = !resolved.skills;
    const globalDefault = view?.skillsDefault ?? true;
    void save(target, SKILLS_ROW, () => setSkillsEnabled(target, next === globalDefault ? 'inherit' : next ? 'on' : 'off'));
  }

  const activeSkillsInfo = resolved?.profile ? skills.get(resolved.profile) : undefined;
  const skillsCountText = !activeSkillsInfo || activeSkillsInfo === 'loading'
    ? null
    : activeSkillsInfo.error
      ? 'unavailable'
      : `${activeSkillsInfo.list.length} skill${activeSkillsInfo.list.length === 1 ? '' : 's'}`;

  const hasProfiles = Boolean(view && profiles.length > 0);

  function onKeyDown(event: KeyboardEvent<HTMLDialogElement>) {
    if (toolsView || event.metaKey || event.ctrlKey || event.altKey) return;
    if ((event.target as HTMLElement).closest('input, select, textarea')) return;
    if (!hasProfiles) return;
    clearTimeout(hover.current);
    setHoveredProfile(null);
    rowsBox.current?.setAttribute('data-keys', '');
    const index = rows.findIndex(r => r.id === (event.target as HTMLElement).dataset['row']);
    const move = (step: number) => {
      const next = index < 0 ? rows[step > 0 ? 0 : rows.length - 1] : rows[(index + step + rows.length) % rows.length];
      if (next) focusRow(next.id);
    };
    if (event.key === 'ArrowDown' || event.key === 'j') { event.preventDefault(); move(1); return; }
    if (event.key === 'ArrowUp' || event.key === 'k') { event.preventDefault(); move(-1); return; }
    if (event.key === 'Home' && index >= 0) { event.preventDefault(); focusRow(rows[0]!.id); return; }
    if (event.key === 'End' && index >= 0) { event.preventDefault(); focusRow(rows[rows.length - 1]!.id); return; }
    if (event.key === 't' && canOpenTools && toolsTarget) { event.preventDefault(); setToolsView(toolsTarget); return; }
    if (event.key === 'p' && projectDefaultTarget) { event.preventDefault(); toggleProjectDefault(); return; }
    if (event.key === 's' && canToggleSkills) { event.preventDefault(); toggleSkills(); return; }
    if (event.key === 'w' && thread) { event.preventDefault(); toggleShare(); return; }
    const byKey = rows.find(r => r.keycap === event.key);
    if (byKey) { event.preventDefault(); void pick(byKey); }
  }

  const linkText = savingDefaultProfile
    ? (savingDefaultAction === 'clear' ? `Clearing ${savingDefaultProfile} project default…` : `Making ${savingDefaultProfile} project default…`)
    : isCurrentProjectDefault
      ? `Clear ${projectDefaultTarget} as project default`
      : `Make ${projectDefaultTarget} this project's default`;

  const visiblePreviewConnectors = preview && preview !== 'loading' && !preview.error
    ? (isOwnerInherited && previewProfile === resolved?.profile && resolved?.only !== null
      ? preview.list.filter(name => inScope(resolved.only, name))
      : preview.list)
    : [];

  const enabledCount = editable && preview && preview !== 'loading' && !preview.error
    ? preview.list.filter(name => inScope(only, name)).length
    : null;

  const profileToolErrors = [...toolErrors.values()].filter(
    item => item.profile === (toolsTarget ?? focused),
  );

  const excludedInTools = (() => {
    if (!toolsView || target.kind !== 'thread' || resolved?.profile !== toolsView || resolved.only === null) return undefined;
    const list = connectors.get(toolsView);
    if (!list || list === 'loading' || list.error) return undefined;
    const excluded = list.list.filter(name => !inScope(resolved.only, name)).map(name => name.toLowerCase());
    return excluded.length > 0 ? new Set(excluded) : undefined;
  })();

  const dialogLabel = toolsView ? `${toolsView} tool permissions` : 'Claude Connectors';
  const chipTrigger = useCallback(() => visibleChip(target, open.from), [target, open.from]);
  const width = toolsView ? 460 : 390;

  function handleEscape() {
    if (!toolsView) { close(); return; }
    if (clearFilterRef.current?.()) return;
    setToolsView(null);
  }

  return <ChipPopover ref={dialog} aria-label={dialogLabel} trigger={chipTrigger} anchor={open.anchor}
    width={width} place={target.kind === 'draft' ? () => placeDraftPopover(chipTrigger, open.anchor, width) : undefined}
    instant={open.instant} panelClassName={toolsView ? 'cc-panel cc-panel-tools' : 'cc-panel'} className="cc-dialog"
    onKeyDown={onKeyDown} onClose={close} onEscape={toolsView ? handleEscape : undefined}>
    <header className="cc-header">
      {toolsView ? <>
        <button ref={backBtnRef} type="button" className="cc-header-btn" aria-label="Back to profiles"
          onClick={() => setToolsView(null)}>
          ← Back <kbd aria-hidden="true">esc</kbd>
        </button>
        <h2>{toolsView} tools</h2>
        <span className="cc-muted cc-header-cap">profile policy</span>
      </> : <>
        <h2>Claude Connectors</h2>
        <div className="cc-header-right">
          {canOpenTools && toolsTarget ? <button ref={toolsBtnRef} type="button" className="cc-header-btn" data-cc-tools-trigger
            onClick={() => setToolsView(toolsTarget)} title={`Manage tool permissions for ${toolsTarget} (t)`}>
            <kbd aria-hidden="true">t</kbd> {toolsTarget} tools
          </button> : <span className="cc-muted cc-header-cap">{target.kind === 'thread' ? 'for this thread' : 'for the new thread'}</span>}
        </div>
      </>}
    </header>

    {toolsView ? <div className="cc-popover-tools">
      <ToolsPanel
        fixedProfile={toolsView}
        compact
        autoFocusSearch
        excludedConnectors={excludedInTools}
        onEnableConnector={thread && resolved?.source !== 'owner' ? enableConnectorForThread : undefined}
        enableConnectorBusy={saving === ONLY_ROW}
        statusAnnouncement={statusNote}
        clearFilterRef={clearFilterRef}
        readOnlyNotice={resolved?.readOnly && resolved.profile === toolsView ? {
          profile: toolsView,
          busy: saving !== null,
          error: error && pending?.row === `p:${toolsView}` ? `${failedChange(pending.row, inheritedFrom)} ${error}` : null,
          onUseDirectly: () => {
            void save(target, `p:${toolsView}`, () => choose(target, toolsView)).then(ok => {
              if (ok && mounted.current) setStatusNote(`Switched this thread to direct ${toolsView} access.`);
            });
          },
        } : undefined}
      />
    </div> : <>
      {view && stateError && <div className="cc-alert-bar" role="alert">
        <span>Could not refresh profiles. {stateError}</span> <Retry />
      </div>}
      {!view ? stateError ? <p className="cc-empty cc-error" role="alert">Could not load profiles. {stateError} <Retry /></p>
          : <p className="cc-empty" role="status">Loading…</p>
        : profiles.length === 0 ? <div className="cc-empty-wrap">
          <p className="cc-empty">No Claude profiles found. Sign in to Claude Code in a profile, or check Claude profile root in Settings → Claude Connectors.</p>
          {loadError && <p className="cc-error" role="alert">Could not load choice. {loadError}</p>}
          {error && pending && <p className="cc-error" role="alert">{failedChange(pending.row, inheritedFrom)} {error}</p>}
          {resolved?.profile && <button type="button" className="cc-btn-inline"
            aria-disabled={saving !== null || undefined} aria-busy={saving === 'off' || undefined}
            onClick={() => void save(target, 'off', () => choose(target, 'off'))}>
            {saving === 'off' ? 'Turning off…' : target.kind === 'draft' ? 'Turn off for new thread' : 'Turn off for this thread'}
          </button>}
        </div>
        : <section ref={rowsBox} className="cc-rows" role="radiogroup" aria-label="Profiles"
          onMouseMove={() => rowsBox.current?.removeAttribute('data-keys')}
          onMouseLeave={() => { clearTimeout(hover.current); setHoveredProfile(null); }}>
          {loadError && <p className="cc-error cc-pad" role="alert">Could not load {target.kind === 'thread' ? "this thread's" : "the new thread's"} choice. {loadError}</p>}
          {rows.map(row => <div key={row.id} className={row.dividerBefore ? 'cc-row-break' : undefined}>
            <button type="button" className="cc-row" data-row={row.id} role="radio"
              tabIndex={row.id === activeRowId ? 0 : -1}
              aria-checked={row.id === pressed}
              aria-disabled={saving !== null || undefined} aria-busy={saving === row.id || undefined}
              onFocus={() => setFocusedRow(row.id)}
              onMouseEnter={() => {
                clearTimeout(hover.current);
                if (row.id.startsWith('p:')) {
                  const name = row.id.slice(2);
                  hover.current = setTimeout(() => setHoveredProfile(name), HOVER_REST);
                } else {
                  setHoveredProfile(null);
                }
              }}
              onClick={() => void pick(row)}>
              {row.keycap ? <kbd aria-hidden="true">{row.keycap}</kbd> : <span className="cc-keycap-spacer" aria-hidden="true" />}
              <span className="cc-row-label">{row.label}</span>
              <span className="cc-row-aside" data-warn={row.warn ? '' : undefined}>
                {saving === row.id ? 'Saving…' : row.aside}
                {row.id === pressed && <span className="cc-check" aria-hidden="true"> ✓</span>}
              </span>
            </button>
          </div>)}
        </section>}

      {hasProfiles && (error && pending || profileToolErrors.length > 0) && <div className="cc-alert-bar" role="alert">
        {error && pending && <div>{failedChange(pending.row, inheritedFrom)} {error}</div>}
        {profileToolErrors.map(item => <div key={`${item.connector}/${item.tool}`} className="cc-alert-row">
          <span>Could not change {item.connector}/{item.tool}. {item.error}</span>
          <button type="button" className="cc-link cc-link-inline"
            onClick={() => clearToolErrorsForProfile(item.profile)}>
            <span className="cc-link-label">Dismiss</span>
          </button>
        </div>)}
      </div>}

      {hasProfiles && <section className="cc-preview" aria-label={previewProfile ? `${previewProfile} connectors` : 'Connectors'}>
        {!previewProfile ? <span className="cc-muted">No connector tools.</span>
          : preview === undefined || preview === 'loading' ? <span className="cc-muted">Loading {previewProfile}'s connectors…</span>
          : preview.error ? <span className="cc-error">{preview.error} <Retry /></span>
          : <>
            <div className="cc-preview-head">
              <span className="cc-muted">
                {editable
                  ? `Thread scope · ${enabledCount}/${preview.list.length} on · toggle`
                  : isOwnerInherited && previewProfile === resolved?.profile
                    ? `${previewProfile} connectors · inherited read-only`
                    : `${previewProfile} connectors`}
              </span>
            </div>
            <div className="cc-tags">
              {editable ? preview.list.map(name => {
                const active = inScope(only, name);
                return <button key={name} type="button" className="cc-tag cc-tag-toggle" aria-pressed={active}
                  aria-disabled={saving !== null || undefined}
                  title={`${active ? 'Turn off' : 'Turn on'} ${name} for this thread`}
                  onClick={() => toggleConnector(name, preview.list)}>
                  <span className="cc-tag-mark" aria-hidden="true">{active ? '✓' : '×'}</span>{name}
                </button>;
              }) : visiblePreviewConnectors.length === 0 ? <span className="cc-muted">No connectors enabled.</span> : <>
                {visiblePreviewConnectors.slice(0, PREVIEW).map(name => <span key={name} className="cc-tag cc-tag-static">{name}</span>)}
                {visiblePreviewConnectors.length > PREVIEW && <span className="cc-muted">+{visiblePreviewConnectors.length - PREVIEW} more</span>}
              </>}
            </div>
          </>}
      </section>}

      {hasProfiles && <footer className="cc-footer">
        <div className="cc-keys" aria-hidden="true">
          <span className="cc-key-pair"><kbd>↑</kbd><kbd>↓</kbd> move</span>
          <span className="cc-key-pair"><kbd>↵</kbd> choose</span>
          {canOpenTools && <span className="cc-key-pair"><kbd>t</kbd> tools</span>}
          <span className="cc-key-pair"><kbd>esc</kbd> close</span>
        </div>
        {projectDefaultTarget ? <button type="button" className="cc-footer-action" onClick={toggleProjectDefault}
          aria-disabled={saving !== null || undefined} aria-busy={savingDefaultProfile !== null || undefined} title={linkText}>
          <kbd aria-hidden="true">p</kbd>
          <span className="cc-footer-action-label">{linkText}</span>
        </button> : <span className="cc-footer-action cc-link-idle" aria-hidden="true"><kbd>p</kbd></span>}
        {canToggleSkills && resolved && <button type="button" className="cc-footer-action" aria-pressed={resolved.skills} onClick={toggleSkills}
          aria-disabled={saving !== null || undefined} aria-busy={saving === SKILLS_ROW || undefined}
          title={activeSkillsInfo && activeSkillsInfo !== 'loading' && activeSkillsInfo.error ? activeSkillsInfo.error : 'Toggle synced organisation skills for this thread (s)'}>
          <kbd aria-hidden="true">s</kbd>
          <span className="cc-footer-action-label">
            Profile org skills{skillsCountText ? ` · ${skillsCountText}` : ''}
          </span>
          <span className="cc-footer-pill" data-on={resolved.skills ? '' : undefined}>{resolved.skills ? 'On' : 'Off'}</span>
        </button>}
        {thread && <button type="button" className="cc-footer-action" aria-pressed={thread.share} onClick={toggleShare}
          aria-disabled={saving !== null || undefined} aria-busy={saving === SHARE_ROW || undefined}>
          <kbd aria-hidden="true">w</kbd>
          <span className="cc-footer-action-label">Subthreads inherit connectors (read-only)</span>
          <span className="cc-footer-pill" data-on={thread.share ? '' : undefined}>{thread.share ? 'On' : 'Off'}</span>
        </button>}
        {isOwnerInherited ? <span className="cc-footer-note">
          Read-only from parent thread. Pick a profile above to allow writes here.
        </span> : canOpenTools && toolsTarget ? <button type="button" className="cc-footer-note cc-footer-note-btn"
          onClick={() => setToolsView(toolsTarget)}>
          {target.kind === 'draft' ? 'Applies on the first message. ' : ''}
          Writes ask on call{autoAllowedCount > 0 ? ` · ${autoAllowedCount} auto-allowed` : ''}. Manage in Tools →
        </button> : <span className="cc-footer-note">
          {target.kind === 'draft' ? 'Applies on the first message. Writes ask on call by default.' : 'Writes ask on call by default.'}
        </span>}
      </footer>}
    </>}
  </ChipPopover>;
}
