import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { ChipPopover } from '@bb-plugins/chip';
import { Retry } from './retry.tsx';
import { inScope } from './src/choice.ts';
import { choose, close, loadConnectors, loadKey, save, setOnly, setProjectDefault, setShare, useConnectors, visibleChip, type Open } from './store.ts';
import { ToolsPanel } from './tools-panel.tsx';

type Row = { id: string; keycap: string; value: string; label: string; aside: string; warn?: boolean; dividerBefore?: boolean };
const PREVIEW = 14;
const HOVER_REST = 150;
const DEFAULT_SET = 'default:set:';
const DEFAULT_CLEAR = 'default:clear:';
const ONLY_ROW = 'only';
const SHARE_ROW = 'share';

/** Names the change a failed save tried to make, from its save row. */
function failedChange(row: string, inheritedFrom: string) {
  if (row === ONLY_ROW) return 'Could not change this thread\'s connectors.';
  if (row === SHARE_ROW) return 'Could not change what workers get.';
  if (row.startsWith(DEFAULT_SET) || row.startsWith(DEFAULT_CLEAR)) return `Could not update this project's default.`;
  if (row.startsWith('p:')) return `Could not switch to ${row.slice(2)}.`;
  return row === 'inherit' ? `Could not switch to the ${inheritedFrom}.` : 'Could not turn connectors off.';
}

