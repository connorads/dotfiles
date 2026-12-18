import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import {
  definePluginApp,
  experimental_copyToClipboard as copyToClipboard,
  experimental_Icon as Icon,
  experimental_ProviderIcon as ProviderIcon,
  experimental_useAppPanel as useAppPanel,
  experimental_useProviders as useProviders,
  useBbNavigate,
  useComposer,
  useRealtime,
  useRpc,
  type PluginMessageDirectiveProps,
  type PluginPendingInteractionProps,
} from '@get-bb/plugin-sdk/app';
import type {
  CallKind,
  CallStatus,
  CallView,
  JournalEntryRecord,
  RunStatus,
  RunSummary,
  RunView,
  rpcContract,
} from './contracts.ts';
import './app.css';

// Kept equal to the constants in contracts.ts so the app bundle imports types only.
const RUN_CHANGED_CHANNEL = 'bb-codemode-changed';
const RUN_DIRECTIVE = 'bb-codemode-run';
const RUN_TAB_ID = 'codemode-run';
const RUN_ID_PATTERN = /^[A-Za-z0-9_-]{3,128}$/;
const MAX_PROGRESS_SEGMENTS = 16;
const MAX_DISPLAYED_LOG_LINES = 200;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseProviderIcon(value: unknown): ProviderRecord['icon'] {
  if (typeof value === 'string') return value;
  if (isRecord(value) && typeof value['glyph'] === 'string') {
    return { glyph: value['glyph'] };
  }
  return null;
}

function callListSignature(run: RunView): string {
  const parts: string[] = [];
  for (const c of run.calls) {
    parts.push(`${c.seq}:${c.status}:${c.finishedAt ?? ''}:${c.error ?? ''}:${c.threadId ?? ''}`);
  }
  return `${run.id}|${run.status}|${run.calls.length}|${parts.join(';')}`;
}

function pruneSeqs(
  prev: ReadonlySet<number>,
  disallowed: ReadonlySet<number>,
): ReadonlySet<number> {
  if (prev.size === 0 || disallowed.size === 0) return prev;
  let changed = false;
  for (const seq of prev) {
    if (disallowed.has(seq)) {
      changed = true;
      break;
    }
  }
  if (!changed) return prev;
  const next = new Set<number>();
  for (const seq of prev) {
    if (!disallowed.has(seq)) next.add(seq);
  }
  return next;
}

/* ------------------------------- formatting ------------------------------- */

function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return `${hours}h ${String(remMinutes).padStart(2, '0')}m`;
}

