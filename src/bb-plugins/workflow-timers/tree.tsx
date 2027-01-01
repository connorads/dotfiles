import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { buildTree, failureDraft, scopes, visibleRows, type Row, type Scope, type Totals } from './activity';
import { Elapsed, Glyph, Status } from './capsule';

interface TreeProps {
  tree: ReturnType<typeof buildTree>;
  partial?: boolean;
  close: () => void;
  go: (id: string) => void;
  fix: (text: string) => Promise<'staged' | 'copied' | 'failed'>;
}

function plural(count: number, label: string) {
  return count + ' ' + label + (count === 1 ? '' : 's');
}

function warnings(counts: Totals) {
  return [
    counts.approvals && plural(counts.approvals, 'approval'),
    counts.questions && plural(counts.questions, 'question'),
    counts.failed && counts.failed + ' failed',
    counts.quiet > counts.stalled && (counts.quiet - counts.stalled) + ' quiet',
    counts.stalled && counts.stalled + ' stalled',
  ].filter(Boolean).join(' · ');
}

function rollupTone({ failed, stalled, approvals, questions }: Totals) {
  if (failed || stalled) return 'failed';
  return approvals || questions ? 'approval' : 'quiet';
}

const waiting = (row: Row) => row.approvals + row.questions > 0;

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

