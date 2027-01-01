import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import {
  experimental_Icon as Icon,
  experimental_copyToClipboard,
  experimental_useActiveComposer,
  useBbNavigate,
  useRpc,
} from '@get-bb/plugin-sdk/app';
import type {
  HighlightRange,
  IndexStatus,
  LifecycleFilter,
  ProjectOption,
  SearchHit,
  SearchMode,
  SearchOutput,
  rpcContract,
} from '../../contracts.ts';
import {
  closeOverlay,
  getState,
  subscribe,
  type OverlayMode,
  type OverlayState,
} from './store.ts';

const SEARCH_DEBOUNCE_MS = 80;
const DEFAULT_LIMIT = 20;
const COPY_CLOSE_DELAY_MS = 300;
const SERVER_SNAPSHOT: OverlayState = { open: false, mode: 'browse' };

type SurfaceVariant = 'overlay' | 'page';

const LIFECYCLE_TABS: readonly { readonly value: LifecycleFilter; readonly label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'active', label: 'Active' },
  { value: 'archived', label: 'Archived' },
];

const COUNT_FORMAT = new Intl.NumberFormat('en-GB');
const SHORT_DATE_FORMAT = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' });

interface SearchQueryState {
  readonly query: string;
  readonly lifecycle: LifecycleFilter;
  readonly projectId: string | null;
  readonly immediate: boolean;
}

const INITIAL_QUERY_STATE: SearchQueryState = {
  query: '',
  lifecycle: 'all',
  projectId: null,
  immediate: true,
};

interface SnippetSegment {
  readonly text: string;
  readonly highlighted: boolean;
  readonly key: number;
}

interface StatusPillInfo {
  readonly label: string;
  readonly tooltip: string | undefined;
  readonly tone: 'warning' | 'active' | undefined;
}

function getServerSnapshot(): OverlayState {
  return SERVER_SNAPSHOT;
}

function isCoarsePointer(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(pointer: coarse)').matches
    : false;
}

function formatError(cause: unknown): string {
  return cause instanceof Error && cause.message.length > 0
    ? cause.message
    : 'Search request failed.';
}

function formatCount(value: number): string {
  return COUNT_FORMAT.format(value);
}