function formatCallDuration(ms: number, running: boolean): string {
  const clamped = Math.max(0, ms);
  if (!running && clamped < 1000) return `${Math.round(clamped)}ms`;
  if (!running && clamped < 10_000) return `${(clamped / 1000).toFixed(1)}s`;
  return formatElapsed(clamped);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function shortModelName(model: string): string {
  return model.replace(/^claude-/, '').replace(/-\d{8}$/, '');
}

function formatRunId(runId: string): string {
  if (runId.length <= 20) return runId;
  return `${runId.slice(0, 16)}…`;
}

function formatTimestamp(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  return sameDay
    ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function formatPrettyJson(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

function statusDisplayLabel(status: RunStatus): string {
  switch (status) {
    case 'running':
      return 'Running';
    case 'succeeded':
      return 'Completed';
    case 'failed':
      return 'Failed';
    case 'stopped':
      return 'Stopped';
    case 'interrupted':
      return 'Interrupted';
  }
}

function kindIconName(kind: CallKind): string {
  switch (kind) {
    case 'agent':
      return 'Bot';
    case 'session':
      return 'Terminal';
    case 'session_send':
      return 'MessageSquare';
    case 'llm':
      return 'Sparkles';
    case 'workspace':
      return 'FolderOpen';
    case 'mcp':
      return 'Plug';
  }
}

function kindLabel(kind: CallKind): string {
  switch (kind) {
    case 'agent':
      return 'Agent';
    case 'session':
      return 'Session';
    case 'session_send':
      return 'Session turn';
    case 'llm':
      return 'LLM synth';
    case 'workspace':
      return 'Workspace';
    case 'mcp':
      return 'MCP';
  }
}

/* ----------------------------- phase grouping ----------------------------- */

type PhaseState = 'done' | 'active' | 'failed' | 'unknown' | 'cancelled' | 'upcoming';

interface PhaseGroup {
  readonly key: string;
  readonly title: string | null;
  readonly calls: ReadonlyArray<CallView>;
  readonly state: PhaseState;
  readonly succeededCount: number;
}

function phaseStateFor(
  calls: ReadonlyArray<CallView>,
  isActivePhase: boolean,
  runStatus: RunStatus,
): PhaseState {
  const runSettled = runStatus !== 'running';
  if (calls.some(c => c.status === 'failed')) return 'failed';
  if (calls.some(c => c.status === 'unknown')) return 'unknown';
  if (!runSettled && (calls.some(c => c.status === 'running' || c.status === 'retrying') || isActivePhase)) {
    return 'active';
  }
  if (calls.some(c => c.status === 'cancelled')) return 'cancelled';
  if (calls.length > 0 && calls.every(c => c.status === 'succeeded')) return 'done';
  if (runSettled) {
    if (runStatus === 'succeeded') return calls.length === 0 ? 'done' : 'cancelled';
    if (runStatus === 'failed') return 'failed';
    if (runStatus === 'stopped' || runStatus === 'interrupted') return 'cancelled';
  }
  return 'upcoming';
}

function groupCallsByPhase(run: RunView): ReadonlyArray<PhaseGroup> {
  const sorted = [...run.calls].sort((a, b) => a.seq - b.seq);
  const order: Array<string | null> = [];
  const buckets = new Map<string | null, CallView[]>();

  for (const call of sorted) {
    const key = call.phase && call.phase.trim().length > 0 ? call.phase.trim() : null;
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
      order.push(key);
    }
    list.push(call);
  }

  if (run.phase && run.phase.trim().length > 0 && !buckets.has(run.phase.trim())) {
    const activeName = run.phase.trim();
    buckets.set(activeName, []);
    order.push(activeName);
  }

  const hasNamedPhase = order.some(key => key !== null);
  return order.map((key, idx) => {
    const calls = buckets.get(key) ?? [];
    const succeededCount = calls.filter(c => c.status === 'succeeded').length;
    const isActivePhase = key !== null && run.phase?.trim() === key;
    return {
      key: key ?? `__unphased_${idx}`,
      title: key ?? (hasNamedPhase ? 'Other' : null),
      calls,
      state: phaseStateFor(calls, isActivePhase, run.status),
      succeededCount,
    };
  });
}

function callToSegmentState(status: CallStatus, runSettled: boolean): PhaseState {
  if (status === 'failed') return 'failed';
  if (status === 'unknown') return 'unknown';
  if (status === 'cancelled') return 'cancelled';
  if (status === 'succeeded') return 'done';
  return runSettled ? 'cancelled' : 'active';
}

function progressSegmentsFor(
  run: RunView,
  groups: ReadonlyArray<PhaseGroup>,
): ReadonlyArray<{ key: string; state: PhaseState }> {
  const runSettled = run.status !== 'running';
  if (groups.length > 1 || (groups.length === 1 && groups[0]!.title !== null)) {
    return groups.map(group => ({ key: group.key, state: group.state }));
  }
  const calls = groups[0]?.calls ?? [];
  if (calls.length === 0) {
    const state: PhaseState =
      run.status === 'failed'
        ? 'failed'
        : run.status === 'running'
          ? 'active'
          : run.status === 'succeeded'
            ? 'done'
            : 'cancelled';
    return [{ key: 'run', state }];
  }
  if (calls.length <= MAX_PROGRESS_SEGMENTS) {
    return calls.map(call => ({ key: call.id, state: callToSegmentState(call.status, runSettled) }));
  }
  // Bucket large unphased call lists evenly so late calls are never dropped.
  const segments: Array<{ key: string; state: PhaseState }> = [];
  for (let i = 0; i < MAX_PROGRESS_SEGMENTS; i += 1) {
    const start = Math.floor((i * calls.length) / MAX_PROGRESS_SEGMENTS);
    const end = Math.floor(((i + 1) * calls.length) / MAX_PROGRESS_SEGMENTS);
    const slice = calls.slice(start, Math.max(start + 1, end));
    segments.push({ key: `bucket_${i}`, state: phaseStateFor(slice, false, run.status) });
  }
  return segments;
}

/* ---------------------------------- hooks --------------------------------- */

function useRun(runId: string) {
  const rpc = useRpc<typeof rpcContract>();
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;

  const [run, setRun] = useState<RunView | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);

  const load = useCallback(() => {
    const seq = ++latest.current;
    rpcRef.current.call('runView', { runId }).then(
      result => {
        if (seq !== latest.current) return;
        setRun(result.run);
        setError(null);
      },
      cause => {
        if (seq !== latest.current) return;
        setError(cause instanceof Error ? cause.message : String(cause));
      },
    );
  }, [runId]);

  useEffect(() => {
    setRun(undefined);
    setError(null);
    load();
    return () => {
      latest.current += 1;
    };
  }, [load]);

  const onRealtime = useCallback(
    (payload: unknown) => {
      if (isRecord(payload) && typeof payload['runId'] === 'string' && payload['runId'] !== runId) {
        return;
      }
      load();
    },
    [load, runId],
  );

  useRealtime(RUN_CHANGED_CHANNEL, onRealtime);

  return { run, error, rpcRef, reload: load };
}

interface JournalState {
  readonly entriesBySeq: ReadonlyMap<number, JournalEntryRecord>;
  readonly loading: boolean;
  readonly error: string | null;
  readonly reload: () => void;
}

function indexJournalEntries(
  entries: ReadonlyArray<JournalEntryRecord>,
): ReadonlyMap<number, JournalEntryRecord> {
  const map = new Map<number, JournalEntryRecord>();
  for (const entry of entries) map.set(entry.seq, entry);
  return map;
}

function useRunJournal(
  runId: string | null,
  rpcRef: { current: ReturnType<typeof useRpc<typeof rpcContract>> },
  enabled: boolean,
  refreshKey: string,
): JournalState {
  const [entriesBySeq, setEntriesBySeq] = useState<ReadonlyMap<number, JournalEntryRecord>>(
    () => new Map(),
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const lastLoadedKeyRef = useRef<string | null>(null);
  const refreshKeyRef = useRef(refreshKey);
  refreshKeyRef.current = refreshKey;

  const load = useCallback(() => {
    if (!runId) return;
    const seq = ++latest.current;
    const targetKey = refreshKeyRef.current;
    setLoading(true);
    rpcRef.current.call('runJournal', { runId }).then(
      result => {
        if (seq !== latest.current) return;
        lastLoadedKeyRef.current = targetKey;
        setEntriesBySeq(indexJournalEntries(result.entries));
        setError(null);
        setLoading(false);
      },
      cause => {
        if (seq !== latest.current) return;
        lastLoadedKeyRef.current = null;
        setError(cause instanceof Error ? cause.message : String(cause));
        setLoading(false);
      },
    );
  }, [runId, rpcRef]);

  useEffect(() => {
    latest.current += 1;
    lastLoadedKeyRef.current = null;
    setEntriesBySeq(new Map());
    setError(null);
    setLoading(false);
  }, [runId]);

  useEffect(() => {
    if (!enabled || !runId) return;
    if (lastLoadedKeyRef.current === refreshKey) return;
    load();
  }, [enabled, runId, refreshKey, load]);

  return { entriesBySeq, loading, error, reload: load };
}

function toggleSeqInSet(prev: ReadonlySet<number>, seq: number): ReadonlySet<number> {
  const next = new Set(prev);
  if (next.has(seq)) next.delete(seq);
  else next.add(seq);
  return next;
}

async function fetchActiveRunView(
  rpc: ReturnType<typeof useRpc<typeof rpcContract>>,
  runId: string,
): Promise<RunView | null> {
  try {
    const view = await rpc.call('runView', { runId });
    return view.run;
  } catch {
    return null;
  }
}

function mergeActiveRuns(
  prev: ReadonlyArray<RunView>,
  summaries: ReadonlyArray<RunSummary>,
  loaded: ReadonlyArray<RunView | null>,
): RunView[] {
  const prevById = new Map<string, RunView>();
  for (const r of prev) prevById.set(r.id, r);
  const next: RunView[] = [];
  for (let i = 0; i < summaries.length; i += 1) {
    const candidate = loaded[i] ?? prevById.get(summaries[i]!.id) ?? null;
    if (candidate !== null && candidate.status === 'running') {
      next.push(candidate);
    }
  }
  return next;
}

function useActiveThreadRuns(threadId: string | null) {
  const rpc = useRpc<typeof rpcContract>();
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;

  const [runs, setRuns] = useState<ReadonlyArray<RunView>>([]);
  const latest = useRef(0);

  const load = useCallback(() => {
    if (!threadId) {
      setRuns([]);
      return;
    }
    const seq = ++latest.current;
    const currentRpc = rpcRef.current;
    currentRpc.call('threadRuns', { threadId }).then(
      async result => {
        if (seq !== latest.current) return;
        const activeSummaries = result.runs.filter((r: RunSummary) => r.status === 'running');
        if (activeSummaries.length === 0) {
          setRuns([]);
          return;
        }
        const loaded = await Promise.all(
          activeSummaries.map(s => fetchActiveRunView(currentRpc, s.id)),
        );
        if (seq !== latest.current) return;
        setRuns(prev => mergeActiveRuns(prev, activeSummaries, loaded));
      },
      () => {
        // Keep last known runs for the same thread on transient refresh failure.
      },
    );
  }, [threadId]);

  useEffect(() => {
    setRuns([]);
    load();
    return () => {
      latest.current += 1;
    };
  }, [load]);

  const onRealtime = useCallback(
    (payload: unknown) => {
      if (
        isRecord(payload) &&
        typeof payload['threadId'] === 'string' &&
        payload['threadId'] !== threadId
      ) {
        return;
      }
      load();
    },
    [load, threadId],
  );

  useRealtime(RUN_CHANGED_CHANNEL, onRealtime);

  return { runs, rpcRef, reload: load };
}

function removeIdFromSet(prev: ReadonlySet<string>, id: string): ReadonlySet<string> {
  if (!prev.has(id)) return prev;
  const next = new Set(prev);
  next.delete(id);
  return next;
}

function addIdToSet(prev: ReadonlySet<string>, id: string): ReadonlySet<string> {
  if (prev.has(id)) return prev;
  const next = new Set(prev);
  next.add(id);
  return next;
}

function useStopRun(
  rpcRef: { current: ReturnType<typeof useRpc<typeof rpcContract>> },
  reload: () => void,
  scopeKey: string | null,
) {
  const [stoppingIds, setStoppingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [stopError, setStopError] = useState<string | null>(null);
  const [stopNotice, setStopNotice] = useState<{ runId: string; message: string } | null>(null);
  const inFlightRef = useRef<Set<string>>(new Set());
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  const scopeGenRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    scopeGenRef.current += 1;
    inFlightRef.current = new Set();
    setStoppingIds(new Set());
    setStopError(null);
    setStopNotice(null);
  }, [scopeKey]);

  const stop = useCallback(
    (runId: string) => {
      if (inFlightRef.current.has(runId)) return;
      const gen = scopeGenRef.current;
      inFlightRef.current.add(runId);
      setStoppingIds(prev => addIdToSet(prev, runId));
      setStopError(null);
      setStopNotice(prev => (prev?.runId === runId ? null : prev));
      rpcRef.current.call('stopRun', { runId }).then(
        result => {
          if (!mountedRef.current || gen !== scopeGenRef.current) return;
          inFlightRef.current.delete(runId);
          setStoppingIds(prev => removeIdFromSet(prev, runId));
          if (!result.stopped) {
            setStopNotice({
              runId,
              message: 'Run was not active on the server; status refreshed.',
            });
          }
          reloadRef.current();
        },
        cause => {
          if (!mountedRef.current || gen !== scopeGenRef.current) return;
          inFlightRef.current.delete(runId);
          setStoppingIds(prev => removeIdFromSet(prev, runId));
          setStopError(cause instanceof Error ? cause.message : String(cause));
        },
      );
    },
    [rpcRef],
  );

  return { stoppingIds, stopError, stopNotice, stop };
}

function useLiveClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function usePhaseLock(active: boolean, lockKey?: string) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!active) return;
    const frame = requestAnimationFrame(() => {
      for (const animation of ref.current?.getAnimations({ subtree: true }) ?? []) {
        animation.startTime = 0;
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [active, lockKey]);
  return ref;
}

function useProviderMap() {
  const { providers } = useProviders();
  return useMemo(() => {
    const map = new Map<string, ProviderRecord>();
    for (const p of providers) {
      map.set(p.id, {
        id: p.id,
        logoUrl: 'logoUrl' in p && typeof p.logoUrl === 'string' ? p.logoUrl : null,
        icon: 'icon' in p ? parseProviderIcon(p.icon) : null,
      });
    }
    return map;
  }, [providers]);
}

function useCopyState() {
  const [copyState, setCopyState] = useState<{ key: string; status: 'copied' | 'failed' } | null>(
    null,
  );
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  const copy = useCallback(async (key: string, text: string) => {
    let ok = false;
    try {
      const result = await copyToClipboard({ text });
      ok = result !== false;
    } catch {
      ok = false;
    }
    if (!ok && typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        ok = true;
      } catch {
        ok = false;
      }
    }
    if (!mountedRef.current) return;
    setCopyState({ key, status: ok ? 'copied' : 'failed' });
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      if (mountedRef.current) setCopyState(null);
    }, 1800);
  }, []);

  return { copyState, copy };
}

/* ------------------------------- primitives ------------------------------- */

interface ProviderRecord {
  id: string;
  logoUrl?: string | null;
  icon?: { glyph: string } | string | null;
}

type DotState = RunStatus | CallStatus;

