import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { experimental_Icon as Icon } from '@get-bb/plugin-sdk/app';
import { ChipPopover } from '@bb-plugins/chip';
import { Retry } from './retry.tsx';
import { inScope } from './src/choice.ts';
import { connectorPolicyTag, connectorTally, modeIn, modesFor } from './src/tools-view.ts';
import {
  choose, close, loadConnectors, loadKey, loadSkills, save, setOnly,
  setProjectDefault, setShare, setSkillsEnabled, setToolError, snapshot, useConnectors, visibleChip, type Open,
} from './store.ts';
import { ToolsPanel } from './tools-panel.tsx';

type Row = { id: string; keycap: string; value: string; label: string; aside: string; gloss?: string; broken?: boolean; dividerBefore?: boolean };
const PREVIEW = 14;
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

/** A choice below the rows: its keycap, its state in words, and any failure right under it. */
function ActionRow({ keycap, label, state, pressed, title, busy, waiting, onClick }: {
  keycap: string; label: string; state?: string; pressed?: boolean; title?: string; busy: boolean; waiting: boolean; onClick: () => void;
}) {
  return <button type="button" className="cc-row" aria-pressed={pressed} title={title}
    aria-disabled={waiting || undefined} aria-busy={busy || undefined} onClick={onClick}>
    <kbd className="bbp-kbd" aria-hidden="true">{keycap}</kbd>
    <span className="cc-row-label">{label}</span>
    {state && <span className="cc-row-aside">{state}</span>}
  </button>;
}