/** Left-aligned placement above the composer chip so the popover aligns cleanly with the composer box. */
function placeDraftPopover(trigger: () => HTMLElement | null, fallbackAnchor: Open extends null ? never : NonNullable<Open>['anchor'], width: number) {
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
  const { view, threads, drafts, connectors, stateError, loadErrors, saves } = useConnectors();
  const dialog = useRef<HTMLDialogElement>(null);
  const backBtnRef = useRef<HTMLButtonElement>(null);
  const toolsBtnRef = useRef<HTMLButtonElement>(null);
  const mounted = useRef(true);
  const hover = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; clearTimeout(hover.current); }; }, []);

  const { target } = open;
  const pending = saves.get(loadKey(target));
  const saving = pending && pending.error === null ? pending.row : null;
  const error = pending?.error ?? null;
  const shown = target.kind === 'thread' ? threads.get(target.threadId) : undefined;
  const current = target.kind === 'thread' ? shown : drafts.get(target.projectId);
  const loadError = current ? undefined : loadErrors.get(loadKey(target))?.error;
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
  const [toolsView, setToolsView] = useState<string | null>(null);
  const inToolsRef = useRef(false);
  inToolsRef.current = toolsView !== null;

  const profileOf = (id: string) => id.startsWith('p:') ? id.slice(2) : id === 'inherit' && inherited !== 'off' ? inherited : null;
  const focused = focusedRow === null ? resolved?.profile ?? null : profileOf(focusedRow);
  const rowsBox = useRef<HTMLElement>(null);

  useEffect(() => { profiles.forEach(p => void loadConnectors(p)); }, [profiles.join('|')]);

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
  const activeRowId = (focusedRow && rows.some(r => r.id === focusedRow)) ? focusedRow : (pressed ?? rows[0]?.id ?? null);

  const focusRow = useCallback((id: string) => {
    dialog.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
  }, []);

  const didFocus = useRef(false);
  const wasInTools = useRef(false);
  useEffect(() => {
    if (toolsView) {
      wasInTools.current = true;
      // Focus Back immediately while tools load; ToolsPanel moves focus to search once ready.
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
    // Re-selecting the already-active row with no pending error closes immediately without redundant RPCs.
    if (row.id === pressed && !error && !saving) {
      close();
      return;
    }
    const rowProfile = row.id.startsWith('p:') ? row.id.slice(2) : null;
    const erroredProfile = hasConnectorError(rowProfile);
    const ok = await save(target, row.id, () => choose(target, row.value));
    // Stay open if the user entered Tools mid-save, or if they picked an errored profile so the error stays visible.
    if (ok && mounted.current && !inToolsRef.current && !erroredProfile) close();
  }

  const thread = target.kind === 'thread' && shown ? { target, share: shown.share } : null;
  const only = resolved?.only ?? null;
  const editable = thread !== null && focused !== null && focused === resolved?.profile && resolved.source !== 'owner';

  const preview = connectorInfo(focused);
  const toolsTarget = focused ?? resolved?.profile ?? null;
  const canOpenTools = Boolean(view && toolsTarget && profiles.includes(toolsTarget) && !hasConnectorError(toolsTarget));

  const savingDefaultRow = saving?.startsWith(DEFAULT_SET) || saving?.startsWith(DEFAULT_CLEAR) ? saving : null;
  const savingDefaultAction = savingDefaultRow?.startsWith(DEFAULT_CLEAR) ? 'clear' : savingDefaultRow ? 'set' : null;
  const savingDefaultProfile = savingDefaultRow ? savingDefaultRow.slice(savingDefaultAction === 'clear' ? DEFAULT_CLEAR.length : DEFAULT_SET.length) : null;
  const rawDefaultTarget = profiles.length === 0 ? null : savingDefaultProfile ?? focused ?? resolved?.profile ?? null;
  const projectDefaultTarget = rawDefaultTarget && !hasConnectorError(rawDefaultTarget) ? rawDefaultTarget : null;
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

  function toggleShare() {
    if (thread) void save(target, SHARE_ROW, () => setShare(thread.target, !thread.share));
  }

  const hasProfiles = Boolean(view && profiles.length > 0);

  function onKeyDown(event: KeyboardEvent<HTMLDialogElement>) {
    if (toolsView || event.metaKey || event.ctrlKey || event.altKey) return;
    if ((event.target as HTMLElement).closest('input, select, textarea')) return;
    if (!hasProfiles) return;
    clearTimeout(hover.current);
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
    ? (isOwnerInherited && focused === resolved?.profile && resolved?.only !== null
      ? preview.list.filter(name => inScope(resolved.only, name))
      : preview.list)
    : [];

  const enabledCount = editable && preview && preview !== 'loading' && !preview.error
    ? preview.list.filter(name => inScope(only, name)).length
    : null;

  const dialogLabel = toolsView ? `${toolsView} tool permissions` : 'Claude Connectors';
  const chipTrigger = useCallback(() => visibleChip(target), [target]);
  const width = toolsView ? 440 : 390;

  return <ChipPopover ref={dialog} aria-label={dialogLabel} trigger={chipTrigger} anchor={open.anchor}
    width={width} place={target.kind === 'draft' ? () => placeDraftPopover(chipTrigger, open.anchor, width) : undefined}
    instant={open.instant} panelClassName={toolsView ? 'cc-panel cc-panel-tools' : 'cc-panel'} className="cc-dialog"
    onKeyDown={onKeyDown} onClose={close} onEscape={toolsView ? () => setToolsView(null) : undefined}>
    <header className="cc-header">
      {toolsView ? <>
        <button ref={backBtnRef} type="button" className="cc-header-btn" aria-label="Back to profiles"
          onClick={() => setToolsView(null)}>← Back</button>
        <h2>{toolsView} tools</h2>
        <span className="cc-muted">shared by {toolsView}</span>
      </> : <>
        <h2>Claude Connectors</h2>
        <div className="cc-header-right">
          {canOpenTools && toolsTarget ? <button ref={toolsBtnRef} type="button" className="cc-header-btn" data-cc-tools-trigger
            onClick={() => setToolsView(toolsTarget)} title={`Manage tool permissions for ${toolsTarget} (t)`}>
            <kbd>t</kbd> Tools
          </button> : <span className="cc-muted">{target.kind === 'thread' ? 'for this thread' : 'for the new thread'}</span>}
        </div>
      </>}
    </header>

    {toolsView ? <div className="cc-popover-tools">
      <ToolsPanel
        fixedProfile={toolsView}
        compact
        autoFocusSearch
        readOnlyNotice={resolved?.readOnly && resolved.profile === toolsView ? {
          profile: toolsView,
          busy: saving !== null,
          error: error && pending?.row === `p:${toolsView}` ? `${failedChange(pending.row, inheritedFrom)} ${error}` : null,
          onUseDirectly: () => {
            void save(target, `p:${toolsView}`, () => choose(target, toolsView));
          },
        } : undefined}
      />
    </div> : <>
      {!view ? stateError ? <p className="cc-empty cc-error" role="alert">Could not load profiles. {stateError} <Retry /></p>
          : <p className="cc-empty" role="status">Loading…</p>
        : profiles.length === 0 ? <div className="cc-empty-wrap">
          <p className="cc-empty">No Claude profiles found. Sign in to Claude Code in a profile, or check the profile root setting in Settings → Claude Connectors.</p>
          {own && own !== 'off' && <button type="button" className="cc-btn-inline"
            aria-disabled={saving !== null || undefined}
            onClick={() => void save(target, 'off', () => choose(target, 'off'))}>
            {saving === 'off' ? 'Turning off…' : 'Turn off for this thread'}
          </button>}
        </div>
        : <section ref={rowsBox} className="cc-rows" aria-label="Profiles" onMouseMove={() => rowsBox.current?.removeAttribute('data-keys')}>
          {loadError && <p className="cc-error cc-pad" role="alert">Could not load {target.kind === 'thread' ? "this thread's" : "the new thread's"} choice. {loadError}</p>}
          {rows.map(row => <div key={row.id} className={row.dividerBefore ? 'cc-row-break' : undefined}>
            <button type="button" className="cc-row" data-row={row.id}
              tabIndex={row.id === activeRowId ? 0 : -1}
              aria-pressed={row.id === pressed}
              aria-disabled={saving !== null || undefined} aria-busy={saving === row.id || undefined}
              onFocus={() => setFocusedRow(row.id)}
              onMouseEnter={event => {
                const el = event.currentTarget;
                clearTimeout(hover.current);
                if (row.id.startsWith('p:')) hover.current = setTimeout(() => el.focus({ preventScroll: true }), HOVER_REST);
              }}
              onMouseLeave={() => clearTimeout(hover.current)}
              onClick={() => void pick(row)}>
              {row.keycap ? <kbd>{row.keycap}</kbd> : <span />}
              <span className="cc-row-label">{row.label}</span>
              <span className="cc-row-aside" data-warn={row.warn ? '' : undefined}>
                {saving === row.id ? 'Saving…' : row.aside}
                {row.id === pressed && <span className="cc-check" aria-hidden> ✓</span>}
              </span>
            </button>
          </div>)}
        </section>}

      {hasProfiles && <section className="cc-preview" aria-label={focused ? `${focused} connectors` : 'Connectors'}>
        {error && pending && <p className="cc-error cc-save-error" role="alert">{failedChange(pending.row, inheritedFrom)} {error}</p>}
        {!focused ? <span className="cc-muted">No connector tools.</span>
          : preview === undefined || preview === 'loading' ? <span className="cc-muted">Loading {focused}'s connectors…</span>
          : preview.error ? <span className="cc-error">{preview.error} <Retry /></span>
          : <>
            <div className="cc-preview-head">
              <span className="cc-muted">
                {editable
                  ? `Thread scope · ${enabledCount}/${preview.list.length} on`
                  : isOwnerInherited && focused === resolved?.profile
                    ? `${focused} connectors · inherited read-only`
                    : `${focused} connectors`}
              </span>
            </div>
            <div className="cc-tags">
              {editable ? preview.list.map(name => {
                const active = inScope(only, name);
                return <button key={name} type="button" className="cc-tag cc-tag-toggle" aria-pressed={active}
                  aria-disabled={saving !== null || undefined}
                  title={`${active ? 'Turn off' : 'Turn on'} ${name} for this thread`}
                  onClick={() => toggleConnector(name, preview.list)}>
                  <span className="cc-tag-dot" aria-hidden />{name}
                </button>;
              }) : visiblePreviewConnectors.length === 0 ? <span className="cc-muted">No connectors enabled.</span> : <>
                {visiblePreviewConnectors.slice(0, PREVIEW).map(name => <span key={name} className="cc-tag cc-tag-static">{name}</span>)}
                {visiblePreviewConnectors.length > PREVIEW && <span className="cc-muted">+{visiblePreviewConnectors.length - PREVIEW} more</span>}
              </>}
            </div>
          </>}
      </section>}

      {hasProfiles && <footer className="cc-footer">
        <span className="cc-keys"><kbd>↑</kbd><kbd>↓</kbd> move <kbd>↵</kbd> choose <kbd>t</kbd> tools <kbd>esc</kbd> close</span>
        {projectDefaultTarget ? <button type="button" className="cc-link" onClick={toggleProjectDefault}
          aria-disabled={saving !== null || undefined} aria-busy={savingDefaultProfile !== null || undefined} title={linkText}>
          <kbd>p</kbd><span className="cc-link-label">{linkText}</span>
        </button> : <span className="cc-link cc-link-idle" aria-hidden><kbd>p</kbd></span>}
        {thread && <button type="button" className="cc-link" aria-pressed={thread.share} onClick={toggleShare}
          aria-disabled={saving !== null || undefined} aria-busy={saving === SHARE_ROW || undefined}>
          <kbd>w</kbd>
          <span className="cc-link-label">{thread.share ? 'Subthreads inherit these connectors, read-only' : 'Subthreads inherit no connectors'}</span>
          {thread.share && <span className="cc-check" aria-hidden> ✓</span>}
        </button>}
        <span className="cc-footer-note">
          {target.kind === 'draft'
            ? 'Applies on the first message. Manage write permissions in Tools.'
            : isOwnerInherited
              ? 'Read-only from parent thread. Pick a profile above to allow writes here.'
              : 'Write tools stay off until allowed in Tools.'}
        </span>
      </footer>}
    </>}
  </ChipPopover>;
}
