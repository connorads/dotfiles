import { Fragment, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  buildTree, failureDraft, flags, hasFlag, hereRoots, needsAttention, repairPlan, scopes, visibleRows, waitingOn,
  type Draft, type Flag, type RepairPlan, type Row, type Scope,
} from './activity';
import { Elapsed, Glyph, plural, Status, useNews } from './capsule';

interface TreeProps {
  tree: ReturnType<typeof buildTree>;
  partial?: boolean;
  /** The thread on screen behind the tree. Its row is marked. */
  thread?: string | null;
  /** The project on screen. Rows from any other project carry its name. */
  project?: string | null;
  /** The composer that opened the tree, if it can take text. */
  draft?: Draft | null;
  close: () => void;
  go: (id: string) => void;
  fix: (text: string, plan: RepairPlan) => Promise<'staged' | 'copied' | 'failed'>;
}

const none: ReadonlySet<string> = new Set();
const urgency = (row: Row) => flags.findIndex(flag => hasFlag(row, flag));
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const silentFor = (row: Row) => row.silence === null ? null : Math.floor(row.silence / 60_000) + 'm';

function clock(ms: number) {
  const date = new Date(ms);
  const time = { hour: '2-digit', minute: '2-digit' } as const;
  return date.toDateString() === new Date().toDateString() ? date.toLocaleTimeString([], time)
    : date.toLocaleString([], { day: 'numeric', month: 'short', ...time });
}