function Failure({ children }: { children: ReactNode }) {
  return <div className="cc-notice cc-error" role="alert">{children}</div>;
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
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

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
  const [toolsView, setToolsView] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const inToolsRef = useRef(false);
  inToolsRef.current = toolsView !== null;

  const profileOf = (id: string) => id.startsWith('p:') ? id.slice(2) : id === 'inherit' && inherited !== 'off' ? inherited : null;
  /** The focused row, else the current one. The preview and `p` follow it; hovering changes nothing. */
  const focused = focusedRow === null ? resolved?.profile ?? null : profileOf(focusedRow);

  useEffect(() => { profiles.forEach(p => { void loadConnectors(p); void loadSkills(p); }); }, [profiles.join('|')]);

  const connectorInfo = (profile: string | null) => profile ? connectors.get(profile) : undefined;
  const connectorError = (profile: string | null) => {
    const c = connectorInfo(profile);
    return c && c !== 'loading' ? c.error : null;
  };

  const count = (profile: string): { text: string; broken?: boolean } => {
    const c = connectors.get(profile);
    if (!c || c === 'loading') return { text: '…' };
    if (c.error) return { text: 'not available', broken: true };
    const { usable } = connectorTally(c.list, null, modesFor(profile, view?.modes, c));
    return { text: `${usable} connector${usable === 1 ? '' : 's'}` };
  };

  /** Lets the pointer peek at a profile's connectors, or at why it has none, without changing the selection. */
  const rowTitle = (id: string) => {
    const profile = profileOf(id);
    const c = connectorInfo(profile);
    if (!c || c === 'loading') return undefined;
    const modes = modesFor(profile, view?.modes, c);
    return c.error ?? (c.list.map(name => modeIn(modes, name) === 'off' ? `${name} (off in Tools)` : name).join(', ') || undefined);
  };

  const inheritAside = hasOwner ? (ownerProfile ? `${ownerProfile} · read-only` : 'off') : inherited;

  const rows: Row[] = [
    ...profiles.map((p, i) => {
      const info = count(p);
      return { id: `p:${p}`, keycap: i < 9 ? String(i + 1) : '', value: p, label: p, aside: info.text, broken: info.broken };
    }),
    {
      id: 'inherit',
      keycap: 'i',
      value: 'inherit',
      label: `${inheritedFrom[0]!.toUpperCase()}${inheritedFrom.slice(1)}`,
      aside: inheritAside,
      dividerBefore: profiles.length > 0,
    },
    { id: 'off', keycap: 'o', value: 'off', label: 'Off', aside: '', gloss: 'no connector tools' },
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
      // Only on entry, and only when Tools has not focused its own search. A later refresh must not move focus.
      if (!wasInTools.current && !document.activeElement?.closest('.cc-popover-tools')) backBtnRef.current?.focus({ preventScroll: true });
      wasInTools.current = true;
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
    if (saving) return;
    // Re-selecting the already-active row closes cleanly without resetting narrowed `onlys` (unless retrying this exact row).
    if (row.id === pressed && pending?.row !== row.id) {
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
  }

  const thread = target.kind === 'thread' && shown ? { target, share: shown.share } : null;
  const only = resolved?.only ?? null;
  const inOwnScope = focused !== null && focused === resolved?.profile;
  const editable = thread !== null && inOwnScope && !isOwnerInherited;

  const preview = connectorInfo(focused);
  // Keep `t Tools` anchored to the active profile so focusing another row never retargets it.
  const toolsTarget = resolved?.profile ?? focused ?? null;
  const canOpenTools = Boolean(view && toolsTarget && profiles.includes(toolsTarget) && !connectorError(toolsTarget));
  const selectedError = connectorError(resolved?.profile ?? null);

  const savingDefaultRow = saving?.startsWith(DEFAULT_SET) || saving?.startsWith(DEFAULT_CLEAR) ? saving : null;
  const savingDefaultAction = savingDefaultRow?.startsWith(DEFAULT_CLEAR) ? 'clear' : savingDefaultRow ? 'set' : null;
  const savingDefaultProfile = savingDefaultRow ? savingDefaultRow.slice(savingDefaultAction === 'clear' ? DEFAULT_CLEAR.length : DEFAULT_SET.length) : null;
  const rawDefaultTarget = profiles.length === 0 ? null : savingDefaultProfile ?? focused ?? resolved?.profile ?? null;
  // Allow clearing an existing broken project default, while preventing setting a new default to an errored profile.
  const isClearingExisting = Boolean(rawDefaultTarget && project?.choice === rawDefaultTarget);
  const projectDefaultTarget = rawDefaultTarget && (!connectorError(rawDefaultTarget) || isClearingExisting) ? rawDefaultTarget : null;
  const isCurrentProjectDefault = Boolean(projectDefaultTarget && project?.choice === projectDefaultTarget);

  function toggleProjectDefault() {
    const profile = projectDefaultTarget;
    if (saving || !profile || profiles.length === 0) return;
    const clearing = project?.choice === profile;
    const rowKey = (clearing ? DEFAULT_CLEAR : DEFAULT_SET) + profile;
    void save(target, rowKey, () => setProjectDefault(target.projectId, clearing ? 'inherit' : profile));
  }

  function toggleConnector(name: string, all: string[]) {
    if (saving || !thread) return;
    const next = all.filter(n => (n === name) !== inScope(only, n));
    void save(target, ONLY_ROW, () => setOnly(thread.target, next.length === all.length ? null : next));
  }

  function enableConnectorForThread(name: string) {
    if (saving || !thread || !toolsView) return;
    const list = connectors.get(toolsView);
    if (!list || list === 'loading' || list.error) return;
    const next = list.list.filter(n => n.toLowerCase() === name.toLowerCase() || inScope(only, n));
    void save(target, ONLY_ROW, () => setOnly(thread.target, next.length === list.list.length ? null : next));
  }

  function toggleShare() {
    if (thread && !saving) void save(target, SHARE_ROW, () => setShare(thread.target, !thread.share));
  }

  const canToggleSkills = Boolean(resolved?.profile && resolved.source !== 'owner');
  function toggleSkills() {
    if (saving || !canToggleSkills || !resolved) return;
    const next = !resolved.skills;
    const globalDefault = view?.skillsDefault ?? true;
    void save(target, SKILLS_ROW, () => setSkillsEnabled(target, next === globalDefault ? 'inherit' : next ? 'on' : 'off'));
  }

  const activeSkillsInfo = resolved?.profile ? skills.get(resolved.profile) : undefined;
  const skillsCountText = !activeSkillsInfo || activeSkillsInfo === 'loading'
    ? null
    : activeSkillsInfo.error
      ? 'unavailable'
      : String(activeSkillsInfo.list.length);

  const hasProfiles = Boolean(view && profiles.length > 0);

  function onKeyDown(event: KeyboardEvent<HTMLDialogElement>) {
    if (toolsView || event.metaKey || event.ctrlKey || event.altKey) return;
    if ((event.target as HTMLElement).closest('input, select, textarea')) return;
    if (!hasProfiles) return;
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
    if (byKey) { event.preventDefault(); focusRow(byKey.id); void pick(byKey); }
  }

  const defaultText = savingDefaultProfile
    ? (savingDefaultAction === 'clear' ? `Clearing ${savingDefaultProfile} project default…` : `Making ${savingDefaultProfile} project default…`)
    : isCurrentProjectDefault
      ? `Clear ${projectDefaultTarget} as project default`
      : `Make ${projectDefaultTarget} this project's default`;

  const listed = preview && preview !== 'loading' && !preview.error ? preview.list : [];
  const enabled = inOwnScope ? listed.filter(name => inScope(only, name)) : listed;
  const shownConnectors = editable ? listed : enabled;
  const previewModes = modesFor(focused, view?.modes, preview);
  // Another profile's connectors are not narrowed by this thread's own list.
  const tally = connectorTally(listed, inOwnScope ? only : null, previewModes);
  const tagFor = (name: string) => connectorPolicyTag(modeIn(previewModes, name), isOwnerInherited && inOwnScope);

  const failedRow = error !== null && pending ? pending.row : null;
  const failure = failedRow === null ? null : <Failure>{failedChange(failedRow, inheritedFrom)} {error}</Failure>;
  const defaultFailed = failedRow !== null && (failedRow.startsWith(DEFAULT_SET) || failedRow.startsWith(DEFAULT_CLEAR));
  const choiceFailed = failedRow !== null && !defaultFailed && ![ONLY_ROW, SHARE_ROW, SKILLS_ROW].includes(failedRow);
  const profileToolErrors = [...toolErrors.values()].filter(item => item.profile === toolsTarget);

  const excludedInTools = (() => {
    if (!toolsView || target.kind !== 'thread' || resolved?.profile !== toolsView || resolved.only === null) return undefined;
    const list = connectors.get(toolsView);
    if (!list || list === 'loading' || list.error) return undefined;
    const excluded = list.list.filter(name => !inScope(resolved.only, name)).map(name => name.toLowerCase());
    return excluded.length > 0 ? new Set(excluded) : undefined;
  })();

  const dialogLabel = toolsView ? `${toolsView} tool permissions` : 'Claude Connectors';
  const chipTrigger = useCallback(() => visibleChip(target, open.from), [target, open.from]);
  const width = toolsView ? 460 : 400;

  function handleEscape() {
    if (!toolsView) { close(); return; }
    if (clearFilterRef.current?.()) return;
    setToolsView(null);
  }

  return <ChipPopover ref={dialog} aria-label={dialogLabel} trigger={chipTrigger} anchor={open.anchor}
    width={width} place={target.kind === 'draft' ? () => placeDraftPopover(chipTrigger, open.anchor, width) : undefined}
    instant={open.instant} className="cc-dialog"
    onKeyDown={onKeyDown} onClose={close} onEscape={toolsView ? handleEscape : undefined}>
    <header className="bbp-head">
      {toolsView ? <>
        <button ref={backBtnRef} type="button" className="bbp-icon-button" aria-label="Back to profiles" title="Back to profiles (Esc)"
          onClick={() => setToolsView(null)}>
          <Icon name="ArrowLeft" className="size-4" />
        </button>
        <h2 className="bbp-title">{toolsView} tools</h2>
      </> : <>
        <h2 className="bbp-title">Claude Connectors</h2>
        {canOpenTools && toolsTarget && <button ref={toolsBtnRef} type="button" className="cc-btn" data-cc-tools-trigger
          aria-label={`Tools for ${toolsTarget}`} title={`Tools for ${toolsTarget} (t)`} onClick={() => setToolsView(toolsTarget)}>
          Tools
        </button>}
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
      {view && (stateError || (hasProfiles && loadError)) && <Failure>
        {stateError && <span>Could not refresh profiles. {stateError} </span>}
        {hasProfiles && loadError && <span>Could not load {target.kind === 'thread' ? "this thread's" : "the new thread's"} choice. {loadError} </span>}
        <Retry />
      </Failure>}
      {!view ? stateError ? <p className="cc-empty cc-error" role="alert">Could not load profiles. {stateError} <Retry /></p>
          : <p className="cc-empty" role="status">Loading…</p>
        : profiles.length === 0 ? <div className="cc-empty cc-empty-wrap">
          <p>No Claude profiles found. Sign in to Claude Code in a profile, or check Claude profile root in Settings → Claude Connectors.</p>
          {loadError && <p className="cc-error" role="alert">Could not load choice. {loadError}</p>}
          {failedRow !== null && <p className="cc-error" role="alert">{failedChange(failedRow, inheritedFrom)} {error}</p>}
          {resolved?.profile && <button type="button" className="cc-btn"
            aria-disabled={saving !== null || undefined} aria-busy={saving === 'off' || undefined}
            onClick={() => { if (!saving) void save(target, 'off', () => choose(target, 'off')); }}>
            {saving === 'off' ? 'Turning off…' : target.kind === 'draft' ? 'Turn off for new thread' : 'Turn off for this thread'}
          </button>}
        </div>
        : <section className="cc-rows" role="radiogroup" aria-label="Profiles">
          {rows.map(row => <div key={row.id} className={row.dividerBefore ? 'cc-row-break' : undefined}>
            <button type="button" className="cc-row" data-row={row.id} role="radio" title={rowTitle(row.id)}
              tabIndex={row.id === activeRowId ? 0 : -1}
              aria-checked={row.id === pressed}
              aria-disabled={saving !== null || undefined} aria-busy={saving === row.id || undefined}
              onFocus={() => setFocusedRow(row.id)}
              // Focus on click, not on press: focus resizes the preview, which can move the rows of a popover that opens upwards.
              onMouseDown={event => event.preventDefault()}
              onClick={() => { focusRow(row.id); void pick(row); }}>
              {row.keycap ? <kbd className="bbp-kbd" aria-hidden="true">{row.keycap}</kbd> : <span className="cc-keycap-spacer" aria-hidden="true" />}
              <span className="cc-row-label">{row.label}</span>
              <span className="cc-row-aside" data-broken={row.broken && saving !== row.id ? '' : undefined}>
                {saving === row.id ? 'Saving…' : row.aside}
                {row.gloss && <>{' '}<span className="cc-sr-only">{row.gloss}</span></>}
                {row.id === pressed && <span className="cc-check" aria-hidden="true"> ✓</span>}
              </span>
            </button>
          </div>)}
        </section>}

      {hasProfiles && <>
        {choiceFailed && failure}
        {selectedError && <Failure>{resolved?.profile} is not available. {selectedError} <Retry /></Failure>}
        {isOwnerInherited && resolved.profile && <p className="cc-notice">Read-only from parent thread. Pick a profile above to allow writes here.</p>}

        {focused && !(inOwnScope && selectedError) && <section className="cc-preview" aria-label={`${focused} connectors`}>
          <h3 className="cc-section-title">
            {inOwnScope && target.kind === 'thread' ? 'Connectors in this thread' : `${focused} connectors`}
            {tally.reduced && <span>{tally.usable} of {tally.total}</span>}
          </h3>
          {!preview || preview === 'loading' ? <span className="cc-muted">Loading…</span>
            : preview.error ? <span className="cc-error">{preview.error}{!selectedError && <> <Retry /></>}</span>
            : shownConnectors.length === 0 ? <span className="cc-muted">No connectors enabled.</span>
            : <div className="cc-tags">
              {editable ? shownConnectors.map(name => {
                const active = inScope(only, name);
                const policy = tagFor(name);
                const mark = !active ? '×' : modeIn(previewModes, name) === 'off' ? null : '✓';
                return <button key={name} type="button" className="cc-tag" aria-pressed={active}
                  aria-disabled={saving !== null || undefined}
                  title={`${active ? 'Turn off' : 'Turn on'} ${name} for this thread`}
                  onClick={() => toggleConnector(name, preview.list)}>
                  {mark && <span className="cc-tag-mark" aria-hidden="true">{mark}</span>}
                  <span className="cc-tag-name">{name}</span>
                  {policy && <span className="cc-tag-policy">· {policy}</span>}
                </button>;
              }) : <>
                {shownConnectors.slice(0, PREVIEW).map(name => {
                  const policy = tagFor(name);
                  return <span key={name} className="cc-tag cc-tag-static">
                    <span className="cc-tag-name">{name}</span>
                    {policy && <span className="cc-tag-policy">· {policy}</span>}
                  </span>;
                })}
                {shownConnectors.length > PREVIEW && <span className="cc-muted">+{shownConnectors.length - PREVIEW} more</span>}
              </>}
            </div>}
        </section>}
        {failedRow === ONLY_ROW && failure}
        {profileToolErrors.length > 0 && <Failure>
          {profileToolErrors.map(item => <div key={`${item.connector}/${item.tool}`} className="cc-alert-row">
            <span>Could not change {item.connector}/{item.tool}. {item.error}</span>
            <button type="button" className="cc-link"
              onClick={() => setToolError(item.profile, item.connector, item.tool, null)}>Dismiss</button>
          </div>)}
        </Failure>}

        <div className="cc-actions">
          {projectDefaultTarget && <ActionRow keycap="p" label={defaultText} title={defaultText}
            busy={savingDefaultProfile !== null} waiting={saving !== null} onClick={toggleProjectDefault} />}
          {defaultFailed && failure}
          {canToggleSkills && resolved && <ActionRow keycap="s" label={`Org skills${skillsCountText ? ` · ${skillsCountText}` : ''}`}
            state={resolved.skills ? 'On' : 'Off'} pressed={resolved.skills}
            title={activeSkillsInfo && activeSkillsInfo !== 'loading' && activeSkillsInfo.error
              ? activeSkillsInfo.error : `Organisation skills synced from ${resolved.profile}`}
            busy={saving === SKILLS_ROW} waiting={saving !== null} onClick={toggleSkills} />}
          {failedRow === SKILLS_ROW && failure}
          {thread && <ActionRow keycap="w" label="Share with subthreads, read-only"
            state={thread.share ? 'On' : 'Off'} pressed={thread.share}
            busy={saving === SHARE_ROW} waiting={saving !== null} onClick={toggleShare} />}
          {failedRow === SHARE_ROW && failure}
        </div>
      </>}
    </>}
  </ChipPopover>;
}