function formatRelativeTime(timestampMs: number, nowMs: number): string {
  const diffSeconds = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSeconds < 60) return 'just now';
  const diffMinutes = Math.floor(diffSeconds / 60);
  if (diffMinutes < 60) return `${String(diffMinutes)}m ago`;
  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) return `${String(diffHours)}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) return `${String(diffDays)}d ago`;
  return SHORT_DATE_FORMAT.format(new Date(timestampMs));
}

function modePrefix(mode: SearchMode): string {
  if (mode === 'hybrid') return 'Hybrid';
  if (mode === 'bm25') return 'BM25';
  return 'Recent';
}

function formatStatusPill(mode: SearchMode | null, status: IndexStatus | null): StatusPillInfo {
  if (!status) {
    return { label: 'Loading index…', tooltip: undefined, tone: undefined };
  }
  const indexed = formatCount(status.indexedThreads);
  const total = formatCount(status.totalVisibleThreads);
  const threadWord = status.indexedThreads === 1 ? 'thread' : 'threads';

  if (status.embedderState === 'unavailable') {
    const label = status.backfilling
      ? `BM25 only · indexing ${indexed}/${total}`
      : status.indexedThreads > 0
        ? `BM25 only · ${indexed} ${threadWord}`
        : 'BM25 only';
    return {
      label,
      tooltip: status.embedderDetail ?? 'Embedding model unavailable; using lexical BM25 search.',
      tone: 'warning',
    };
  }

  const prefix = mode === null ? 'Index' : modePrefix(mode);
  if (status.backfilling) {
    const progress =
      status.indexedThreads < status.totalVisibleThreads
        ? `indexing ${indexed}/${total}`
        : `embedding ${formatCount(status.embeddedThreads)}/${total}`;
    return {
      label: `${prefix} · ${progress}`,
      tooltip: status.embedderDetail ?? undefined,
      tone: 'active',
    };
  }

  return {
    label: `${prefix} · ${indexed} ${threadWord}`,
    tooltip: status.embedderDetail ?? undefined,
    tone: undefined,
  };
}

function normaliseHighlightRanges(
  length: number,
  ranges: readonly HighlightRange[],
): readonly HighlightRange[] {
  const valid: HighlightRange[] = [];
  for (const range of ranges) {
    const start = Math.max(0, Math.min(length, range.start));
    const end = Math.max(0, Math.min(length, range.end));
    if (end > start) {
      valid.push({ start, end });
    }
  }
  valid.sort((a, b) => a.start - b.start || a.end - b.end);

  const merged: HighlightRange[] = [];
  for (const range of valid) {
    const previous = merged[merged.length - 1];
    if (previous && range.start <= previous.end) {
      merged[merged.length - 1] = {
        start: previous.start,
        end: Math.max(previous.end, range.end),
      };
    } else {
      merged.push(range);
    }
  }
  return merged;
}

function buildSnippetSegments(
  snippet: string,
  ranges: readonly HighlightRange[],
): readonly SnippetSegment[] {
  if (snippet.length === 0) return [];
  const merged = normaliseHighlightRanges(snippet.length, ranges);
  if (merged.length === 0) {
    return [{ text: snippet, highlighted: false, key: 0 }];
  }

  const segments: SnippetSegment[] = [];
  let cursor = 0;
  let key = 0;
  for (const range of merged) {
    if (range.start > cursor) {
      segments.push({
        text: snippet.slice(cursor, range.start),
        highlighted: false,
        key: key++,
      });
    }
    segments.push({
      text: snippet.slice(range.start, range.end),
      highlighted: true,
      key: key++,
    });
    cursor = range.end;
  }
  if (cursor < snippet.length) {
    segments.push({
      text: snippet.slice(cursor),
      highlighted: false,
      key: key++,
    });
  }
  return segments;
}

async function copyReferenceToClipboard(text: string): Promise<boolean> {
  try {
    const copied = await experimental_copyToClipboard({ text });
    if (copied) return true;
  } catch {
    // Fall back to navigator.clipboard if the host clipboard helper is unavailable.
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

function optionDomId(listboxId: string, index: number): string {
  return `${listboxId}-opt-${String(index)}`;
}

interface FilterBarProps {
  readonly lifecycle: LifecycleFilter;
  readonly projectId: string | null;
  readonly projects: readonly ProjectOption[];
  readonly onLifecycleChange: (next: LifecycleFilter) => void;
  readonly onProjectChange: (next: string | null) => void;
}

function FilterBar({
  lifecycle,
  projectId,
  projects,
  onLifecycleChange,
  onProjectChange,
}: FilterBarProps) {
  const handleSelectChange = (event: ChangeEvent<HTMLSelectElement>) => {
    const value = event.target.value;
    onProjectChange(value === '' ? null : value);
  };

  return (
    <div className="ts-overlay-filters">
      <div className="ts-overlay-tabs" role="tablist" aria-label="Thread lifecycle">
        {LIFECYCLE_TABS.map(tab => (
          <button
            key={tab.value}
            type="button"
            role="tab"
            className="ts-overlay-tab"
            aria-selected={lifecycle === tab.value}
            onClick={() => onLifecycleChange(tab.value)}
          >
            {tab.label}
          </button>
        ))}
      </div>
      <select
        className="ts-overlay-project-select"
        aria-label="Filter by project"
        value={projectId ?? ''}
        onChange={handleSelectChange}
      >
        <option value="">All projects</option>
        {projects.map(project => (
          <option key={project.id} value={project.id}>
            {project.name} ({formatCount(project.threadCount)})
          </option>
        ))}
      </select>
    </div>
  );
}

interface HitRowProps {
  readonly hit: SearchHit;
  readonly index: number;
  readonly id: string;
  readonly selected: boolean;
  readonly mode: OverlayMode;
  readonly nowMs: number;
  readonly onHover: (index: number) => void;
  readonly onOpen: (hit: SearchHit, split: boolean) => void;
  readonly onReference: (hit: SearchHit) => void;
}

function HitRow({
  hit,
  index,
  id,
  selected,
  mode,
  nowMs,
  onHover,
  onOpen,
  onReference,
}: HitRowProps) {
  const title = hit.title.trim().length > 0 ? hit.title : 'Untitled thread';
  const segments = buildSnippetSegments(hit.snippet, hit.highlightRanges);
  const mentionPrimary = mode === 'mention';

  const handleRowClick = () => {
    if (mentionPrimary) {
      onReference(hit);
    } else {
      onOpen(hit, false);
    }
  };

  const handleOpenClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    onOpen(hit, false);
  };

  const handleSplitClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    onOpen(hit, true);
  };

  const handleRefClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    onReference(hit);
  };

  return (
    <div
      id={id}
      role="option"
      aria-selected={selected}
      className="ts-overlay-row"
      data-selected={selected ? 'true' : undefined}
      onMouseMove={() => onHover(index)}
      onClick={handleRowClick}
    >
      <div className="ts-overlay-row-main">
        <div className="ts-overlay-row-head">
          <span className="ts-overlay-row-title">{title}</span>
          <div className="ts-overlay-row-meta">
            <span className="ts-overlay-project">{hit.projectName}</span>
            {hit.archived && <span className="ts-overlay-archived">Archived</span>}
            <span className="ts-overlay-time">{formatRelativeTime(hit.updatedAt, nowMs)}</span>
          </div>
        </div>
        {segments.length > 0 && (
          <p className="ts-overlay-snippet">
            {segments.map(segment =>
              segment.highlighted ? (
                <mark key={segment.key} className="ts-overlay-mark">
                  {segment.text}
                </mark>
              ) : (
                <Fragment key={segment.key}>{segment.text}</Fragment>
              ),
            )}
          </p>
        )}
      </div>
      <div className="ts-overlay-row-actions">
        {mentionPrimary ? (
          <button
            type="button"
            className="ts-overlay-action-btn"
            title="Open thread"
            aria-label={`Open ${title}`}
            onClick={handleOpenClick}
          >
            Open
          </button>
        ) : (
          <>
            <button
              type="button"
              className="ts-overlay-action-btn ts-overlay-action-split"
              title="Open in split (Cmd+Enter)"
              aria-label={`Open ${title} in split`}
              onClick={handleSplitClick}
            >
              Split
            </button>
            <button
              type="button"
              className="ts-overlay-action-btn"
              title="Insert @thread reference (Tab)"
              aria-label={`Insert reference for ${title}`}
              onClick={handleRefClick}
            >
              @ Ref
            </button>
          </>
        )}
      </div>
    </div>
  );
}

interface OverlayFooterProps {
  readonly statusPill: StatusPillInfo;
  readonly feedback: string | null;
  readonly hasComposer: boolean;
  readonly variant: SurfaceVariant;
  readonly mode: OverlayMode;
}

function OverlayFooter({
  statusPill,
  feedback,
  hasComposer,
  variant,
  mode,
}: OverlayFooterProps) {
  const mentionPrimary = mode === 'mention';
  return (
    <footer className="ts-overlay-footer">
      <div className="ts-overlay-hints" aria-hidden="true">
        <span><kbd>↑↓</kbd> navigate</span>
        <span><kbd>↵</kbd> {mentionPrimary ? 'insert @ref' : 'open'}</span>
        {!mentionPrimary && <span><kbd>⌘↵</kbd> split</span>}
        {!mentionPrimary && (
          <span><kbd>Tab</kbd> {hasComposer ? 'insert @ref' : 'copy @ref'}</span>
        )}
        {variant === 'overlay' && <span><kbd>Esc</kbd> close</span>}
      </div>
      <div className="ts-overlay-footer-right">
        {feedback !== null && (
          <span className="ts-overlay-feedback" role="status">
            {feedback}
          </span>
        )}
        <span
          className="ts-overlay-status"
          data-tone={statusPill.tone}
          title={statusPill.tooltip}
        >
          {statusPill.label}
        </span>
      </div>
    </footer>
  );
}

interface SearchSurfaceProps {
  readonly variant: SurfaceVariant;
  readonly mode: OverlayMode;
  readonly onClose?: () => void;
}

function SearchSurface({ variant, mode, onClose }: SearchSurfaceProps) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const activeComposer = experimental_useActiveComposer();

  const listboxId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const listboxRef = useRef<HTMLDivElement>(null);
  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const feedbackTimerRef = useRef<number | null>(null);
  const keyboardNavRef = useRef(false);

  const [queryState, setQueryState] = useState<SearchQueryState>(INITIAL_QUERY_STATE);
  const [projects, setProjects] = useState<readonly ProjectOption[]>([]);
  const [result, setResult] = useState<SearchOutput | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const hits = result?.hits ?? [];
  const boundedIndex = hits.length > 0 ? Math.min(activeIndex, hits.length - 1) : -1;
  const activeOptionId = boundedIndex >= 0 ? optionDomId(listboxId, boundedIndex) : undefined;
  const mentionPrimary = mode === 'mention';

  useEffect(() => {
    mountedRef.current = true;
    inputRef.current?.focus();
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void rpc
      .call('projects', null)
      .then(output => {
        if (!cancelled && mountedRef.current) {
          setProjects(output.projects);
        }
      })
      .catch(() => {
        // Project dropdown remains functional with "All projects" if loading projects fails.
      });
    return () => {
      cancelled = true;
    };
  }, [rpc]);

  useEffect(() => {
    const runSearch = () => {
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;
      setLoading(true);
      setError(null);

      void rpc
        .call('search', {
          query: queryState.query,
          lifecycle: queryState.lifecycle,
          projectId: queryState.projectId,
          limit: DEFAULT_LIMIT,
        })
        .then(output => {
          if (!mountedRef.current || requestSeqRef.current !== seq) return;
          setResult(output);
          setActiveIndex(0);
          setLoading(false);
        })
        .catch(cause => {
          if (!mountedRef.current || requestSeqRef.current !== seq) return;
          setError(formatError(cause));
          setLoading(false);
        });
    };

    if (queryState.immediate) {
      runSearch();
      return;
    }

    const timer = window.setTimeout(runSearch, SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [rpc, queryState]);

  useEffect(() => {
    if (!keyboardNavRef.current || boundedIndex < 0) return;
    keyboardNavRef.current = false;
    const activeEl = listboxRef.current?.querySelector<HTMLElement>(
      `[id="${optionDomId(listboxId, boundedIndex)}"]`,
    );
    if (activeEl && typeof activeEl.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ block: 'nearest' });
    }
  }, [boundedIndex, listboxId]);

  const openHit = useCallback(
    (hit: SearchHit, split: boolean) => {
      if (split) {
        navigate.toThread(hit.threadId, {
          split: true,
          ...(hit.messageSeq !== null ? { messageSeq: hit.messageSeq } : {}),
        });
      } else {
        navigate.toThread(
          hit.threadId,
          hit.messageSeq !== null ? { messageSeq: hit.messageSeq } : undefined,
        );
      }
      onClose?.();
    },
    [navigate, onClose],
  );

  const insertOrCopyReference = useCallback(
    (hit: SearchHit) => {
      const mention = `@thread:${hit.threadId}`;
      if (activeComposer !== null) {
        activeComposer.insert(`${mention} `);
        activeComposer.focus();
        onClose?.();
        return;
      }

      void copyReferenceToClipboard(mention).then(copied => {
        if (!mountedRef.current) return;
        setFeedback(copied ? `Copied ${mention}` : 'Could not copy reference');
        if (feedbackTimerRef.current !== null) {
          window.clearTimeout(feedbackTimerRef.current);
        }
        feedbackTimerRef.current = window.setTimeout(() => {
          if (onClose) {
            onClose();
          } else if (mountedRef.current) {
            setFeedback(null);
          }
        }, onClose ? COPY_CLOSE_DELAY_MS : 1800);
      });
    },
    [activeComposer, onClose],
  );

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' && onClose) {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }

    if (event.key === 'ArrowDown' && hits.length > 0) {
      event.preventDefault();
      keyboardNavRef.current = true;
      setActiveIndex(prev => (prev + 1) % hits.length);
      return;
    }

    if (event.key === 'ArrowUp' && hits.length > 0) {
      event.preventDefault();
      keyboardNavRef.current = true;
      setActiveIndex(prev => (prev - 1 + hits.length) % hits.length);
      return;
    }

    if (event.key === 'Enter' && !(event.target instanceof HTMLSelectElement)) {
      if (event.target instanceof HTMLButtonElement) return;
      if (isCoarsePointer()) {
        event.preventDefault();
        inputRef.current?.blur();
        return;
      }
      const activeHit = boundedIndex >= 0 ? hits[boundedIndex] : undefined;
      if (!activeHit) return;
      event.preventDefault();
      if (mentionPrimary) {
        insertOrCopyReference(activeHit);
      } else {
        openHit(activeHit, event.metaKey || event.ctrlKey);
      }
      return;
    }

    const activeHit = boundedIndex >= 0 ? hits[boundedIndex] : undefined;
    if (!activeHit) return;

    if (event.key === 'Tab' && !event.shiftKey) {
      event.preventDefault();
      insertOrCopyReference(activeHit);
    }
  };

  const handleQueryChange = (event: ChangeEvent<HTMLInputElement>) => {
    const nextQuery = event.target.value;
    setQueryState(prev => ({ ...prev, query: nextQuery, immediate: false }));
  };

  const handleClearQuery = () => {
    setQueryState(prev => ({ ...prev, query: '', immediate: true }));
    inputRef.current?.focus();
  };

  const handleLifecycleChange = (nextLifecycle: LifecycleFilter) => {
    setQueryState(prev => ({ ...prev, lifecycle: nextLifecycle, immediate: true }));
    if (!isCoarsePointer()) {
      inputRef.current?.focus();
    }
  };

  const handleProjectChange = (nextProjectId: string | null) => {
    setQueryState(prev => ({ ...prev, projectId: nextProjectId, immediate: true }));
    if (!isCoarsePointer()) {
      inputRef.current?.focus();
    }
  };

  const statusPill = formatStatusPill(result?.mode ?? null, result?.status ?? null);
  const nowMs = Date.now();
  const placeholder = mentionPrimary
    ? 'Search threads to mention…'
    : 'Search active and archived threads…';

  return (
    <div
      className={variant === 'page' ? 'ts-page-inner' : 'ts-overlay-dialog'}
      role={variant === 'overlay' ? 'dialog' : 'search'}
      aria-modal={variant === 'overlay' ? 'true' : undefined}
      aria-label={mentionPrimary ? 'Mention thread' : 'Search threads'}
      onKeyDown={handleKeyDown}
    >
      <div className="ts-overlay-search">
        <span className="ts-overlay-search-icon" aria-hidden="true">
          <Icon name="Search" className="ts-overlay-icon-svg" aria-hidden />
        </span>
        <input
          ref={inputRef}
          type="search"
          role="combobox"
          aria-label={mentionPrimary ? 'Mention thread' : 'Search threads'}
          aria-expanded={true}
          aria-controls={listboxId}
          aria-autocomplete="list"
          aria-activedescendant={activeOptionId}
          enterKeyHint="search"
          autoComplete="off"
          spellCheck={false}
          className="ts-overlay-input"
          placeholder={placeholder}
          value={queryState.query}
          onChange={handleQueryChange}
        />
        {loading && <span className="ts-overlay-spinner" aria-label="Searching" />}
        {queryState.query.length > 0 && (
          <button
            type="button"
            className="ts-overlay-icon-btn"
            aria-label="Clear search"
            title="Clear search"
            onClick={handleClearQuery}
          >
            <Icon name="X" className="ts-overlay-icon-svg" aria-hidden />
          </button>
        )}
        {onClose && (
          <button
            type="button"
            className="ts-overlay-close-btn"
            aria-label="Close search"
            title="Close (Esc)"
            onClick={onClose}
          >
            Close
          </button>
        )}
      </div>

      <FilterBar
        lifecycle={queryState.lifecycle}
        projectId={queryState.projectId}
        projects={projects}
        onLifecycleChange={handleLifecycleChange}
        onProjectChange={handleProjectChange}
      />

      {error !== null && (
        <div className="ts-overlay-error" role="alert">
          {error}
        </div>
      )}

      <div
        ref={listboxRef}
        id={listboxId}
        role="listbox"
        aria-label="Search results"
        className="ts-overlay-results"
        aria-busy={loading}
      >
        {hits.length === 0 && !loading && error === null && (
          <p className="ts-overlay-empty">
            {queryState.query.trim().length > 0
              ? 'No matching threads found.'
              : 'No indexed threads match the current filters.'}
          </p>
        )}
        {hits.map((hit, index) => (
          <HitRow
            key={hit.threadId}
            hit={hit}
            index={index}
            id={optionDomId(listboxId, index)}
            selected={index === boundedIndex}
            mode={mode}
            nowMs={nowMs}
            onHover={setActiveIndex}
            onOpen={openHit}
            onReference={insertOrCopyReference}
          />
        ))}
      </div>

      <OverlayFooter
        statusPill={statusPill}
        feedback={feedback}
        hasComposer={activeComposer !== null}
        variant={variant}
        mode={mode}
      />
    </div>
  );
}

function SearchPalette({ mode }: { readonly mode: OverlayMode }) {
  const backdropRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const backdrop = backdropRef.current;
    if (!backdrop) return;
    const viewport = window.visualViewport;

    const syncViewport = () => {
      const height = viewport?.height ?? window.innerHeight;
      const offsetTop = viewport?.offsetTop ?? 0;
      backdrop.style.setProperty('--ts-viewport-height', `${String(Math.round(height))}px`);
      backdrop.style.setProperty('--ts-viewport-offset-top', `${String(Math.round(offsetTop))}px`);
    };

    syncViewport();
    window.addEventListener('resize', syncViewport);
    viewport?.addEventListener('resize', syncViewport);
    viewport?.addEventListener('scroll', syncViewport);
    return () => {
      window.removeEventListener('resize', syncViewport);
      viewport?.removeEventListener('resize', syncViewport);
      viewport?.removeEventListener('scroll', syncViewport);
    };
  }, []);

  const handleBackdropMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) {
      closeOverlay();
    }
  };

  return (
    <div ref={backdropRef} className="ts-overlay-backdrop" onMouseDown={handleBackdropMouseDown}>
      <SearchSurface variant="overlay" mode={mode} onClose={closeOverlay} />
    </div>
  );
}

export function SearchOverlay() {
  const state = useSyncExternalStore(subscribe, getState, getServerSnapshot);
  if (!state.open) return null;
  return <SearchPalette mode={state.mode} />;
}

export function SearchPage() {
  return (
    <div className="ts-page">
      <SearchSurface variant="page" mode="browse" />
    </div>
  );
}