export function OrchestrationTree({ tree, partial, go, close, fix }: TreeProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [scope, setScope] = useState<Scope>('All');
  const [query, setQuery] = useState('');
  const [selected, select] = useState<string | null>();
  const [folded, fold] = useState(new Set<string>());
  const [feedback, report] = useState('');
  const uid = useId();
  const filter = query.trim().toLowerCase();
  const flat = scope === 'Attention' || Boolean(filter);
  const visible = visibleRows(tree, scope, flat ? new Set() : folded);
  const rows = filter ? visible.filter(row =>
    (filter === 'question' && row.questions > 0) || (filter === 'failed' && row.state === 'failed') ||
    (row.title + ' ' + row.kind + ' ' + row.status).toLowerCase().includes(filter)) : visible;
  // Start on the branch waiting for a decision. A typed filter starts on its first match.
  const initial = filter ? 0 : Math.max(0, rows.findIndex(row => row.counts.approvals + row.counts.questions > 0));
  const index = selected === undefined ? initial : rows.findIndex(row => row.id === selected);
  const current = rows[index];
  const active = current && uid + index;
  // Pin the first visible result too. A refresh must never retarget an action.
  useLayoutEffect(() => {
    if (selected === undefined && current) select(current.id);
    if (selected && !current) select(null);
  }, [selected, current?.id]);
  const alerts = current ? visibleRows({ roots: current.children, counts: current.counts }, 'Attention', new Set())
    .sort((a, b) => Number(waiting(b)) - Number(waiting(a))) : [];
  const request = current && [current, ...alerts].find(row => waiting(row) && row.threadId);
  const chips = [
    { status: 'approval', count: tree.counts.approvals, label: plural(tree.counts.approvals, 'approval') },
    { status: 'question', count: tree.counts.questions, label: plural(tree.counts.questions, 'question') },
    { status: 'failed', count: tree.counts.failed, label: tree.counts.failed + ' failed' },
    { status: 'stalled', count: tree.counts.stalled, label: tree.counts.stalled + ' stalled' },
    { status: 'quiet', count: tree.counts.quiet - tree.counts.stalled, label: (tree.counts.quiet - tree.counts.stalled) + ' quiet' },
  ].filter(chip => chip.count > 0);

  function reveal(target: Row | undefined) {
    if (!target) return;
    const parents = new Map(visibleRows(tree, 'All', new Set()).map(row => [row.id, row.parentId]));
    const next = new Set(folded);
    let id = target.parentId;
    while (id) {
      next.delete(id);
      id = parents.get(id) ?? null;
    }
    fold(next);
    chooseScope('All');
    select(target.id);
  }

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const trigger = document.activeElement;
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
    report('');
  }, [active, current?.id]);

  function chooseScope(next: Scope, query = '') {
    setScope(next);
    setQuery(query);
    select(undefined);
    list.current?.focus();
  }

  function toggle(id: string) {
    const updated = new Set(folded);
    if (updated.has(id)) updated.delete(id);
    else updated.add(id);
    fold(updated);
    select(id);
    list.current?.focus();
  }

  function open(row: Row | undefined) {
    if (row?.threadId) { close(); go(row.threadId); }
  }

  async function repair() {
    if (current?.state !== 'failed') return;
    const result = await fix(failureDraft(current));
    if (result === 'staged') close();
    else report(result === 'copied' ? 'Repair prompt copied' : 'Copy failed. Select the output to copy it manually.');
  }

  function keyboard(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.ctrlKey || event.metaKey || event.altKey || event.nativeEvent.isComposing) return;
    const key = event.key;
    if (event.target instanceof HTMLPreElement && key !== 'Escape') return;
    if (event.target === search.current && !['Escape', 'ArrowUp', 'ArrowDown', 'Enter'].includes(key)) return;
    if ((key === 'Enter' || key === ' ') && event.target instanceof HTMLButtonElement) return;
    if (!['Escape', '[', ']', '!', '/', 'Enter', 'f', 'r', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight',
      'Home', 'End', 'j', 'k'].includes(key)) return;
    event.stopPropagation();
    event.preventDefault();
    if (key === 'Escape') close();
    else if (key === '[' || key === ']') {
      const step = key === ']' ? 1 : -1;
      chooseScope(scopes[(scopes.indexOf(scope) + step + scopes.length) % scopes.length]);
    } else if (key === '!') chooseScope(scope === 'Attention' ? 'All' : 'Attention');
    else if (key === '/') search.current?.focus();
    else if (rows.length) {
      list.current?.focus();
      if (key === 'Enter') open(current);
      if (key === 'f') void repair();
      if (key === 'r') reveal(alerts[0]);
      if (key === 'ArrowDown' || key === 'j') select(rows[(index + 1) % rows.length].id);
      if (key === 'ArrowUp' || key === 'k') select(rows[(Math.max(0, index) + rows.length - 1) % rows.length].id);
      if (key === 'Home') select(rows[0].id);
      if (key === 'End') select(rows[rows.length - 1].id);
      if (current && !flat && key === 'ArrowLeft') {
        if (current.children.length && !folded.has(current.id)) toggle(current.id);
        else if (current.parentId) select(current.parentId);
      }
      if (!flat && key === 'ArrowRight' && current?.children.length) {
        if (folded.has(current.id)) toggle(current.id);
        else select(current.children[0].id);
      }
    }
  }

  return <dialog className="wt-dialog" ref={dialog} aria-label="Orchestration tree"
    onKeyDown={keyboard} onCancel={close} onClick={event => {
      if (event.target === dialog.current) close();
    }}>
    <div className="wt-head">
      {scopes.map(value => <button type="button" key={value} aria-pressed={scope === value}
        onClick={() => chooseScope(value)}>{value}</button>)}
      <button type="button" className="wt-close" aria-label="Close orchestration tree" onClick={close}><Glyph name="close" /></button>
    </div>
    <div className="wt-filter" aria-live="polite">
      <input type="search" aria-label="Filter activity" placeholder="Filter…" ref={search}
        value={query} onChange={event => { setQuery(event.target.value); select(undefined); }} />
      {chips.map(({ status, label }) => {
        const pressed = scope === 'Attention' && filter === status;
        return <button type="button" key={status} data-status={status} aria-pressed={pressed}
          onClick={() => pressed ? chooseScope('All') : chooseScope('Attention', status)}>{label}</button>;
      })}
    </div>
    {partial && <div role="status">Some activity is unavailable. Retrying…</div>}
    <div className="wt-body">
      <div className="wt-list" tabIndex={0} role="tree" ref={list} aria-label={scope + ' activity'}
        aria-activedescendant={active} aria-describedby={uid + 'keys'}>
        {rows.map((row, i) => {
          const branch = !flat && row.children.length > 0;
          const collapsed = branch && folded.has(row.id);
          const rollup = collapsed && warnings(row.counts);
          const level = flat ? 1 : row.depth;
          return <div key={row.id} id={uid + i} className="wt-row" role="treeitem" aria-level={level}
            aria-selected={row.id === current?.id} aria-expanded={branch ? !collapsed : undefined}
            style={{ paddingInlineStart: Math.min(5, level - 1) * 15 }}
            onClick={() => { select(row.id); list.current?.focus(); }}>
            <span className="wt-fold" onClick={branch ? () => toggle(row.id) : undefined}>
              {branch && <Glyph name="chevron" />}
            </span>
            <span className="wt-dot" data-status={row.status} />
            <span className="wt-title" title={row.title}>{row.title}</span>
            {rollup ? <span className="wt-rollup" data-status={rollupTone(row.counts)}>{rollup}</span>
              : <Status value={row.status} />}
            <span className="wt-time"><RowTime row={row} /></span>
          </div>;
        })}
        {!rows.length && <p role="status">No matching activity</p>}
      </div>
      {!current && rows.length > 0 && <p role="status">Activity changed. Select a row to continue.</p>}
      {current && <section className="wt-inspector" aria-label="Selected activity">
        <div className="wt-detail">
          <h2>{current.title}</h2>
          <p className="wt-meta">{[
            current.kind,
            current.children.length > 0 && current.counts.running > 0 && current.counts.running + ' running',
            current.start !== null && 'started ' + clock(current.start),
            current.last !== null && 'last event ' + clock(current.last),
          ].filter(Boolean).join(' · ')}</p>
          {waiting(current) && <p>{[
            current.approvals && plural(current.approvals, 'approval'),
            current.questions && plural(current.questions, 'question'),
          ].filter(Boolean).join(' and ')} waiting for you</p>}
          {alerts.length > 0 && <ul className="wt-alerts" aria-label="Needs attention">
            {alerts.map(row => <li key={row.id}>
              <span className="wt-dot" data-status={row.status} />
              <span className="wt-title" title={row.title}>{row.title}</span>
              <Status value={row.status} />
              <button type="button" onClick={() => reveal(row)} aria-label={'Reveal ' + row.title}>Reveal</button>
            </li>)}
          </ul>}
          {current.state === 'failed' && <pre tabIndex={0}>{current.error || 'No failure output available.'}</pre>}
          <div role="status">{feedback}</div>
        </div>
        {(request || current.threadId || current.state === 'failed') && <div className="wt-actions">
          {request && <button type="button" title={request.title} onClick={() => open(request)}>
            {request.approvals ? 'Review approval' : 'Answer question'}</button>}
          {current.state === 'failed' && <button type="button" onClick={() => void repair()}>Fix in thread</button>}
          {current.threadId && request !== current && <button type="button" onClick={() => open(current)}>Open thread</button>}
        </div>}
      </section>}
    </div>
    <footer id={uid + 'keys'}>
      <span><kbd>j k</kbd> move</span><span><kbd>/</kbd> filter</span><span><kbd>!</kbd> attention</span>
      {current?.state === 'failed' ? <span><kbd>f</kbd> fix</span> : alerts.length > 0 && <span><kbd>r</kbd> reveal</span>}
    </footer>
  </dialog>;
}