function StatusGlyph({ state }: { state: DotState }) {
  const pulsing = state === 'running' || state === 'retrying';
  const ref = usePhaseLock(pulsing);

  if (state === 'succeeded') {
    return (
      <span className="cm-glyph" data-state="succeeded" aria-hidden="true">
        <Icon name="Check" />
      </span>
    );
  }
  if (state === 'failed') {
    return (
      <span className="cm-glyph" data-state="failed" aria-hidden="true">
        <Icon name="X" />
      </span>
    );
  }
  if (state === 'unknown') {
    return (
      <span className="cm-glyph" data-state="warning" aria-hidden="true">
        <Icon name="AlertTriangle" />
      </span>
    );
  }
  if (state === 'stopped' || state === 'cancelled') {
    return (
      <span className="cm-glyph" data-state="muted" aria-hidden="true">
        <Icon name="Pause" />
      </span>
    );
  }
  return (
    <span ref={ref} className="cm-dot" data-state={state} aria-hidden="true">
      {pulsing && <span className="cm-dot-ring" />}
      <span className="cm-dot-core" />
    </span>
  );
}

function PhaseGlyph({ state }: { state: PhaseState }) {
  const pulsing = state === 'active';
  const ref = usePhaseLock(pulsing);
  if (state === 'done') {
    return (
      <span className="cm-glyph" data-state="succeeded" aria-hidden="true">
        <Icon name="Check" />
      </span>
    );
  }
  if (state === 'failed') {
    return (
      <span className="cm-glyph" data-state="failed" aria-hidden="true">
        <Icon name="X" />
      </span>
    );
  }
  if (state === 'unknown') {
    return (
      <span className="cm-glyph" data-state="warning" aria-hidden="true">
        <Icon name="AlertTriangle" />
      </span>
    );
  }
  if (state === 'cancelled') {
    return (
      <span className="cm-glyph" data-state="muted" aria-hidden="true">
        <Icon name="Pause" />
      </span>
    );
  }
  if (state === 'active') {
    return (
      <span ref={ref} className="cm-dot" data-state="running" aria-hidden="true">
        <span className="cm-dot-ring" />
        <span className="cm-dot-core" />
      </span>
    );
  }
  return (
    <span className="cm-glyph" data-state="muted" aria-hidden="true">
      <Icon name="Circle" />
    </span>
  );
}

function SegmentedProgressBar({
  segments,
  compact = false,
}: {
  segments: ReadonlyArray<{ key: string; state: PhaseState }>;
  compact?: boolean;
}) {
  const activeKey = segments
    .filter(s => s.state === 'active')
    .map(s => s.key)
    .join(',');
  const ref = usePhaseLock(activeKey.length > 0, activeKey);
  if (segments.length === 0) return null;
  return (
    <span
      ref={ref}
      className={compact ? 'cm-seg-bar cm-seg-bar-compact' : 'cm-seg-bar'}
      role="presentation"
      aria-hidden="true"
    >
      {segments.map(seg => (
        <span key={seg.key} className="cm-seg" data-state={seg.state} />
      ))}
    </span>
  );
}

function ScrollFadeContainer({
  children,
  maxHeight,
}: {
  children: ReactNode;
  maxHeight?: number;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const [fades, setFades] = useState({ above: false, below: false });

  const updateFades = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const above = el.scrollTop > 2;
    const below = el.scrollTop + el.clientHeight < el.scrollHeight - 2;
    setFades(prev => (prev.above === above && prev.below === below ? prev : { above, below }));
  }, []);

  useEffect(() => {
    updateFades();
    const outer = scrollRef.current;
    const inner = innerRef.current;
    if (!outer || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(updateFades);
    ro.observe(outer);
    if (inner) ro.observe(inner);
    return () => ro.disconnect();
  }, [updateFades]);

  return (
    <div className="cm-scroll-wrap">
      <div
        ref={scrollRef}
        className="cm-scroll-area"
        style={maxHeight !== undefined ? { maxHeight } : undefined}
        onScroll={updateFades}
      >
        <div ref={innerRef} className="cm-scroll-inner">
          {children}
        </div>
      </div>
      {fades.above && <div className="cm-scroll-fade cm-scroll-fade-top" aria-hidden="true" />}
      {fades.below && <div className="cm-scroll-fade cm-scroll-fade-bottom" aria-hidden="true" />}
    </div>
  );
}

/* ------------------------------- call rows -------------------------------- */

function CallRuntimeMeta({
  call,
  providerRecord,
}: {
  call: CallView;
  providerRecord: ProviderRecord | null;
}) {
  const modelLabel = call.model ? shortModelName(call.model) : call.providerId;
  const parts = [modelLabel, call.reasoningLevel].filter((p): p is string => Boolean(p));
  const hasRuntime = Boolean(call.providerId || parts.length > 0);
  const hasMeta =
    hasRuntime ||
    call.worktreeBranch !== null ||
    call.clampedFull ||
    call.breakerTripped ||
    call.status === 'unknown';

  if (!hasMeta) return null;

  const runtimeTitle = [call.providerId, call.model, call.reasoningLevel].filter(Boolean).join(' · ');

  return (
    <div className="cm-call-sub">
      {hasRuntime && (
        <span className="cm-meta-inline" title={runtimeTitle}>
          {call.providerId && (
            <ProviderIcon
              providerKind="agent"
              provider={providerRecord ?? { id: call.providerId }}
              fallback="Bot"
              className="cm-runtime-icon"
              aria-hidden
            />
          )}
          <span className="cm-meta-trunc">{parts.join(' · ')}</span>
        </span>
      )}
      {call.worktreeBranch && (
        <span
          className="cm-meta-inline cm-mono"
          title={`Isolated worktree branch: ${call.worktreeBranch}`}
        >
          <Icon name="GitBranch" className="cm-meta-icon" aria-hidden />
          <span className="cm-meta-trunc">{call.worktreeBranch}</span>
        </span>
      )}
      {call.clampedFull && (
        <span
          className="cm-meta-tag"
          data-tone="warning"
          title="Provider lacks sandboxed auto mode; permission clamped to full"
        >
          permission: full
        </span>
      )}
      {call.status === 'unknown' && (
        <span
          className="cm-meta-tag"
          data-tone="warning"
          title="Interrupted mutation with unknown outcome; blocks safe resume"
        >
          unknown outcome
        </span>
      )}
      {call.breakerTripped && (
        <span
          className="cm-meta-tag"
          data-tone="danger"
          title="Provider/model circuit breaker tripped due to rate limiting"
        >
          breaker tripped
        </span>
      )}
    </div>
  );
}

function tryParseRecord(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function formatDetailText(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'string') return parsed;
    return JSON.stringify(parsed, null, 2);
  } catch {
    return raw;
  }
}

function formatInputRecord(input: Record<string, unknown>): string {
  if (input['_truncated'] === true && typeof input['preview'] === 'string') {
    const bytes = typeof input['bytes'] === 'number' ? ` (${formatBytes(input['bytes'])})` : '';
    return `${input['preview']}\n… truncated${bytes}`;
  }
  return JSON.stringify(input, null, 2);
}

interface CallInspectorContext {
  readonly expandedSeqs: ReadonlySet<number>;
  readonly journal: JournalState;
  readonly copyState: { key: string; status: 'copied' | 'failed' } | null;
  readonly onCopy: (key: string, text: string) => void;
  readonly onToggleCall: (seq: number) => void;
}

function DetailSnippet({
  title,
  text,
  copyKey,
  tone,
  copyState,
  onCopy,
}: {
  title: string;
  text: string;
  copyKey: string;
  tone?: 'danger';
  copyState: { key: string; status: 'copied' | 'failed' } | null;
  onCopy: (key: string, text: string) => void;
}) {
  const state = copyState?.key === copyKey ? copyState.status : null;
  return (
    <div className="cm-detail-block">
      <div className="cm-detail-head">
        <span className="cm-detail-label" data-tone={tone}>
          {title}
        </span>
        <button type="button" className="cm-detail-copy" onClick={() => onCopy(copyKey, text)}>
          <Icon name={state === 'copied' ? 'Check' : state === 'failed' ? 'X' : 'Copy'} aria-hidden />
          {state === 'copied' ? 'Copied' : state === 'failed' ? 'Failed' : 'Copy'}
        </button>
      </div>
      <pre className="cm-detail-pre">{text}</pre>
    </div>
  );
}

function ExecDetailBody({
  call,
  input,
  result,
  copyState,
  onCopy,
}: {
  call: CallView;
  input: Record<string, unknown> | null;
  result: Record<string, unknown> | null;
  copyState: { key: string; status: 'copied' | 'failed' } | null;
  onCopy: (key: string, text: string) => void;
}) {
  const cmd = typeof input?.['cmd'] === 'string' ? input['cmd'] : null;
  const opts = isRecord(input?.['opts']) ? input['opts'] : null;
  const cwd = typeof opts?.['cwd'] === 'string' ? opts['cwd'] : null;
  const exitCode = typeof result?.['exitCode'] === 'number' ? result['exitCode'] : null;
  const timedOut = result?.['timedOut'] === true;
  const truncated = result?.['truncated'] === true;
  const stdout = typeof result?.['stdout'] === 'string' ? result['stdout'] : '';
  const stderr = typeof result?.['stderr'] === 'string' ? result['stderr'] : '';
  const hasOutput = stdout.trim().length > 0 || stderr.trim().length > 0;

  return (
    <>
      {(cwd !== null || exitCode !== null || timedOut || truncated) && (
        <div className="cm-detail-meta">
          {cwd !== null && (
            <span className="cm-detail-pill cm-mono" title={cwd}>
              cwd: {cwd}
            </span>
          )}
          {exitCode !== null && (
            <span className="cm-detail-pill" data-tone={exitCode === 0 ? 'succeeded' : 'danger'}>
              exit {exitCode}
            </span>
          )}
          {timedOut && (
            <span className="cm-detail-pill" data-tone="warning">
              timed out
            </span>
          )}
          {truncated && <span className="cm-detail-pill">truncated</span>}
        </div>
      )}
      {cmd !== null && (
        <DetailSnippet
          title="Command"
          text={`$ ${cmd}`}
          copyKey={`cmd:${call.id}`}
          copyState={copyState}
          onCopy={onCopy}
        />
      )}
      {stdout.trim().length > 0 && (
        <DetailSnippet
          title="stdout"
          text={stdout}
          copyKey={`stdout:${call.id}`}
          copyState={copyState}
          onCopy={onCopy}
        />
      )}
      {stderr.trim().length > 0 && (
        <DetailSnippet
          title="stderr"
          text={stderr}
          copyKey={`stderr:${call.id}`}
          tone="danger"
          copyState={copyState}
          onCopy={onCopy}
        />
      )}
      {result === null && (call.status === 'running' || call.status === 'retrying') && (
        <p className="cm-detail-note">Command running…</p>
      )}
      {result !== null && !hasOutput && <p className="cm-detail-note">No stdout or stderr output.</p>}
    </>
  );
}

