import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { experimental_Icon as Icon } from '@get-bb/plugin-sdk/app';
import type { PluginRpcClient } from '@get-bb/plugin-sdk/app';
import type { Anchor, Body, Commit, FileDiff, LoadResult, Review, Scope, ScopeKind, rpcContract } from './contracts.ts';
import { diffRoots, isRemovedRow } from './drawn-rows.ts';
import { Counts, FileCard, FilePath, type Fetched } from './file-card.tsx';
import { OverviewRail } from './rail.tsx';
import { findFile, locate, rowOf, certain, type Located } from './src/anchor.ts';
import { layoutRows, parseHunks, type Hunk, type RowLayout } from './src/hunks.ts';
import { createOpenRequests, type Opening } from './src/open-requests.ts';
import { lineAtTop, nextChange, rowScrollTop, rowTop, scrollToLine } from './src/overview.ts';
import { collapsedLimit, createPlaceKeeper, panelKey, parsePlace, type Place, type PlaceKeeper } from './src/place.ts';
import { splitMinWidth } from './src/split-width.ts';
import { browserStores, type Stores } from './src/store.ts';
import { age, currentFile, defaultCollapsed, neighbour, statusLetter, totals } from './src/view.ts';
import { useOverview } from './use-overview.ts';
import { useViewMode } from './use-view-mode.ts';

export type Rpc = PluginRpcClient<typeof rpcContract>;
const message = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

const scopes: { kind: ScopeKind; label: string; hint: string }[] = [
  { kind: 'uncommitted', label: 'Uncommitted', hint: 'Working tree and staged changes against HEAD' },
  { kind: 'unpushed', label: 'Unpushed', hint: 'Commits not on the upstream, cumulative' },
  { kind: 'branch', label: 'Branch', hint: 'Everything since the merge base with the default branch, uncommitted included' },
  { kind: 'turn', label: 'Last turn', hint: 'Everything changed since this thread’s latest turn started, committed or not' },
];

/** How often a visible panel checks the checkout's fingerprint for changes. */
const pollMs = 4_000;
const splitReason = `Split view needs a panel at least ${splitMinWidth}px wide.`;
/** Diffs draw after they load and push the content down. A restored or linked position follows them this long. */
const holdMs = 3_000;

/** What each open asks of its panel, whether that is already on screen or about to mount. */
export const openRequests = createOpenRequests();

const wholeScope = (kind: ScopeKind): Scope => kind === 'unpushed' ? { kind, commit: null } : { kind };
const commitOf = (scope: Scope) => scope.kind === 'unpushed' ? scope.commit : null;
const sameScope = (a: Scope, b: Scope) => a.kind === b.kind && commitOf(a) === commitOf(b);

/** A patch's lines, parsed once for each loaded body. */
const parsed = new WeakMap<Body, Hunk[]>();
function hunksOf(body: Extract<Body, { kind: 'patch' }>): Hunk[] {
  let hunks = parsed.get(body);
  if (!hunks) parsed.set(body, hunks = parseHunks(body.patch));
  return hunks;
}
const bodyOf = (file: FileDiff, fetched: ReadonlyMap<string, Fetched>): Fetched => fetched.get(file.path) ?? file.body;

/**
 * A line's row as drawn. BB's diff component takes no line to scroll to and documents no row markup,
 * so this can find nothing. Callers then keep the position worked out from the patch.
 */
function drawnRow(section: Element, at: Located): HTMLElement | null {
  for (const root of diffRoots(section)) {
    for (const row of Array.from(root.querySelectorAll<HTMLElement>(`[data-line="${at.line}"]`))) {
      if (isRemovedRow(row) === (at.side === 'old')) return row;
    }
  }
  return null;
}

function isTyping(target: EventTarget | null) {
  return target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
}

function CommitList({ commits, selected, onSelect }: { commits: Commit[]; selected: string | null; onSelect: (sha: string | null) => void }) {
  const now = Date.now();
  return <ol className="dv-commits" aria-label="Unpushed commits">
    <li><button type="button" className="dv-commit" aria-current={selected === null} onClick={() => onSelect(null)}>
      <span className="dv-commit-sha">all</span><span className="dv-commit-subject">All {commits.length} commits, cumulative</span>
    </button></li>
    {commits.map(commit => <li key={commit.sha}>
      <button type="button" className="dv-commit" aria-current={selected === commit.sha} onClick={() => onSelect(commit.sha)}>
        <span className="dv-commit-sha">{commit.shortSha}</span>
        <span className="dv-commit-subject">{commit.subject}</span>
        <span className="dv-muted">{age(commit.time, now)}</span>
      </button>
    </li>)}
  </ol>;
}