function RowTime({ row }: { row: Row }) {
  if (row.start === null) return <>-</>;
  if (row.end !== null || row.state === 'running') return <Elapsed start={row.start} end={row.end} />;
  return <>{new Date(row.start).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</>;
}

const below = (row: Row, scope: Scope = 'All') => visibleRows({ roots: row.children }, scope, none);

/** Rows carrying each flag. A worker with three approvals is still one row to visit. */
const tally = (rows: readonly Row[]) => flags.map(flag => ({ flag, count: rows.filter(row => hasFlag(row, flag)).length }));

function Rollup({ rows }: { rows: readonly Row[] }) {
  return <span className="wt-rollup">
    {tally(rows).filter(({ count }) => count > 0).map(({ flag, count }, i) => <Fragment key={flag}>
      {i > 0 && ' \u00b7 '}<span data-status={flag}>{plural(count, flag)}</span>
    </Fragment>)}
  </span>;
}

const requests = [
  { flag: 'approval', action: 'Review approval' }, { flag: 'question', action: 'Answer question' }, { flag: 'request', action: 'Open request' },
] as const;
function requestLabel(row: Row, only: Flag | null) {
  const pending = requests.filter(({ flag }) => hasFlag(row, flag));
  const match = pending.find(({ flag }) => flag === only) ?? (pending.length === 1 ? pending[0] : undefined);
  return match?.action ?? 'Review requests';
}

/** The button and its caption say where a repair prompt goes before it is pressed. */
function repairText(plan: RepairPlan, row: Row): { action: string; caption: ReactNode } {
  if (plan.kind === 'stage') {
    return plan.into === 'thread' ? { action: 'Fix in this thread', caption: 'Adds a prompt to this draft. Nothing is sent.' }
      : { action: 'Fix in new thread', caption: 'Adds a prompt to your new thread. Nothing is sent.' };
  }
  const caption = plan.reason === 'composer' ? 'Copies a repair prompt to the clipboard.'
    : row.projectName ? <>Copies the prompt. Failed in <strong>{row.projectName}</strong>.</> : 'Copies the prompt. It may belong to another project.';
  return { action: 'Copy repair prompt', caption };
}

/** A branch shown on its own starts at the first level. */
function raise(row: Row, by = row.depth - 1): Row {
  return by ? { ...row, depth: row.depth - by, children: row.children.map(child => raise(child, by)) } : row;
}

/** The row whose thread opens. A call without its own thread borrows the workflow's. */
const destination = (row: Row, parent: Row | undefined) =>
  row.kind === 'worker' && parent?.threadId === row.threadId ? parent : row;

function openLabel(row: Row, parent: Row | undefined) {
  const target = destination(row, parent).kind;
  return 'Open ' + (target === 'automation' ? 'run' : target);
}

/** Wrapped lines hang past their own indent, and a short aside such as "(404 Not Found)" never splits. */
function Output({ text }: { text: string }) {
  return <pre tabIndex={0} role="region" aria-label="Failure output">
    {text.split('\n').map((line, i) => {
      const hang = Math.min(12, line.length - line.trimStart().length) + 2 + 'ch';
      return <span key={i} style={{ paddingInlineStart: hang, textIndent: '-' + hang }}>
        {line.split(/(\([^()]{1,24}\))/).map((part, at) => at % 2 ? <span key={at} className="wt-keep">{part}</span> : part)}{'\n'}
      </span>;
    })}
  </pre>;
}

/** Labelled facts for the selected row. Status and request counts sit above them. */
function facts(row: Row, parent: Row | undefined): [string, ReactNode][] {
  const workers = below(row).filter(child => child.kind === 'worker');
  const list: [string, ReactNode][] = [];
  if (parent) list.push(['Part of', parent.title]);
  if (row.projectName) list.push(['Project', row.projectName]);
  if (workers.length) list.push(['Workers', workers.filter(child => child.status === 'running').length + ' of ' + workers.length + ' running']);
  if (row.start !== null) list.push(['Started', clock(row.start)]);
  if (row.start !== null && (row.end !== null || row.state === 'running')) {
    list.push([row.end === null ? 'Elapsed' : 'Took', <Elapsed key="time" start={row.start} end={row.end} />]);
  }
  if (row.last !== null) list.push(['Last event', clock(row.last)]);
  if (row.last !== null && row.silence !== null) list.push(['Silent for', <Elapsed key="silence" start={row.last} end={null} />]);
  return list;
}

/** Sibling position for each row. The rows are flat in the DOM, so assistive technology cannot count them. */
function positions(rows: readonly Row[], flat: boolean) {
  const sizes = new Map<string | null, number>();
  const placed = rows.map(row => {
    const group = flat || row.depth === 1 ? null : row.parentId;
    const place = (sizes.get(group) ?? 0) + 1;
    sizes.set(group, place);
    return { group, place };
  });
  return placed.map(({ group, place }) => ({ place, size: sizes.get(group) }));
}

export function OrchestrationTree({ tree, partial, thread = null, project = null, draft = null, go, close, fix }: TreeProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const expander = useRef<HTMLButtonElement>(null);
  const returning = useRef<'list' | 'search' | null>(null);
  const [chosen, setScope] = useState<Scope>('All');
  const [only, setOnly] = useState<Flag | null>(null);
  const [query, setQuery] = useState('');
  const [selected, select] = useState<string | null>();
  const [folded, fold] = useState(new Set<string>());
  const [expanded, expand] = useState(false);
  const [pinned, pin] = useState<{ row: string; request: string } | null>(null);
  const [feedback, report] = useState('');
  /** Counts copies and selections. A copy reports only if neither has happened since. */
  const attempt = useRef(0);
  const news = useNews(tree.counts);
  const uid = useId();
  const filter = query.trim().toLowerCase();
  const tabs = scopes.filter(value => thread || value !== 'This thread');
  const scope = tabs.includes(chosen) ? chosen : 'All';
  const flat = scope === 'Attention' || Boolean(filter);
  const all = visibleRows(tree, 'All', none);
  const byId = new Map(all.map(row => [row.id, row]));
  const parentOf = (row: Row) => row.parentId === null ? undefined : byId.get(row.parentId);
  const shown = scope === 'This thread' ? { roots: hereRoots(tree, thread).map(row => raise(row)) } : tree;
  const rows = visibleRows(shown, scope, flat ? none : folded).filter(row => (!only || hasFlag(row, only)) &&
    (!filter || (filter === 'question' && row.questions > 0) || (filter === 'request' && row.requests > 0) || (filter === 'failed' && row.state === 'failed') ||
      (row.title + ' ' + row.kind + ' ' + row.status).toLowerCase().includes(filter)));
  const places = positions(rows, flat);
  // Start on the branch waiting for a decision. A typed filter starts on its first match.
  const initial = filter ? 0 : Math.max(0, rows.findIndex(row => waitingOn(row.counts) > 0));
  const index = selected === undefined ? initial : rows.findIndex(row => row.id === selected);
  const current = rows[index];
  const active = current && uid + index;
  // Pin the first visible result too. A refresh must never retarget an action.
  useLayoutEffect(() => {
    if (selected === undefined && current) select(current.id);
    if (selected && !current) select(null);
  }, [selected, current?.id]);
  const shownStatus = (row: Row) => only && hasFlag(row, only) ? only : row.status;
  const alerts = current ? below(current, 'Attention').sort((a, b) => urgency(a) - urgency(b)) : [];
  // Keep the first request while it waits, so a newer one cannot take over a button about to be pressed.
  const pending = current ? [current, ...alerts].filter(row => waitingOn(row) && row.threadId) : [];
  const request = pending.find(row => pinned?.row === current?.id && pinned?.request === row.id) ?? pending.at(0);
  useLayoutEffect(() => {
    pin(current && request ? { row: current.id, request: request.id } : null);
  }, [current?.id, request?.id]);
  const attention = all.filter(needsAttention).length;
  // The Attention tab carries the total. Its parts show inside that tab, when there is more than one to choose from.
  const chips = scope === 'Attention' ? tally(all).filter(({ flag, count }) => count > 0 || only === flag) : [];

  function reveal(target: Row | undefined) {
    if (!target) return;
    const next = new Set(folded);
    for (let parent = parentOf(target); parent; parent = parentOf(parent)) next.delete(parent.id);
    fold(next);
    chooseScope(scope === 'This thread' ? scope : 'All');
    select(target.id);
  }

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const trigger = document.activeElement;
    // A pointer press leaves its trigger without a focus ring. Keyboard opening stays instant.
    element.toggleAttribute('data-motion', !trigger?.matches(':focus-visible'));
    if (element.showModal) element.showModal();
    else element.open = true;
    list.current?.focus();
    return () => {
      element.close?.();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    };
  }, []);
  useLayoutEffect(() => {
    if (active) document.getElementById(active)?.scrollIntoView?.({ block: 'nearest' });
  }, [active, current?.id]);
  useLayoutEffect(() => {
    attempt.current++;
    report('');
  }, [current?.id]);
  useLayoutEffect(() => {
    if (returning.current) (returning.current === 'list' ? list : search).current?.focus();
    returning.current = null;
    // Any refresh can remove the focused control. Expanded details hide the list, so Details is the fallback.
    for (const place of [list, expander]) {
      if (!dialog.current?.contains(document.activeElement)) place.current?.focus();
    }
  });

  // Narrow details cover the list and search. Neither can take focus until the next render shows it.
  function enter(place: 'list' | 'search') {
    expand(false);
    if (expanded) returning.current = place;
    (place === 'list' ? list : search).current?.focus();
  }

  function chooseScope(next: Scope, flag: Flag | null = null) {
    setScope(next);
    setOnly(flag);
    setQuery('');
    select(undefined);
    enter('list');
  }

  function toggle(id: string) {
    const updated = new Set(folded);
    if (updated.has(id)) updated.delete(id);
    else updated.add(id);
    fold(updated);
    select(id);
    enter('list');
  }

  function open(row: Row | undefined) {
    if (row?.threadId) { close(); go(row.threadId); }
  }

  async function prepare() {
    if (current?.state !== 'failed') return;
    const plan = repairPlan(current, draft);
    const own = ++attempt.current;
    const result = await fix(failureDraft(current), plan);
    if (result === 'staged') close();
    else if (own === attempt.current) report(result === 'copied' ? 'Repair prompt copied' + (plan.kind === 'copy' && plan.reason === 'project' && current.projectName
      ? '. Paste it into a thread in ' + current.projectName + '.' : '') : 'Copy failed. Select the output to copy it manually.');
  }

  function keyboard(event: KeyboardEvent<HTMLDialogElement>) {
    // BB must not act behind a modal. Browser defaults such as copy and select all still run.
    event.stopPropagation();
    if (event.ctrlKey || event.metaKey || event.altKey || event.nativeEvent.isComposing) return;
    const key = event.key;
    const { target } = event;
    if (target instanceof HTMLPreElement && key !== 'Escape') return;
    if (target === search.current && !['Escape', 'ArrowUp', 'ArrowDown', 'Enter'].includes(key)) return;
    // Arrows scroll the details and Enter presses a button, unless the tree or search has focus.
    const roving = target === list.current || target === dialog.current || target === search.current;
    if (!['Escape', '[', ']', '!', '/', 'f', 'r', 'j', 'k'].includes(key) && !(roving &&
      ['Enter', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key))) return;
    event.preventDefault();
    if (key === 'Escape') close();
    else if (key === '[' || key === ']') {
      const step = key === ']' ? 1 : -1;
      chooseScope(tabs[(tabs.indexOf(scope) + step + tabs.length) % tabs.length]);
    } else if (key === '!') chooseScope(scope === 'Attention' ? 'All' : 'Attention');
    else if (key === '/') enter('search');
    else if (rows.length) act(key, target === search.current);
  }

  function act(key: string, searching: boolean) {
    // A waiting worker comes first, as it does in the actions.
    if (key === 'Enter') { open(current && request ? request : current); return; }
    if (key === 'f') { void prepare(); return; }
    enter('list');
    // Leaving the search lands on the match it already selected.
    if (searching && current) return;
    if (key === 'r') reveal(alerts[0]);
    if (key === 'ArrowDown' || key === 'j') select(rows[(index + 1) % rows.length].id);
    if (key === 'ArrowUp' || key === 'k') select(rows[(Math.max(0, index) + rows.length - 1) % rows.length].id);
    if (key === 'Home') select(rows[0].id);
    if (key === 'End') select(rows[rows.length - 1].id);
    if (!current || flat) return;
    const shut = folded.has(current.id);
    if (key === 'ArrowLeft') {
      if (current.children.length && !shut) toggle(current.id);
      else if (current.depth > 1) select(current.parentId);
    }
    if (key === 'ArrowRight' && current.children.length) {
      if (shut) toggle(current.id);
      else select(current.children[0].id);
    }
  }

  const repair = current?.state === 'failed' ? repairText(repairPlan(current, draft), current) : null;
  const removed = !current && rows.length > 0;
  const notice = feedback || (partial && 'Some activity is unavailable. Retrying\u2026') ||
    (removed && 'Activity changed. Select a row to continue.');
  const matches = rows.length ? rows.length + (rows.length === 1 ? ' match' : ' matches') + '. First: ' + rows[0].title
    : 'No matching activity';

  return <dialog className="wt-dialog" ref={dialog} tabIndex={-1} aria-modal="true" aria-label="Orchestration tree"
    onKeyDown={keyboard} onCancel={close} onClick={event => {
      if (event.target === dialog.current) close();
    }}>
    <div className="wt-head">
      <div className="wt-scopes" role="group" aria-label="Show">
        {tabs.map(value => <button type="button" key={value} aria-pressed={scope === value}
          onClick={() => chooseScope(value)}>{value}{value === 'Attention' && attention > 0 && <> <span>{attention}</span></>}</button>)}
      </div>
      <div className="wt-filter">
        <label className="wt-search">
          <Glyph name="search" />
          <input type="search" aria-label="Filter activity" placeholder="Filter by title, kind or status" ref={search}
            value={query} onChange={event => { setQuery(event.target.value); select(undefined); }} />
          <kbd aria-hidden="true">/</kbd>
        </label>
        {(chips.length > 1 || only) && <div className="wt-chips" role="group" aria-label="Filter by status">
          {chips.map(({ flag, count }) => <button type="button" key={flag} data-status={flag} aria-pressed={only === flag}
            onClick={() => chooseScope('Attention', only === flag ? null : flag)}>{plural(count, flag)}</button>)}
        </div>}
      </div>
      <button type="button" className="wt-close" aria-label="Close orchestration tree" onClick={close}><Glyph name="close" /></button>
    </div>
    <div className="wt-body" data-expanded={Boolean(current) && expanded}>
      <div className="wt-list" tabIndex={0} role="tree" ref={list} aria-label={scope + ' activity'} data-flat={flat}
        aria-activedescendant={active} aria-describedby={uid + 'keys'}>
        {rows.map((row, i) => {
          const branch = !flat && row.children.length > 0;
          const collapsed = branch && folded.has(row.id);
          const level = flat ? 1 : row.depth;
          const status = shownStatus(row);
          const buried = collapsed ? below(row, 'Attention') : [];
          const parent = parentOf(row);
          const away = !parent && row.projectId !== project ? row.projectName : null;
          const path = flat && parent ? parent.title : away;
          const here = Boolean(thread) && row.threadId === thread && destination(row, parent) === row;
          return <div key={row.id} id={uid + i} className="wt-row" role="treeitem" aria-level={level}
            aria-posinset={places[i].place} aria-setsize={places[i].size}
            aria-selected={row.id === current?.id} aria-expanded={branch ? !collapsed : undefined}
            data-calm={!buried.length && !needsAttention(row)}
            onClick={() => { select(row.id); list.current?.focus(); }}>
            <span className="wt-fold" onClick={branch ? () => toggle(row.id) : undefined}>
              {branch && <Glyph name="chevron" />}
            </span>
            <span className="wt-dot" data-status={status} />
            <span className="wt-name">
              <span className="wt-title" title={row.title}>{row.title}</span>
              {path && <span className="wt-path"> {path}</span>}
              {here && <span className="wt-here"> current</span>}
            </span>
            <span className="wt-state">
              {buried.length > 0 && <Rollup rows={buried} />}
              {(!buried.length || needsAttention(row)) && <Status value={status} note={silentFor(row)} />}
            </span>
            <span className="wt-time"><RowTime row={row} /></span>
          </div>;
        })}
        {!rows.length && <p className="wt-empty">{filter ? 'No matching activity' : scope === 'This thread' ? 'Nothing running in this thread' : 'Nothing here right now'}</p>}
      </div>
      {current ? <section className="wt-inspector" aria-label="Selected activity">
        <div className="wt-summary">
          <h2 title={current.title}>{current.title}</h2>
          <p key={current.id}>
            <span className="wt-dot" data-status={shownStatus(current)} />
            <Status value={shownStatus(current)} note={silentFor(current)} /> <span>{capital(current.kind)}</span>
          </p>
        </div>
        <button type="button" className="wt-expander" ref={expander} aria-expanded={expanded} aria-controls={uid + 'detail'}
          onClick={() => expand(!expanded)}>Details<Glyph name="chevron" /></button>
        <div className="wt-detail" id={uid + 'detail'} key={current.id}>
          {waitingOn(current) > 0 && <p>{[
            current.approvals && plural(current.approvals, 'approval'),
            current.questions && plural(current.questions, 'question'),
            current.requests && plural(current.requests, 'request'),
          ].filter(Boolean).join(' and ')} waiting for you</p>}
          {current.state === 'failed' && <Output text={current.error || 'No failure output available.'} />}
          {alerts.length > 0 && <>
            <h3 id={uid + 'alerts'}>Needs attention</h3>
            <ul className="wt-alerts" aria-labelledby={uid + 'alerts'}>
              {alerts.map(row => <li key={row.id}>
                <button type="button" onClick={() => reveal(row)} title={row.title}
                  aria-label={'Reveal ' + row.title + ', ' + row.status}>
                  <span className="wt-dot" data-status={row.status} />
                  <span className="wt-title">{row.title}</span>
                  <Status value={row.status} note={silentFor(row)} />
                  <Glyph name="next" />
                </button>
              </li>)}
            </ul>
          </>}
          <dl>{facts(current, parentOf(current)).map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
        </div>
        {(request || current.threadId || current.state === 'failed') && <div className="wt-actions">
          {request && request !== current && <p id={uid + 'target'}>Waiting in <strong>{request.title}</strong></p>}
          {!request && repair && <p id={uid + 'target'}>{repair.caption}</p>}
          {request && <button type="button" key={request.id} title={request.title}
            aria-describedby={request === current ? undefined : uid + 'target'}
            onClick={() => open(request)}>{requestLabel(request, only)}</button>}
          {repair && <button type="button" aria-describedby={request ? undefined : uid + 'target'}
            onClick={() => void prepare()}>{repair.action}</button>}
          {current.threadId && request !== current && <button type="button" onClick={() => open(current)}>{openLabel(current, parentOf(current))}</button>}
        </div>}
      </section> : <div className="wt-inspector" />}
    </div>
    <div className="wt-notice" role="status">{notice && <p>{notice}</p>}</div>
    {/* One region each. Sharing would drop an alert that arrives during a search and repeat it afterwards. */}
    <div className="wt-sr" aria-live="polite">{filter && matches}</div>
    <div className="wt-sr" aria-live="polite">{news}</div>
    <footer id={uid + 'keys'}>
      <span><kbd>j</kbd><kbd>k</kbd> move</span>
      {!flat && <span><kbd>←</kbd><kbd>→</kbd> fold</span>}
      {(request ?? current)?.threadId && <span><kbd>↵</kbd> {request ? requestLabel(request, only).toLowerCase() : 'open'}</span>}
      {repair ? <span><kbd>f</kbd> {repair.action.startsWith('Copy') ? 'copy fix' : 'fix'}</span> : alerts.length > 0 && <span><kbd>r</kbd> reveal</span>}
      <span><kbd>esc</kbd> close</span>
    </footer>
  </dialog>;
}