function CallDetailDrawer({
  call,
  inspector,
}: {
  call: CallView;
  inspector: CallInspectorContext;
}) {
  const { journal, copyState, onCopy } = inspector;
  const entry = journal.entriesBySeq.get(call.seq);

  if (journal.loading && !entry) {
    return <p className="cm-detail-note">Loading call details…</p>;
  }
  if (journal.error && !entry) {
    return (
      <div className="cm-detail-err">
        <span>Could not load details: {journal.error}</span>
        <button type="button" className="cm-detail-copy" onClick={journal.reload}>
          Retry
        </button>
      </div>
    );
  }
  if (!entry) {
    return <p className="cm-detail-note">No recorded details for this call.</p>;
  }

  const parsedInput = tryParseRecord(entry.inputJson);
  const parsedResult = tryParseRecord(entry.resultJson);
  const isExec =
    parsedInput?.['op'] === 'exec' ||
    (parsedResult !== null && 'stdout' in parsedResult && 'exitCode' in parsedResult);

  if (isExec) {
    return (
      <ExecDetailBody
        call={call}
        input={parsedInput}
        result={parsedResult}
        copyState={copyState}
        onCopy={onCopy}
      />
    );
  }

  const inputText =
    parsedInput !== null
      ? call.kind === 'llm' && typeof parsedInput['prompt'] === 'string'
        ? parsedInput['prompt']
        : formatInputRecord(parsedInput)
      : entry.inputJson
        ? formatDetailText(entry.inputJson)
        : null;
  const outputText = entry.resultJson ? formatDetailText(entry.resultJson) : null;

  return (
    <>
      {inputText !== null && (
        <DetailSnippet
          title={call.kind === 'llm' ? 'Prompt' : 'Input'}
          text={inputText}
          copyKey={`in:${call.id}`}
          copyState={copyState}
          onCopy={onCopy}
        />
      )}
      {outputText !== null && (
        <DetailSnippet
          title="Output"
          text={outputText}
          copyKey={`out:${call.id}`}
          copyState={copyState}
          onCopy={onCopy}
        />
      )}
      {outputText === null && (call.status === 'running' || call.status === 'retrying') && (
        <p className="cm-detail-note">Waiting for output…</p>
      )}
      {inputText === null && outputText === null && (
        <p className="cm-detail-note">No recorded input or output for this call.</p>
      )}
    </>
  );
}

function CallRow({
  call,
  now,
  runSettled,
  runEndFallback,
  providerRecord,
  onOpenThread,
  inspector,
}: {
  call: CallView;
  now: number;
  runSettled: boolean;
  runEndFallback: number;
  providerRecord: ProviderRecord | null;
  onOpenThread: (threadId: string) => void;
  inspector: CallInspectorContext;
}) {
  const detailId = useId();
  const active = !runSettled && (call.status === 'running' || call.status === 'retrying');
  const endMs = call.finishedAt ?? (runSettled ? runEndFallback : now);
  const durationMs = endMs - call.startedAt;
  const durationText = formatCallDuration(durationMs, active);
  const detailOpen = !call.threadId && inspector.expandedSeqs.has(call.seq);
  const accessibleSummary = [
    kindLabel(call.kind),
    call.label,
    call.status,
    call.cached ? 'cached' : null,
    durationText,
    call.threadId ? 'open worker thread' : detailOpen ? 'hide details' : 'inspect details',
  ]
    .filter(Boolean)
    .join(', ');

  const mainContent = (
    <>
      <StatusGlyph state={call.status} />
      <span className="cm-kind-wrap" title={kindLabel(call.kind)} aria-hidden="true">
        <Icon name={kindIconName(call.kind)} fallback="Code2" className="cm-kind-icon" />
      </span>
      <span className="cm-call-label" title={call.label}>
        {call.label}
      </span>
      <span className="cm-call-right">
        {call.cached === true && (
          <span className="cm-meta-tag" data-tone="cached" title="Replayed from cached journal result">
            cached
          </span>
        )}
        <span className="cm-call-duration" title={`Status: ${call.status}`}>
          {durationText}
        </span>
        {call.threadId ? (
          <Icon name="ArrowUpRight" className="cm-call-jump-icon" aria-hidden />
        ) : (
          <Icon
            name="ChevronDown"
            className={detailOpen ? 'cm-call-chevron cm-chevron-open' : 'cm-call-chevron'}
            aria-hidden
          />
        )}
      </span>
    </>
  );

  return (
    <li
      className="cm-call"
      data-kind={call.kind}
      data-status={call.status}
      data-cached={call.cached === true ? 'true' : undefined}
    >
      {call.threadId ? (
        <button
          type="button"
          className="cm-call-main cm-call-clickable"
          aria-label={accessibleSummary}
          onClick={() => onOpenThread(call.threadId!)}
          title={`Open worker thread ${call.threadId}`}
        >
          {mainContent}
        </button>
      ) : (
        <button
          type="button"
          className="cm-call-main cm-call-clickable"
          aria-label={accessibleSummary}
          aria-expanded={detailOpen}
          aria-controls={detailOpen ? detailId : undefined}
          onClick={() => inspector.onToggleCall(call.seq)}
          title={detailOpen ? 'Hide call details' : 'Inspect call input and output'}
        >
          {mainContent}
        </button>
      )}
      <CallRuntimeMeta call={call} providerRecord={providerRecord} />
      {call.error && <p className="cm-call-error">{call.error}</p>}
      {detailOpen && (
        <div id={detailId} className="cm-call-detail">
          <CallDetailDrawer call={call} inspector={inspector} />
        </div>
      )}
    </li>
  );
}