function FileIndex({ files, onJump }: { files: FileDiff[]; onJump: (path: string) => void }) {
  return <nav className="dv-index" aria-label="Changed files">
    {files.map(file => <button type="button" key={file.path} className="dv-index-row" onClick={() => onJump(file.path)}>
      <span className="dv-status" data-status={file.status}>{statusLetter[file.status]}</span>
      <FilePath path={file.path} />
      <Counts additions={file.additions} deletions={file.deletions} />
    </button>)}
  </nav>;
}

export function DiffPanelContent({ threadId, review, rpc, stores = browserStores }: { threadId: string; review: Review | null; rpc: Rpc; stores?: Stores }) {
  const target = useMemo(() => review ? { target: review.target } : {}, [review]);
  const key = panelKey(threadId, review);
  /** What this panel was opened for, when an open and not a page reload mounted it. */
  const [first] = useState(() => openRequests.waiting(key));
  /** Where the reader was before this page loaded or the tab closed. */
  const [stored] = useState(() => parsePlace(stores.session.get(key)));
  const [scope, setScope] = useState<Scope>(() => first?.scope
    ?? (review && (!stored || stored.scope === review.scope.kind) ? review.scope : wholeScope(stored?.scope ?? 'uncommitted')));
  const { kind } = scope, commit = commitOf(scope);
  /** A linked place still to be shown. */
  const [link, setLink] = useState<Anchor | null>(first?.anchor ?? null);
  /** The last successful load and the scope it was for. */
  const [loaded, setLoaded] = useState<{ scope: Scope; result: LoadResult } | null>(null);
  /** The last load's failure and the scope it was for. */
  const [failure, setFailure] = useState<{ scope: Scope; text: string } | null>(null);
  const [loading, setLoading] = useState(false);
  /** The reader's collapse choices by path; unset paths use the default. */
  const [collapsed, setCollapsed] = useState<ReadonlyMap<string, boolean>>(() => new Map(stored?.collapsed));
  const [fetched, setFetched] = useState<ReadonlyMap<string, Fetched>>(new Map());
  const [wantFull, setWantFull] = useState<ReadonlySet<string>>(new Set());
  const rootRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const { shown: view, compact, flip } = useViewMode(bodyRef, stores.lasting);
  const latest = useRef(0);
  const settled = useRef(0);
  /** The checkout's fingerprint when the shown load began. */
  const printed = useRef<string | null>(null);
  const checking = useRef(false);

  const reload = useCallback(async () => {
    const request = ++latest.current;
    setLoading(true);
    try {
      // Taken before the load, so a change during the load shows at the next check.
      const print = await rpc.call('fingerprint', { threadId, ...target, scope });
      if (request === latest.current) printed.current = print;
      const next = await rpc.call('load', { threadId, ...target, scope });
      if (request !== latest.current) return;
      setLoaded({ scope, result: next });
      setFailure(null);
      // Whole-file fetches belong to the previous load; files the reader expanded fetch again.
      setFetched(new Map());
    } catch (cause) {
      if (request === latest.current) {
        setFailure({ scope, text: message(cause) });
        // The shown diff no longer matches any fingerprint, so the next check retries the load.
        printed.current = null;
      }
    } finally {
      if (request === latest.current) { setLoading(false); settled.current = request; }
    }
  }, [rpc, threadId, target, scope]);

  useEffect(() => { void reload(); }, [reload]);
  useEffect(() => {
    // Reload only when the fingerprint moved; skip while a load or another check is in flight.
    const check = async () => {
      if (document.visibilityState !== 'visible' || checking.current || settled.current !== latest.current) return;
      checking.current = true;
      const request = latest.current;
      try {
        const print = await rpc.call('fingerprint', { threadId, ...target, scope });
        if (request === latest.current && print !== printed.current) void reload();
      } catch { /* the next check tries again */ } finally { checking.current = false; }
    };
    const refresh = () => void check();
    const timer = setInterval(refresh, pollMs);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [rpc, threadId, target, scope, reload]);
  useEffect(() => {
    // Opened by shortcut: take focus so j/k work at once, unless the reader is typing elsewhere.
    if (document.activeElement === document.body) rootRef.current?.focus({ preventScroll: true });
  }, []);

  // A load for another scope is not shown: its files would read as this scope's.
  const result = loaded?.scope === scope ? loaded.result : null;
  const error = failure?.scope === scope ? failure.text : null;
  const repo = result && result.kind !== 'none' ? result : null;
  // Checkout name and branch do not depend on the scope, so they stay while another scope loads.
  const checkout = loaded && loaded.result.kind !== 'none' ? loaded.result : null;
  // Picking a commit keeps the list in place (and its scroll) while that commit loads.
  const commits = kind === 'unpushed' && loaded?.scope.kind === 'unpushed' && checkout?.view.ok ? checkout.view.commits : null;
  const files = useMemo(() => repo?.view.ok ? repo.view.files : [], [repo]);
  const layouts = useMemo(() => new Map(files.flatMap((file): [string, RowLayout][] => {
    const body = bodyOf(file, fetched);
    return body !== 'loading' && 'kind' in body && body.kind === 'patch' ? [[file.path, layoutRows(hunksOf(body), view)]] : [];
  })), [files, fetched, view]);

  /** A position to keep while diffs still draw. */
  const held = useRef<{ top: () => number | null; until: number } | null>(null);
  const follow = useCallback(() => {
    const scroll = scrollRef.current;
    if (!held.current || !scroll) return;
    if (performance.now() > held.current.until) { held.current = null; return; }
    const top = held.current.top();
    if (top !== null && Math.abs(scroll.scrollTop - top) >= 1) scroll.scrollTop = top;
  }, []);
  const hold = (top: () => number | null) => { held.current = { top, until: performance.now() + holdMs }; follow(); };
  /** The reader's own navigation ends a held position and a link that still waits. */
  const release = () => { held.current = null; setLink(null); };
  /** The last scroll position, which outlives the elements when the panel closes. */
  const scrolled = useRef(0);
  const { overview, overviewRef, overflows } = useOverview({ scrollRef, contentRef, layouts, wrap: compact, onMeasured: follow });
  const [notice, setNotice] = useState('');
  /** The change that `[` or `]` moved to, or why `s` did nothing, for a screen reader. */
  const [spoken, setSpoken] = useState('');
  const flipView = () => { if (compact) setSpoken(splitReason); else flip(); };
  const [marked, setMarked] = useState<{ id: number; top: number; height: number } | null>(null);
  /** The mark being shown. It moves on when the mark fades, so a late measurement does not draw it again. */
  const markId = useRef(0);

  // Unified, wrapped and split differ in height, so keep the line being read and not the pixel.
  const drawing = compact ? 'wrapped' : view;
  const drawnView = useRef(drawing);
  const reading = drawing === drawnView.current ? null : lineAtTop(overviewRef.current, scrolled.current);
  useLayoutEffect(() => {
    if (drawing === drawnView.current) return;
    drawnView.current = drawing;
    if (reading && !(held.current && performance.now() <= held.current.until)) hold(() => scrollToLine(overviewRef.current, reading));
  }, [drawing]);

  const readPlace = useRef<() => Place>(null!);
  readPlace.current = () => {
    const place = { scope: kind, collapsed: [...collapsed].slice(-collapsedLimit) };
    // One commit's diff is a detour, and an unfinished load has no position: the one saved for the whole scope stands.
    if (!result || commit !== null) {
      const last = parsePlace(stores.session.get(key));
      return { ...place, at: last?.scope === kind ? last.at : null };
    }
    const top = scrolled.current;
    const box = overviewRef.current.boxes.findLast(candidate => candidate.top <= top);
    return { ...place, at: { path: box?.path ?? null, offset: Math.round(top - (box?.top ?? 0)) } };
  };
  const keeper = useRef<PlaceKeeper | null>(null);
  useEffect(() => {
    const scroll = scrollRef.current;
    const own = createPlaceKeeper({
      read: () => readPlace.current(),
      write: place => stores.session.set(key, JSON.stringify(place)),
      now: () => performance.now(),
      schedule: (run, delay) => { const timer = setTimeout(run, delay); return () => clearTimeout(timer); },
    });
    keeper.current = own;
    const onScroll = () => { scrolled.current = scroll?.scrollTop ?? 0; own.touch(); };
    const onHide = () => { if (document.visibilityState === 'hidden') own.flush(); };
    const onPageHide = () => own.flush();
    scroll?.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('pagehide', onPageHide);
    document.addEventListener('visibilitychange', onHide);
    return () => {
      scroll?.removeEventListener('scroll', onScroll);
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onHide);
      own.dispose();
      keeper.current = null;
    };
  }, [key, stores]);
  useEffect(() => { keeper.current?.touch(); }, [collapsed, kind]);
  const topOf = (path: string) => overviewRef.current.boxes.find(box => box.path === path)?.top ?? null;
  /** Only the first load returns to the stored position. */
  const returning = useRef(stored);
  useLayoutEffect(() => {
    const place = returning.current;
    if (!result || !place) return;
    returning.current = null;
    if (place.scope !== kind || commit !== null || !place.at || link) return;
    const { path, offset } = place.at;
    hold(() => {
      if (path === null) return offset;
      const top = topOf(path);
      return top === null ? null : top + offset;
    });
  }, [result]);

  const isCollapsed = useCallback((file: FileDiff) => collapsed.get(file.path) ?? defaultCollapsed(file), [collapsed]);
  const spec = repo?.view.ok ? repo.view.spec : null;

  const toggle = useCallback((path: string) => {
    const file = files.find(f => f.path === path);
    if (file) setCollapsed(map => new Map(map).set(path, !(map.get(path) ?? defaultCollapsed(file))));
  }, [files]);
  const anyOpen = files.some(file => !isCollapsed(file));
  /** In a narrow panel, collapsing every file leaves its headers as the file list, so the index gives up its space. */
  const [condensed, setCondensed] = useState(false);
  const showIndex = !(compact && condensed);
  const toggleAll = () => {
    // A focused index row is about to go, and the panel's keys need focus inside it.
    if (compact && anyOpen && document.activeElement?.closest('.dv-index')) rootRef.current?.focus({ preventScroll: true });
    setCondensed(anyOpen);
    setCollapsed(new Map(files.map(file => [file.path, anyOpen])));
  };

  // Each load yields a new spec object, so a fetch that outlives its load is dropped.
  const specRef = useRef(spec);
  specRef.current = spec;
  const fetchFile = useCallback((file: FileDiff) => {
    if (!spec) return;
    const settle = (value: Fetched) => { if (specRef.current === spec) setFetched(map => new Map(map).set(file.path, value)); };
    settle('loading');
    rpc.call('file', { threadId, ...target, spec, path: file.path, oldPath: file.oldPath, untracked: file.untracked })
      .then(settle, cause => settle({ error: message(cause) }));
  }, [rpc, threadId, target, spec]);
  const askFull = useCallback((path: string) => setWantFull(set => new Set(set).add(path)), []);

  const sections = (): HTMLElement[] => scrollRef.current ? Array.from(scrollRef.current.querySelectorAll<HTMLElement>('.dv-file')) : [];
  const sectionOf = (path: string) => sections().find(node => node.dataset.path === path);
  /** Keys act on the file in view, so focus follows a jump. */
  const focusFile = (path: string) => sectionOf(path)?.querySelector<HTMLButtonElement>('.dv-file-toggle')?.focus({ preventScroll: true });
  const scrollTo = (top: number) => { release(); scrollRef.current?.scrollTo({ top }); };
  const jumpTo = (path: string) => {
    const section = sectionOf(path);
    if (!section) return;
    scrollTo(section.offsetTop);
    focusFile(path);
  };
  const jumpToChange = (direction: 1 | -1) => {
    const change = nextChange(overviewRef.current, scrollRef.current?.scrollTop ?? 0, direction);
    if (!change) { setSpoken(direction === 1 ? 'No next change' : 'No previous change'); return; }
    scrollTo(change.top);
    focusFile(change.path);
    setSpoken(`${change.path}, line ${change.line}, ${change.additions} added, ${change.deletions} removed`);
  };
  const jumpFrom = (direction: 1 | -1) => {
    const nodes = sections();
    const index = neighbour(nodes.map(node => node.offsetTop), scrollRef.current?.scrollTop ?? 0, direction);
    if (index !== null) jumpTo(nodes[index]!.dataset.path!);
  };
  const toggleCurrent = () => {
    const nodes = sections();
    const index = currentFile(nodes.map(node => node.offsetTop), scrollRef.current?.scrollTop ?? 0);
    const path = nodes[Math.max(index, 0)]?.dataset.path;
    if (path) { toggle(path); jumpTo(path); }
  };

  /** Scroll to a line and mark it once the diff has drawn it. */
  const showLine = (path: string, at: Located) => {
    const id = ++markId.current;
    setMarked(null);
    hold(() => {
      const box = overviewRef.current.boxes.find(candidate => candidate.path === path);
      const scroll = scrollRef.current;
      if (!box || !scroll) return null;
      const row = box.bodyHeight > 0 ? rowOf(box.rows, at) : null;
      if (row === null) return box.top;
      const section = sectionOf(path);
      const drawn = section && drawnRow(section, at);
      if (!drawn) return rowScrollTop(box, row);
      const top = drawn.getBoundingClientRect().top - scroll.getBoundingClientRect().top - scroll.clientTop + scroll.scrollTop;
      const height = drawn.offsetHeight;
      if (at.match !== 'near' && markId.current === id) setMarked(current => current?.id === id && current.top === top && current.height === height ? current : { id, top, height });
      return rowScrollTop(box, row) + top - rowTop(box, row);
    });
  };

  const receive = useRef<(opening: Opening) => void>(null!);
  receive.current = opening => {
    held.current = null;
    setNotice('');
    setLink(opening.anchor);
    // Fresh either way: the agent may have written the linked line just now.
    if (sameScope(scope, opening.scope)) void reload(); else setScope(opening.scope);
  };
  // Mounting already loads for the first opening.
  useEffect(() => openRequests.listen(key, opening => { if (opening !== first) receive.current(opening); }), [key, first]);

  // Shows a linked place once its comparison has loaded, and waits while its file's diff loads.
  useEffect(() => {
    if (!link || loading || (!result && !error)) return;
    const finish = (text = '') => { setLink(null); setNotice(text); };
    if (error || !repo?.view.ok) return finish();
    const file = findFile(files, link.file);
    if (!file) return finish(`${link.file} has no changes in this comparison.`);
    if (isCollapsed(file)) toggle(file.path);
    const showFile = (text?: string) => { hold(() => topOf(file.path)); focusFile(file.path); finish(text); };
    const body = bodyOf(file, fetched);
    if (link.line === null && link.text === null) return showFile();
    if (body === 'loading') return;
    if ('error' in body || body.kind === 'binary' || body.kind === 'empty') return showFile();
    const at = body.kind === 'patch' ? locate(hunksOf(body), link) : null;
    const cut = body.kind === 'deferred' || body.shownLines < body.totalLines;
    if (cut && !fetched.has(file.path) && !(at && certain(at, link))) {
      // The file's card fetches the whole patch once it is near the view.
      askFull(file.path);
      hold(() => topOf(file.path));
      return;
    }
    if (!at) return showFile('The linked line is no longer in this diff.');
    showLine(file.path, at);
    focusFile(file.path);
    finish(at.match === 'near' ? `Line ${link.line} is not in this diff. Showing line ${at.line}, the nearest one.` : '');
  }, [link, loading, error, result, files, fetched]);

  const pick = (next: Scope) => { release(); setNotice(''); setScope(current => sameScope(current, next) ? current : next); };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey || isTyping(event.target)) return;
    const actions: Record<string, () => void> = {
      ']': () => jumpToChange(1), '[': () => jumpToChange(-1), j: () => jumpFrom(1), n: () => jumpFrom(1), k: () => jumpFrom(-1), p: () => jumpFrom(-1),
      x: toggleCurrent, X: toggleAll, s: flipView, r: () => void reload(),
    };
    const action = actions[event.key];
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    action();
  };

  const sum = totals(files);
  const fileCount = files.length + (repo?.view.ok ? repo.view.hidden : 0);
  // The thread's own checkout is named by the page around the panel. A range names commits, which nothing else shows.
  const ranged = kind === 'unpushed' || kind === 'branch';
  const showRail = overflows && overview.bands.length > 0;
  return <div ref={rootRef} className="dv-panel" tabIndex={-1} onKeyDown={onKeyDown}>
    <div className="dv-toolbar">
      <div className="dv-scopes" role="tablist" aria-label="Compare">
        {scopes.map(option => <button type="button" role="tab" key={option.kind} aria-selected={kind === option.kind} title={option.hint}
          onClick={() => pick(wholeScope(option.kind))}>{option.label}</button>)}
      </div>
      <div className="dv-tools">
        {repo?.view.ok && <span className="dv-summary">{fileCount} {fileCount === 1 ? 'file' : 'files'} <Counts {...sum} /></span>}
        <div className="dv-actions">
          {!compact && <button type="button" className="dv-icon-button" onClick={flipView} aria-pressed={view === 'split'}
            title={view === 'split' ? 'Unified view (s)' : 'Split view (s)'} aria-label="Toggle split view">
            <Icon name={view === 'split' ? 'Rows2' : 'Columns2'} className="dv-icon" />
          </button>}
          <button type="button" className="dv-icon-button" onClick={toggleAll} disabled={files.length === 0}
            title={anyOpen ? 'Collapse all (Shift+X)' : 'Expand all (Shift+X)'} aria-label={anyOpen ? 'Collapse all' : 'Expand all'}>
            <Icon name={anyOpen ? 'ChevronsUp' : 'ChevronsDown'} className="dv-icon" />
          </button>
          <button type="button" className="dv-icon-button" onClick={() => void reload()} title="Refresh (r)" aria-label="Refresh"
            data-busy={loading || undefined} aria-busy={loading}>
            <Icon name="ArrowReloadHorizontal" className="dv-icon" />
          </button>
        </div>
      </div>
    </div>
    {checkout && (review || ranged) && <div className="dv-context">
      {review && <span className="dv-repo">{review.target.path}{checkout.branch && <span className="dv-muted"> · {checkout.branch}</span>}</span>}
      {repo?.view.ok && <span className="dv-muted dv-label" title={repo.view.label}>{repo.view.label}</span>}
    </div>}
    {repo?.view.ok && repo.view.note && <p className="dv-note">{repo.view.note}</p>}
    {error && <p role="alert" className="dv-note dv-error">
      {result ? 'Refresh failed. Showing the last loaded changes.' : 'Could not load changes.'} {error}{' '}
      <button type="button" className="dv-link" onClick={() => void reload()} disabled={loading}>Retry</button>
    </p>}

    {/* Always mounted, so a screen reader hears the message arrive. */}
    <p role="status" className="dv-note dv-notice-line">{notice}</p>

    <p role="status" className="dv-spoken">{spoken}</p>

    <div ref={bodyRef} className="dv-body" onWheelCapture={release} onPointerDownCapture={release} onTouchMoveCapture={release} onKeyDownCapture={release}>
    <div ref={scrollRef} className="dv-scroll" data-rail={showRail || undefined}>
      {showRail && <OverviewRail overview={overview} scrollRef={scrollRef} onScroll={scrollTo} />}
      <div ref={contentRef}>
      {commits && commits.length > 0 && <CommitList commits={commits} selected={commit} onSelect={sha => pick({ kind: 'unpushed', commit: sha })} />}
      {result === null ? !error && <p className="dv-blank">Loading changes…</p>
        : result.kind === 'none' ? <p className="dv-blank">This thread's checkout is not a git work tree.</p>
        : !result.view.ok ? <p className="dv-blank">{result.view.message}</p>
        : <>
          {files.length === 0 ? <p className="dv-blank">No changes.</p> : <>
            {showIndex && <FileIndex files={files} onJump={path => {
              const file = files.find(f => f.path === path);
              if (file && isCollapsed(file)) toggle(path);
              requestAnimationFrame(() => jumpTo(path));
            }} />}
            {result.view.hidden > 0 && <p className="dv-note">{result.view.hidden} more files are not shown.</p>}
            <div className="dv-files">
              {files.map(file => <FileCard key={file.path} file={file} collapsed={isCollapsed(file)} view={view} wrap={compact}
                fetched={fetched.get(file.path)} wantFull={wantFull.has(file.path)}
                onToggle={toggle} onFetch={fetchFile} onWantFull={askFull} />)}
            </div>
            <p className="dv-end dv-muted">j/k or n/p: next/previous file · [/]: previous/next change · x: collapse · Shift+X: all{compact ? '' : ' · s: split'} · r: refresh</p>
            {marked && <div key={marked.id} className="dv-target" aria-hidden="true" style={{ top: marked.top, height: marked.height }}
              onAnimationEnd={() => { markId.current++; setMarked(null); }} />}
          </>}
        </>}
    </div></div>
    </div>
  </div>;
}