function PhaseSection({
  group,
  now,
  runSettled,
  runEndFallback,
  providerMap,
  onOpenThread,
  inspector,
  defaultOpen,
}: {
  group: PhaseGroup;
  now: number;
  runSettled: boolean;
  runEndFallback: number;
  providerMap: Map<string, ProviderRecord>;
  onOpenThread: (threadId: string) => void;
  inspector: CallInspectorContext;
  defaultOpen: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const bodyId = useId();

  useEffect(() => {
    if (group.state === 'active' || group.state === 'failed' || group.state === 'unknown') {
      setOpen(true);
    }
  }, [group.state]);

  if (group.title === null) {
    return (
      <ol className="cm-call-list">
        {group.calls.map(call => (
          <CallRow
            key={call.id}
            call={call}
            now={now}
            runSettled={runSettled}
            runEndFallback={runEndFallback}
            providerRecord={call.providerId ? (providerMap.get(call.providerId) ?? null) : null}
            onOpenThread={onOpenThread}
            inspector={inspector}
          />
        ))}
      </ol>
    );
  }

  if (group.calls.length === 0) {
    return (
      <div className="cm-phase-group" data-state={group.state}>
        <div className="cm-phase-static">
          <PhaseGlyph state={group.state} />
          <span className="cm-phase-title">{group.title}</span>
          <span className="cm-sr-only">, {group.state}</span>
        </div>
      </div>
    );
  }

  return (
    <div className="cm-phase-group" data-state={group.state}>
      <button
        type="button"
        className="cm-phase-toggle"
        aria-expanded={open}
        aria-controls={bodyId}
        aria-label={`Phase ${group.title}, ${group.state}, ${group.succeededCount} of ${group.calls.length} succeeded`}
        onClick={() => setOpen(v => !v)}
      >
        <PhaseGlyph state={group.state} />
        <span className="cm-phase-title">{group.title}</span>
        <span className="cm-phase-count">
          {group.succeededCount}/{group.calls.length}
        </span>
        <Icon
          name="ChevronDown"
          className={open ? 'cm-chevron cm-chevron-open' : 'cm-chevron'}
          aria-hidden
        />
      </button>
      <div
        id={bodyId}
        className="cm-collapse"
        data-open={open ? 'true' : 'false'}
        aria-hidden={!open}
        inert={!open}
      >
        <div className="cm-collapse-inner">
          <ol className="cm-call-list cm-call-list-indented">
            {group.calls.map(call => (
              <CallRow
                key={call.id}
                call={call}
                now={now}
                runSettled={runSettled}
                runEndFallback={runEndFallback}
                providerRecord={call.providerId ? (providerMap.get(call.providerId) ?? null) : null}
                onOpenThread={onOpenThread}
                inspector={inspector}
              />
            ))}
          </ol>
        </div>
      </div>
    </div>
  );
}

function PhaseCallTree({
  run,
  groups,
  now,
  providerMap,
  onOpenThread,
  maxHeight,
}: {
  run: RunView;
  groups: ReadonlyArray<PhaseGroup>;
  now: number;
  providerMap: Map<string, ProviderRecord>;
  onOpenThread: (threadId: string) => void;
  maxHeight?: number;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;
  const [expandedSeqs, setExpandedSeqs] = useState<ReadonlySet<number>>(() => new Set());
  const { copyState, copy } = useCopyState();
  const threadBoundSeqs = useMemo(() => {
    const seqs = new Set<number>();
    for (const c of run.calls) {
      if (c.threadId) seqs.add(c.seq);
    }
    return seqs;
  }, [run.calls]);
  const callSignature = useMemo(() => callListSignature(run), [run]);
  const hasInlineExpanded = useMemo(() => {
    for (const seq of expandedSeqs) {
      if (!threadBoundSeqs.has(seq)) return true;
    }
    return false;
  }, [expandedSeqs, threadBoundSeqs]);
  const journal = useRunJournal(run.id, rpcRef, hasInlineExpanded, callSignature);

  useEffect(() => {
    setExpandedSeqs(new Set());
  }, [run.id]);

  useEffect(() => {
    setExpandedSeqs(prev => pruneSeqs(prev, threadBoundSeqs));
  }, [threadBoundSeqs]);

  const onToggleCall = useCallback((seq: number) => {
    setExpandedSeqs(prev => toggleSeqInSet(prev, seq));
  }, []);

  const inspector = useMemo<CallInspectorContext>(
    () => ({
      expandedSeqs,
      journal,
      copyState,
      onCopy: copy,
      onToggleCall,
    }),
    [expandedSeqs, journal, copyState, copy, onToggleCall],
  );

  if (groups.length === 0) {
    return (
      <p className="cm-empty-calls">
        {run.status === 'running' ? 'Running script…' : 'No tool or agent calls recorded.'}
      </p>
    );
  }

  const runSettled = run.status !== 'running';
  const runEndFallback = run.finishedAt ?? run.updatedAt;

  const content = (
    <div className="cm-tree">
      {groups.map(group => (
        <PhaseSection
          key={group.key}
          group={group}
          now={now}
          runSettled={runSettled}
          runEndFallback={runEndFallback}
          providerMap={providerMap}
          onOpenThread={onOpenThread}
          inspector={inspector}
          defaultOpen
        />
      ))}
    </div>
  );

  return maxHeight !== undefined ? (
    <ScrollFadeContainer maxHeight={maxHeight}>{content}</ScrollFadeContainer>
  ) : (
    content
  );
}

/* ----------------------------- result & logs ------------------------------ */

const PREVIEW_LINE_LIMIT = 10;

function BoundedLogsBlock({ logs }: { logs: ReadonlyArray<string> }) {
  const truncatedCount = Math.max(0, logs.length - MAX_DISPLAYED_LOG_LINES);
  const text = useMemo(
    () => (truncatedCount > 0 ? logs.slice(-MAX_DISPLAYED_LOG_LINES).join('\n') : logs.join('\n')),
    [logs, truncatedCount],
  );
  return (
    <>
      {truncatedCount > 0 && (
        <p className="cm-detail-note">
          Showing last {MAX_DISPLAYED_LOG_LINES} of {logs.length} lines ({truncatedCount} earlier
          lines omitted).
        </p>
      )}
      <pre className="cm-code-block">{text}</pre>
    </>
  );
}

function ResultPreviewBlock({
  run,
  heading = 'Result',
  copyState,
  onCopy,
}: {
  run: RunView;
  heading?: string;
  copyState: { key: string; status: 'copied' | 'failed' } | null;
  onCopy: (key: string, text: string) => void;
}) {
  const [expandedJson, setExpandedJson] = useState(false);
  const pretty = useMemo(
    () => (run.resultJson ? formatPrettyJson(run.resultJson) : null),
    [run.resultJson],
  );
  const lines = useMemo(() => (pretty ? pretty.split('\n') : []), [pretty]);
  const lineCount = lines.length;

  if (pretty !== null) {
    const key = `res:${run.id}`;
    const state = copyState?.key === key ? copyState.status : null;
    const isLong = lineCount > PREVIEW_LINE_LIMIT || pretty.length > 600;
    const shownText =
      !expandedJson && lineCount > PREVIEW_LINE_LIMIT
        ? lines.slice(0, PREVIEW_LINE_LIMIT).join('\n')
        : pretty;
    return (
      <div className="cm-drawer-block">
        <div className="cm-drawer-head">
          <span className="cm-drawer-title">
            {heading}
            {run.returnBytes !== null ? ` · ${formatBytes(run.returnBytes)}` : ''}
          </span>
          <div className="cm-drawer-actions">
            {isLong && (
              <button
                type="button"
                className="cm-ghost-btn"
                aria-expanded={expandedJson}
                onClick={() => setExpandedJson(v => !v)}
              >
                {expandedJson ? 'Collapse' : `Expand (${lineCount} lines)`}
              </button>
            )}
            <button type="button" className="cm-ghost-btn" onClick={() => onCopy(key, pretty)}>
              <Icon name={state === 'copied' ? 'Check' : state === 'failed' ? 'X' : 'Copy'} aria-hidden />
              {state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : 'Copy'}
            </button>
          </div>
        </div>
        <div className="cm-code-block-wrap">
          <pre
            className={
              expandedJson
                ? 'cm-code-block cm-code-expanded'
                : isLong
                  ? 'cm-code-block cm-code-collapsed'
                  : 'cm-code-block'
            }
          >
            {shownText}
          </pre>
          {isLong && !expandedJson && <div className="cm-code-fade" aria-hidden="true" />}
        </div>
      </div>
    );
  }

  if (run.spilledPath) {
    const key = `spill:${run.id}`;
    const state = copyState?.key === key ? copyState.status : null;
    return (
      <div className="cm-drawer-block">
        <div className="cm-drawer-head">
          <span className="cm-drawer-title">
            {heading}
            {run.returnBytes !== null ? ` · spilled ${formatBytes(run.returnBytes)}` : ' · spilled'}
          </span>
          <button
            type="button"
            className="cm-ghost-btn"
            onClick={() => onCopy(key, run.spilledPath!)}
          >
            <Icon name={state === 'copied' ? 'Check' : state === 'failed' ? 'X' : 'Copy'} aria-hidden />
            {state === 'copied' ? 'Copied path' : state === 'failed' ? 'Copy failed' : 'Copy path'}
          </button>
        </div>
        <code className="cm-spill-path">{run.spilledPath}</code>
      </div>
    );
  }

  return null;
}

/* ---------------------------- inline run card ----------------------------- */

function LoadedRunCard({ runId }: { runId: string }) {
  const { run, error, rpcRef, reload } = useRun(runId);
  const { stoppingIds, stopError, stopNotice, stop } = useStopRun(rpcRef, reload, runId);
  const navigate = useBbNavigate();
  const panel = useAppPanel();
  const providerMap = useProviderMap();
  const { copyState, copy } = useCopyState();

  const [expanded, setExpanded] = useState(true);
  const [activeDrawer, setActiveDrawer] = useState<'none' | 'result' | 'logs'>('none');
  const bodyId = useId();
  const headingId = useId();
  const resultDrawerId = useId();
  const logsDrawerId = useId();

  const isRunning = run?.status === 'running';
  const now = useLiveClock(isRunning);

  const groups = useMemo(() => (run ? groupCallsByPhase(run) : []), [run]);
  const segments = useMemo(() => (run ? progressSegmentsFor(run, groups) : []), [run, groups]);

  const handleOpenPanel = useCallback(() => {
    if (!run) return;
    panel.openTab({
      tab: { id: RUN_TAB_ID, context: { kind: 'thread' }, availability: 'action' },
      title: run.label,
      params: { runId: run.id },
    });
  }, [panel, run]);

  const handleOpenThread = useCallback(
    (threadId: string) => {
      navigate.toThread(threadId);
    },
    [navigate],
  );

  if (run === undefined && error) {
    return (
      <section className="cm-card" aria-label="Code Mode run">
        <div className="cm-note-row" role="alert">
          <p className="cm-note" data-tone="error">
            Could not load Code Mode run: {error}
          </p>
          <button type="button" className="cm-ghost-btn" onClick={reload}>
            Retry
          </button>
        </div>
      </section>
    );
  }

  if (run === undefined) {
    return (
      <section className="cm-card cm-skeleton-card" aria-label="Code Mode run" aria-busy="true">
        <div className="cm-skel-line cm-skel-w1" />
        <div className="cm-skel-line cm-skel-w2" />
      </section>
    );
  }

  if (run === null) {
    return (
      <section className="cm-card" aria-label="Code Mode run">
        <p className="cm-note">Code Mode run {runId} was not found.</p>
      </section>
    );
  }

  const succeededCalls = run.calls.filter(c => c.status === 'succeeded').length;
  const elapsedMs = (run.finishedAt ?? (isRunning ? now : run.updatedAt)) - run.startedAt;
  const bannerError = run.error ?? (isRunning ? stopError : null);
  const visibleStopNotice = isRunning && stopNotice?.runId === run.id ? stopNotice.message : null;
  const hasResult = Boolean(run.resultJson || run.spilledPath);
  const stopping = stoppingIds.has(run.id);

  return (
    <section className="cm-card" data-status={run.status} aria-label={`Code Mode: ${run.label}`}>
      <div className="cm-card-top">
        <button
          type="button"
          id={headingId}
          className="cm-card-head-btn"
          aria-expanded={expanded}
          aria-controls={bodyId}
          onClick={() => setExpanded(v => !v)}
        >
          <span className="cm-head-row-primary">
            <Icon name="Code2" className="cm-brand-icon" data-status={run.status} aria-hidden />
            <span className="cm-title" title={run.label}>
              {run.label}
            </span>
          </span>
          <span className="cm-head-row-meta">
            <span className="cm-head-stats">
              {run.calls.length > 0 && (
                <span>
                  {isRunning ? `${succeededCalls}/${run.calls.length}` : `${run.calls.length}`}{' '}
                  {run.calls.length === 1 ? 'call' : 'calls'}
                </span>
              )}
              <span>{formatElapsed(elapsedMs)}</span>
              {run.resumedFromRunId && (
                <span className="cm-head-resumed" title={`Resumed from ${run.resumedFromRunId}`}>
                  resumed
                </span>
              )}
            </span>
            {!isRunning && (
              <span className="cm-status-badge" data-status={run.status}>
                {statusDisplayLabel(run.status)}
              </span>
            )}
          </span>
          <Icon
            name="ChevronDown"
            className={
              expanded ? 'cm-chevron cm-head-chevron cm-chevron-open' : 'cm-chevron cm-head-chevron'
            }
            aria-hidden
          />
        </button>
        <div className="cm-card-bar-wrap">
          <SegmentedProgressBar segments={segments} />
        </div>
      </div>

      <section
        id={bodyId}
        role="region"
        aria-labelledby={headingId}
        className="cm-collapse cm-card-body-wrap"
        data-open={expanded ? 'true' : 'false'}
        aria-hidden={!expanded}
        inert={!expanded}
      >
        <div className="cm-collapse-inner">
          <div className="cm-card-body">
            <PhaseCallTree
              run={run}
              groups={groups}
              now={now}
              providerMap={providerMap}
              onOpenThread={handleOpenThread}
              maxHeight={320}
            />
          </div>
        </div>
      </section>

      {error && (
        <div className="cm-refresh-banner" role="status">
          <span>Could not refresh: {error}</span>
          <button type="button" className="cm-ghost-btn" onClick={reload}>
            Retry
          </button>
        </div>
      )}

      {bannerError && (
        <div className="cm-error-banner" role="alert">
          <Icon name="AlertTriangle" aria-hidden />
          <span>{bannerError}</span>
        </div>
      )}

      {visibleStopNotice && (
        <div className="cm-status-banner" role="status">
          <span>{visibleStopNotice}</span>
        </div>
      )}

      {activeDrawer === 'result' && hasResult && (
        <div id={resultDrawerId} className="cm-card-drawer">
          <ResultPreviewBlock run={run} copyState={copyState} onCopy={copy} />
        </div>
      )}

      {activeDrawer === 'logs' && run.logs.length > 0 && (
        <div id={logsDrawerId} className="cm-card-drawer">
          <div className="cm-drawer-block">
            <div className="cm-drawer-head">
              <span className="cm-drawer-title">Logs · {run.logs.length}</span>
            </div>
            <BoundedLogsBlock logs={run.logs} />
          </div>
        </div>
      )}

      <footer className="cm-card-foot">
        <div className="cm-foot-left">
          {hasResult && (
            <button
              type="button"
              className="cm-foot-toggle"
              aria-expanded={activeDrawer === 'result'}
              aria-controls={activeDrawer === 'result' ? resultDrawerId : undefined}
              data-active={activeDrawer === 'result' ? 'true' : 'false'}
              onClick={() => setActiveDrawer(d => (d === 'result' ? 'none' : 'result'))}
            >
              <Icon name="FileText" aria-hidden />
              {run.spilledPath ? 'Spilled' : 'Result'}
              {run.returnBytes !== null && <span className="cm-foot-num">{formatBytes(run.returnBytes)}</span>}
            </button>
          )}
          {run.logs.length > 0 && (
            <button
              type="button"
              className="cm-foot-toggle"
              aria-expanded={activeDrawer === 'logs'}
              aria-controls={activeDrawer === 'logs' ? logsDrawerId : undefined}
              data-active={activeDrawer === 'logs' ? 'true' : 'false'}
              onClick={() => setActiveDrawer(d => (d === 'logs' ? 'none' : 'logs'))}
            >
              <Icon name="Terminal" aria-hidden />
              Logs
              <span className="cm-foot-num">{run.logs.length}</span>
            </button>
          )}
        </div>
        <div className="cm-foot-right">
          {isRunning && (
            <button
              type="button"
              className="cm-stop-btn"
              disabled={stopping}
              onClick={() => stop(run.id)}
              title="Stop this Code Mode run"
            >
              <Icon name="Square" aria-hidden />
              {stopping ? 'Stopping…' : 'Stop'}
            </button>
          )}
          <button type="button" className="cm-panel-link" onClick={handleOpenPanel}>
            <span className="cm-panel-link-wide">Open in right panel</span>
            <span className="cm-panel-link-narrow">Details</span>
            <Icon name="ArrowRight" aria-hidden />
          </button>
        </div>
      </footer>
    </section>
  );
}

function RunDirective({ attributes, source }: PluginMessageDirectiveProps) {
  const runId = (attributes.id ?? attributes.runId ?? '').trim();
  if (!RUN_ID_PATTERN.test(runId)) {
    return <code>{source}</code>;
  }
  return <LoadedRunCard key={runId} runId={runId} />;
}

/* ------------------------- composer active banner ------------------------- */

function ActiveRunBannerRow({
  run,
  now,
  providerMap,
  stopping,
  onStop,
  onOpenPanel,
  onOpenThread,
}: {
  run: RunView;
  now: number;
  providerMap: Map<string, ProviderRecord>;
  stopping: boolean;
  onStop: (runId: string) => void;
  onOpenPanel: (run: RunView) => void;
  onOpenThread: (threadId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const groups = useMemo(() => groupCallsByPhase(run), [run]);
  const segments = useMemo(() => progressSegmentsFor(run, groups), [run, groups]);
  const succeededCalls = run.calls.filter(c => c.status === 'succeeded').length;
  const elapsedMs = now - run.startedAt;

  return (
    <section className="cm-banner-card" aria-label={`Active Code Mode run: ${run.label}`}>
      <div className="cm-banner-row">
        <button
          type="button"
          className="cm-banner-trigger"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => setOpen(v => !v)}
        >
          <StatusGlyph state="running" />
          <span className="cm-banner-title" title={run.label}>
            {run.label}
          </span>
          <span className="cm-banner-stats">
            {run.calls.length > 0 && <span>{succeededCalls}/{run.calls.length}</span>}
            <span>{formatElapsed(elapsedMs)}</span>
          </span>
          <SegmentedProgressBar segments={segments} compact />
          <Icon
            name="ChevronDown"
            className={open ? 'cm-chevron cm-chevron-open' : 'cm-chevron'}
            aria-hidden
          />
        </button>
        <button
          type="button"
          className="cm-banner-icon-btn"
          title="Open in right panel"
          aria-label={`Open ${run.label} in right panel`}
          onClick={() => onOpenPanel(run)}
        >
          <Icon name="ArrowRight" aria-hidden />
        </button>
      </div>
      <div
        id={bodyId}
        className="cm-collapse cm-banner-body-wrap"
        data-open={open ? 'true' : 'false'}
        aria-hidden={!open}
        inert={!open}
      >
        <div className="cm-collapse-inner">
          <div className="cm-banner-body">
            <PhaseCallTree
              run={run}
              groups={groups}
              now={now}
              providerMap={providerMap}
              onOpenThread={onOpenThread}
              maxHeight={220}
            />
          </div>
          <div className="cm-banner-foot">
            <button
              type="button"
              className="cm-stop-btn"
              disabled={stopping}
              onClick={() => onStop(run.id)}
              title="Stop this Code Mode run"
            >
              <Icon name="Square" aria-hidden />
              {stopping ? 'Stopping…' : 'Stop'}
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}

function ActiveRunsBanner() {
  const composer = useComposer();
  const threadId = composer.scope.kind === 'thread' ? composer.scope.threadId : null;
  const { runs, rpcRef, reload } = useActiveThreadRuns(threadId);
  const { stoppingIds, stopError, stopNotice, stop } = useStopRun(rpcRef, reload, threadId);
  const navigate = useBbNavigate();
  const panel = useAppPanel();
  const providerMap = useProviderMap();
  const [groupExpanded, setGroupExpanded] = useState(false);
  const groupBodyId = useId();

  const now = useLiveClock(runs.length > 0);

  useEffect(() => {
    if (runs.length < 2 && groupExpanded) setGroupExpanded(false);
  }, [runs.length, groupExpanded]);

  const handleOpenPanel = useCallback(
    (run: RunView) => {
      panel.openTab({
        tab: { id: RUN_TAB_ID, context: { kind: 'thread' }, availability: 'action' },
        title: run.label,
        params: { runId: run.id },
      });
    },
    [panel],
  );

  const handleOpenThread = useCallback(
    (id: string) => {
      navigate.toThread(id);
    },
    [navigate],
  );

  if (runs.length === 0) return null;

  const isGrouped = runs.length > 1;
  const listOpen = !isGrouped || groupExpanded;
  const visibleStopNotice =
    stopNotice !== null && runs.some(r => r.id === stopNotice.runId) ? stopNotice.message : null;
  const totalCalls = runs.reduce((acc, r) => acc + r.calls.length, 0);
  const succeededCalls = runs.reduce(
    (acc, r) => acc + r.calls.filter(c => c.status === 'succeeded').length,
    0,
  );

  return (
    <section className="cm-banner-stack" aria-label="Active Code Mode runs">
      {stopError && (
        <div className="cm-error-banner cm-panel-error" role="alert">
          <Icon name="AlertTriangle" aria-hidden />
          <span>{stopError}</span>
        </div>
      )}
      {visibleStopNotice && (
        <div className="cm-status-banner cm-panel-status" role="status">
          <span>{visibleStopNotice}</span>
        </div>
      )}
      <div className={isGrouped ? 'cm-banner-group' : 'cm-banner-single'}>
        {isGrouped && (
          <button
            type="button"
            className="cm-banner-summary"
            aria-expanded={groupExpanded}
            aria-controls={groupBodyId}
            onClick={() => setGroupExpanded(v => !v)}
          >
            <StatusGlyph state="running" />
            <span className="cm-banner-title">{runs.length} Code Mode runs active</span>
            <span className="cm-banner-stats">
              {totalCalls > 0 && (
                <span>
                  {succeededCalls}/{totalCalls} calls
                </span>
              )}
            </span>
            <Icon
              name="ChevronDown"
              className={groupExpanded ? 'cm-chevron cm-chevron-open' : 'cm-chevron'}
              aria-hidden
            />
          </button>
        )}
        <div
          id={groupBodyId}
          className={isGrouped ? 'cm-collapse cm-banner-group-body' : 'cm-banner-single-body'}
          data-open={listOpen ? 'true' : 'false'}
          aria-hidden={!listOpen}
          inert={!listOpen}
        >
          <div className={isGrouped ? 'cm-collapse-inner' : undefined}>
            <div className={isGrouped ? 'cm-banner-group-list' : 'cm-banner-single-list'}>
              {runs.map(run => (
                <ActiveRunBannerRow
                  key={run.id}
                  run={run}
                  now={now}
                  providerMap={providerMap}
                  stopping={stoppingIds.has(run.id)}
                  onStop={stop}
                  onOpenPanel={handleOpenPanel}
                  onOpenThread={handleOpenThread}
                />
              ))}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

/* ------------------------- right-side detail panel ------------------------ */

function extractRunIdParam(params: unknown): string | null {
  if (!isRecord(params)) return null;
  const raw = params['runId'];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return RUN_ID_PATTERN.test(trimmed) ? trimmed : null;
}

function RunDetailPanel({ params }: { threadId?: string; params?: unknown }) {
  const runId = extractRunIdParam(params);
  if (!runId) {
    return (
      <div className="cm-panel">
        <div className="cm-panel-scroll">
          <p className="cm-note" role="alert">
            This Code Mode panel has invalid run parameters.
          </p>
        </div>
      </div>
    );
  }
  return <LoadedRunDetailPanel key={runId} runId={runId} />;
}

function LoadedRunDetailPanel({ runId }: { runId: string }) {
  const { run, error, rpcRef, reload } = useRun(runId);
  const { stoppingIds, stopError, stopNotice, stop } = useStopRun(rpcRef, reload, runId);
  const navigate = useBbNavigate();
  const providerMap = useProviderMap();
  const { copyState, copy } = useCopyState();

  const isRunning = run?.status === 'running';
  const now = useLiveClock(isRunning);

  const groups = useMemo(() => (run ? groupCallsByPhase(run) : []), [run]);
  const segments = useMemo(() => (run ? progressSegmentsFor(run, groups) : []), [run, groups]);

  const handleOpenThread = useCallback(
    (threadId: string) => {
      navigate.toThread(threadId);
    },
    [navigate],
  );

  if (run === undefined && error) {
    return (
      <div className="cm-panel">
        <div className="cm-panel-scroll">
          <div className="cm-note-row" role="alert">
            <p className="cm-note" data-tone="error">
              Could not load run: {error}
            </p>
            <button type="button" className="cm-ghost-btn" onClick={reload}>
              Retry
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (run === undefined) {
    return (
      <div className="cm-panel" aria-busy="true">
        <div className="cm-panel-scroll cm-skeleton-card">
          <div className="cm-skel-line cm-skel-w1" />
          <div className="cm-skel-line cm-skel-w2" />
        </div>
      </div>
    );
  }

  if (run === null) {
    return (
      <div className="cm-panel">
        <div className="cm-panel-scroll">
          <p className="cm-note">Code Mode run {runId} was not found.</p>
        </div>
      </div>
    );
  }

  const elapsedMs = (run.finishedAt ?? (isRunning ? now : run.updatedAt)) - run.startedAt;
  const succeededCalls = run.calls.filter(c => c.status === 'succeeded').length;
  const cachedCalls = run.calls.filter(c => c.cached === true).length;
  const bannerError = run.error ?? (isRunning ? stopError : null);
  const visibleStopNotice = isRunning && stopNotice?.runId === run.id ? stopNotice.message : null;
  const hasResult = Boolean(run.resultJson || run.spilledPath);
  const stopping = stoppingIds.has(run.id);

  return (
    <div className="cm-panel">
      <div className="cm-panel-scroll">
        <div className="cm-panel-head">
          <div className="cm-panel-title-row">
            <h2 className="cm-panel-title" title={run.label}>
              {run.label}
            </h2>
            <span className="cm-status-badge" data-status={run.status}>
              {statusDisplayLabel(run.status)}
            </span>
          </div>
          <div className="cm-panel-sub">
            <span>
              {run.calls.length > 0 ? `${succeededCalls}/${run.calls.length} calls · ` : ''}
              {formatElapsed(elapsedMs)} {isRunning ? 'elapsed' : 'total'}
            </span>
            <span className="cm-panel-id" title={run.id}>
              {formatRunId(run.id)}
            </span>
          </div>
          {run.resumedFromRunId && (
            <div className="cm-panel-meta-line">
              <Icon name="RotateCcw" className="cm-meta-icon" aria-hidden />
              <span>
                Resumed from{' '}
                <code className="cm-mono" title={run.resumedFromRunId}>
                  {formatRunId(run.resumedFromRunId)}
                </code>
              </span>
            </div>
          )}
          <div className="cm-panel-bar">
            <SegmentedProgressBar segments={segments} />
          </div>
        </div>

        {error && (
          <div className="cm-refresh-banner cm-panel-refresh" role="status">
            <span>Could not refresh: {error}</span>
            <button type="button" className="cm-ghost-btn" onClick={reload}>
              Retry
            </button>
          </div>
        )}

        {bannerError && (
          <div className="cm-error-banner cm-panel-error" role="alert">
            <Icon name="AlertTriangle" aria-hidden />
            <span>{bannerError}</span>
          </div>
        )}

        {visibleStopNotice && (
          <div className="cm-status-banner cm-panel-status" role="status">
            <span>{visibleStopNotice}</span>
          </div>
        )}

        <hr className="cm-seam" />

        <section className="cm-panel-section" aria-label="Phases">
          <h3 className="cm-panel-heading">Phases</h3>
          <PhaseCallTree
            run={run}
            groups={groups}
            now={now}
            providerMap={providerMap}
            onOpenThread={handleOpenThread}
          />
        </section>

        {hasResult && (
          <>
            <hr className="cm-seam" />
            <section className="cm-panel-section" aria-label="Result">
              <ResultPreviewBlock
                run={run}
                heading="Result"
                copyState={copyState}
                onCopy={copy}
              />
            </section>
          </>
        )}

        {run.logs.length > 0 && (
          <>
            <hr className="cm-seam" />
            <section className="cm-panel-section" aria-label="Logs">
              <h3 className="cm-panel-heading">Logs · {run.logs.length}</h3>
              <BoundedLogsBlock logs={run.logs} />
            </section>
          </>
        )}

        <hr className="cm-seam" />

        <section className="cm-panel-section" aria-label="Run details">
          <h3 className="cm-panel-heading">Run details</h3>
          <dl className="cm-dl">
            <dt>Calls</dt>
            <dd>
              {succeededCalls} of {run.calls.length}
            </dd>
            <dt>Cache hits</dt>
            <dd>{cachedCalls}</dd>
            <dt>Started</dt>
            <dd>{formatTimestamp(run.startedAt)}</dd>
            <dt>Return</dt>
            <dd>{run.returnBytes !== null ? formatBytes(run.returnBytes) : '-'}</dd>
            {run.resumedFromRunId && (
              <>
                <dt>Prior run</dt>
                <dd className="cm-mono" title={run.resumedFromRunId}>
                  {formatRunId(run.resumedFromRunId)}
                </dd>
              </>
            )}
          </dl>
        </section>
      </div>

      {isRunning && (
        <div className="cm-panel-footer">
          <button
            type="button"
            className="cm-panel-stop-btn"
            disabled={stopping}
            onClick={() => stop(run.id)}
          >
            <Icon name="Square" aria-hidden />
            {stopping ? 'Stopping…' : 'Stop Code Mode run'}
          </button>
        </div>
      )}
    </div>
  );
}

/* -------------------------- approval interaction -------------------------- */

interface InputFieldSpec {
  name: string;
  label?: string;
  type?: string;
  required?: boolean;
  default?: unknown;
  placeholder?: string;
  minimum?: number;
  maximum?: number;
}

function fieldPlaceholder(field: InputFieldSpec): string | undefined {
  if (typeof field.placeholder === 'string' && field.placeholder.trim().length > 0) {
    return field.placeholder;
  }
  if (field.type === 'number' || field.type === 'integer') {
    if (typeof field.minimum === 'number' && typeof field.maximum === 'number') {
      return `${field.minimum}-${field.maximum}`;
    }
    return 'Enter a number';
  }
  return undefined;
}

function initFieldValues(fields: ReadonlyArray<InputFieldSpec>): Record<string, string | boolean> {
  const init: Record<string, string | boolean> = {};
  for (const f of fields) {
    if (f.type === 'boolean') {
      init[f.name] = Boolean(f.default);
    } else if (typeof f.default === 'string' || typeof f.default === 'number') {
      init[f.name] = String(f.default);
    } else {
      init[f.name] = '';
    }
  }
  return init;
}

function parseInputFieldSpec(raw: unknown): InputFieldSpec | null {
  if (!isRecord(raw) || typeof raw['name'] !== 'string' || raw['name'].length === 0) return null;
  return {
    name: raw['name'],
    label: typeof raw['label'] === 'string' ? raw['label'] : undefined,
    type: typeof raw['type'] === 'string' ? raw['type'] : undefined,
    required: typeof raw['required'] === 'boolean' ? raw['required'] : undefined,
    default: raw['default'],
    placeholder: typeof raw['placeholder'] === 'string' ? raw['placeholder'] : undefined,
    minimum: typeof raw['minimum'] === 'number' ? raw['minimum'] : undefined,
    maximum: typeof raw['maximum'] === 'number' ? raw['maximum'] : undefined,
  };
}

function parseInputFields(raw: unknown): InputFieldSpec[] {
  if (!Array.isArray(raw)) return [];
  const out: InputFieldSpec[] = [];
  for (const item of raw) {
    const spec = parseInputFieldSpec(item);
    if (spec !== null) out.push(spec);
  }
  return out;
}

function ScriptApprovalInteraction(props: PluginPendingInteractionProps) {
  const { interaction } = props;
  const propsRef = useRef(props);
  propsRef.current = props;
  const payload = useMemo(
    () => (isRecord(interaction.payload) ? interaction.payload : {}),
    [interaction.payload],
  );
  const kind = payload['kind'] === 'input' ? 'input' : 'approval';
  const toolName = typeof payload['tool'] === 'string' ? payload['tool'] : null;
  const fields = useMemo(() => parseInputFields(payload['fields']), [payload]);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, string | boolean>>(() =>
    initFieldValues(fields),
  );

  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const activeIdRef = useRef(interaction.id);
  activeIdRef.current = interaction.id;
  const prevInteractionIdRef = useRef(interaction.id);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (prevInteractionIdRef.current !== interaction.id) {
      prevInteractionIdRef.current = interaction.id;
      busyRef.current = false;
      setBusy(false);
      setError(null);
      setValues(initFieldValues(fields));
    }
  }, [interaction.id, fields]);

  const send = useCallback(
    async (
      reply: Record<string, string | number | boolean | Record<string, string | number | boolean>>,
    ) => {
      if (busyRef.current) return;
      const targetId = propsRef.current.interaction.id;
      busyRef.current = true;
      setBusy(true);
      setError(null);
      try {
        await propsRef.current.submit(reply);
      } catch (cause) {
        if (!mountedRef.current || activeIdRef.current !== targetId) return;
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        if (mountedRef.current && activeIdRef.current === targetId) {
          busyRef.current = false;
          setBusy(false);
        }
      }
    },
    [],
  );

  const onFormSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (busyRef.current) return;
    const out: Record<string, string | number | boolean> = {};
    for (const f of fields) {
      const raw = values[f.name];
      if (f.type === 'boolean') {
        out[f.name] = Boolean(raw);
      } else if (f.type === 'number' || f.type === 'integer') {
        const text = typeof raw === 'string' ? raw.trim() : '';
        if (text === '') {
          if (f.required) {
            setError(`${f.label ?? f.name} is required.`);
            return;
          }
          continue;
        }
        const parsed = Number(text);
        if (!Number.isFinite(parsed) || (f.type === 'integer' && !Number.isInteger(parsed))) {
          setError(`${f.label ?? f.name} must be a valid ${f.type}.`);
          return;
        }
        out[f.name] = parsed;
      } else {
        const text = String(raw ?? '');
        if (f.required && text.trim() === '') {
          setError(`${f.label ?? f.name} is required.`);
          return;
        }
        out[f.name] = text;
      }
    }
    void send({ kind: 'submit', values: out });
  };

  const summary =
    typeof payload['message'] === 'string'
      ? payload['message']
      : toolName
        ? `Tool: ${toolName}`
        : interaction.title;

  return (
    <section className="cm-card cm-approval-card" aria-label={interaction.title}>
      <header className="cm-approval-head">
        <Icon
          name={kind === 'approval' ? 'ShieldAlert' : 'Terminal'}
          className={kind === 'approval' ? 'cm-approval-icon cm-approval-icon-warn' : 'cm-approval-icon'}
          aria-hidden
        />
        <strong className="cm-approval-title">{interaction.title}</strong>
        {toolName && (
          <span className="cm-tool-tag cm-mono" title={toolName}>
            {toolName}
          </span>
        )}
      </header>

      <div className="cm-approval-body">
        <p className="cm-approval-summary">{summary}</p>
        {payload['args'] !== undefined && (
          <pre className="cm-code-block">{JSON.stringify(payload['args'], null, 2)}</pre>
        )}
        {error && (
          <div className="cm-error-banner cm-approval-err" role="alert">
            <Icon name="AlertTriangle" aria-hidden />
            <span>{error}</span>
          </div>
        )}
        {kind === 'input' ? (
          <form onSubmit={onFormSubmit} className="cm-approval-form">
            {fields.map(field =>
              field.type === 'boolean' ? (
                <label key={field.name} className="cm-approval-check">
                  <input
                    type="checkbox"
                    disabled={busy}
                    checked={Boolean(values[field.name])}
                    onChange={e => setValues(v => ({ ...v, [field.name]: e.target.checked }))}
                  />
                  <span>{field.label ?? field.name}</span>
                </label>
              ) : (
                <label key={field.name} className="cm-approval-field">
                  <span className="cm-approval-label">
                    {field.label ?? field.name}
                    {field.required && <span className="cm-req">*</span>}
                  </span>
                  <input
                    className="cm-input"
                    disabled={busy}
                    type={field.type === 'number' || field.type === 'integer' ? 'number' : 'text'}
                    step={
                      field.type === 'integer'
                        ? '1'
                        : field.type === 'number'
                          ? 'any'
                          : undefined
                    }
                    placeholder={fieldPlaceholder(field)}
                    required={Boolean(field.required)}
                    value={String(values[field.name] ?? '')}
                    onChange={e => setValues(v => ({ ...v, [field.name]: e.target.value }))}
                  />
                </label>
              ),
            )}
            <div className="cm-approval-actions">
              <button type="submit" className="cm-btn cm-btn-primary" disabled={busy}>
                Submit
              </button>
              <button
                type="button"
                className="cm-btn cm-btn-secondary"
                disabled={busy}
                onClick={() => void send({ kind: 'cancel' })}
              >
                Cancel
              </button>
            </div>
          </form>
        ) : (
          <div className="cm-approval-actions">
            <button
              type="button"
              className="cm-btn cm-btn-primary"
              disabled={busy}
              onClick={() => void send({ kind: 'approve', scope: 'once' })}
            >
              Allow once
            </button>
            <button
              type="button"
              className="cm-btn cm-btn-secondary"
              disabled={busy}
              onClick={() => void send({ kind: 'approve', scope: 'session' })}
            >
              Allow for thread
            </button>
            <button
              type="button"
              className="cm-btn cm-btn-danger"
              disabled={busy}
              onClick={() => void send({ kind: 'deny' })}
            >
              Deny
            </button>
          </div>
        )}
      </div>
    </section>
  );
}

/* ------------------------------ registration ------------------------------ */

export default definePluginApp(app => {
  app.composer.customize({
    id: 'codemode-status',
    scopes: ['thread'],
    banners: [{ id: 'active-runs', chrome: 'bare', component: ActiveRunsBanner }],
  });
  app.slots.messageDirective({ id: RUN_DIRECTIVE, component: RunDirective });
  app.slots.experimental_tab({
    context: { kind: 'thread' },
    availability: 'action',
    id: RUN_TAB_ID,
    title: 'Code Mode run',
    icon: 'Code2',
    component: RunDetailPanel,
    layout: 'flush',
  });
  app.slots.pendingInteraction({ id: 'executor-approval', component: ScriptApprovalInteraction });
});
