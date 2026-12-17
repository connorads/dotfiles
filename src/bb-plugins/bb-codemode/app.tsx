import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  definePluginApp,
  experimental_Icon as Icon,
  experimental_ProviderIcon as ProviderIcon,
  experimental_useProviders as useProviders,
  useBbNavigate,
  useRealtime,
  useRpc,
  type PluginMessageDirectiveProps,
  type PluginPendingInteractionProps,
} from '@get-bb/plugin-sdk/app';
import type { CallKind, CallStatus, CallView, RunStatus, RunView, rpcContract } from './contracts.ts';
import './app.css';

// Kept equal to the constants in contracts.ts so the app bundle imports types only.
const RUN_CHANGED_CHANNEL = 'bb-codemode-changed';
const RUN_DIRECTIVE = 'bb-codemode-run';
const RUN_ID_PATTERN = /^[A-Za-z0-9_-]{3,128}$/;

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
  if (clamped < 10_000 && !running) return `${(clamped / 1000).toFixed(1)}s`;
  return formatElapsed(clamped);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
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
      return 'Session send';
    case 'llm':
      return 'LLM synth';
    case 'workspace':
      return 'Workspace';
    case 'mcp':
      return 'MCP';
  }
}

/* ---------------------------------- hooks --------------------------------- */

function useRun(runId: string) {
  const rpc = useRpc<typeof rpcContract>();
  const [run, setRun] = useState<RunView | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);

  const load = useCallback(() => {
    const seq = ++latest.current;
    rpc.call('runView', { runId }).then(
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
  }, [rpc, runId]);

  useEffect(() => {
    setRun(undefined);
    setError(null);
    load();
  }, [load]);

  const onRealtime = useCallback(
    (payload: unknown) => {
      if (
        payload !== null &&
        typeof payload === 'object' &&
        'runId' in payload &&
        typeof (payload as { runId?: unknown }).runId === 'string' &&
        (payload as { runId: string }).runId !== runId
      ) {
        return;
      }
      load();
    },
    [load, runId],
  );

  useRealtime(RUN_CHANGED_CHANNEL, onRealtime);

  return { run, error, rpc, reload: load };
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

function usePhaseLock(active: boolean) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!active) return;
    const frame = requestAnimationFrame(() => {
      for (const animation of ref.current?.getAnimations({ subtree: true }) ?? []) {
        animation.startTime = 0;
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [active]);
  return ref;
}

/* ------------------------------- subcomponents ---------------------------- */

type DotState = RunStatus | CallStatus;

function StatusDot({ state }: { state: DotState }) {
  const pulsing = state === 'running' || state === 'retrying';
  const ref = usePhaseLock(pulsing);
  return (
    <span ref={ref} className="cm-dot" data-state={state} title={state} aria-hidden="true">
      {pulsing && <span className="cm-dot-ring" />}
      <span className="cm-dot-core" />
    </span>
  );
}

interface ProviderRecord {
  id: string;
  logoUrl?: string | null;
  icon?: { glyph: string } | string | null;
}

function CallRuntimePill({
  call,
  providerRecord,
}: {
  call: CallView;
  providerRecord: ProviderRecord | null;
}) {
  const parts = [call.model ?? call.providerId, call.reasoningLevel].filter(
    (part): part is string => Boolean(part),
  );
  if (!call.providerId && parts.length === 0) return null;

  const title = [call.providerId, call.model, call.reasoningLevel].filter(Boolean).join(' · ');

  return (
    <span className="cm-call-runtime" title={title}>
      {call.providerId && (
        <ProviderIcon
          providerKind="agent"
          provider={providerRecord ?? { id: call.providerId }}
          fallback="Bot"
          className="cm-call-runtime-icon"
          aria-hidden
        />
      )}
      {parts.map((part, index) => (
        <span key={index} className="cm-call-runtime-part">
          {part}
        </span>
      ))}
    </span>
  );
}

function CallRow({
  call,
  now,
  providerRecord,
  onOpenThread,
}: {
  call: CallView;
  now: number;
  providerRecord: ProviderRecord | null;
  onOpenThread: (threadId: string) => void;
}) {
  const active = call.status === 'running' || call.status === 'retrying';
  const durationMs = (call.finishedAt ?? now) - call.startedAt;
  const hasMeta = call.clampedFull || call.breakerTripped || call.worktreeBranch !== null;

  return (
    <li
      className="cm-call"
      data-kind={call.kind}
      data-status={call.status}
      data-cached={call.cached === true ? 'true' : undefined}
    >
      <div className="cm-call-main">
        <span title={kindLabel(call.kind)} aria-hidden="true">
          <Icon name={kindIconName(call.kind)} fallback="Code2" className="cm-kind-icon" />
        </span>
        <StatusDot state={call.status} />
        <span className="cm-call-label" title={call.label}>
          {call.label}
        </span>
        <CallRuntimePill call={call} providerRecord={providerRecord} />
        {call.cached === true && (
          <span
            className="cm-badge"
            data-tone="cached"
            title="Replayed from cached journal result"
          >
            cached
          </span>
        )}
        <span className="cm-call-right">
          <span className="cm-call-duration" title={`Status: ${call.status}`}>
            {formatCallDuration(durationMs, active)}
          </span>
          {call.threadId && (
            <button
              type="button"
              className="cm-thread-btn"
              onClick={() => onOpenThread(call.threadId!)}
              title={`Open thread ${call.threadId}`}
              aria-label={`Open thread for ${call.label}`}
            >
              <Icon name="ArrowUpRight" aria-hidden />
            </button>
          )}
        </span>
      </div>
      {hasMeta && (
        <div className="cm-call-meta">
          {call.worktreeBranch && (
            <span className="cm-badge" data-mono="true" title={`Isolated worktree branch: ${call.worktreeBranch}`}>
              <Icon name="GitBranch" aria-hidden />
              {call.worktreeBranch}
            </span>
          )}
          {call.clampedFull && (
            <span
              className="cm-badge"
              data-tone="warning"
              title="Provider does not support sandboxed auto mode; permission mode was clamped to full"
            >
              clamped: full
            </span>
          )}
          {call.breakerTripped && (
            <span
              className="cm-badge"
              data-tone="danger"
              title="Provider/model circuit breaker tripped due to rate limiting"
            >
              breaker
            </span>
          )}
        </div>
      )}
      {call.error && <p className="cm-call-error">{call.error}</p>}
    </li>
  );
}

/* -------------------------------- run card -------------------------------- */

function LoadedRunCard({ runId }: { runId: string }) {
  const { run, error, rpc, reload } = useRun(runId);
  const navigate = useBbNavigate();
  const { providers } = useProviders();
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);

  const isRunning = run?.status === 'running';
  const now = useLiveClock(isRunning);

  const providerMap = useMemo(() => {
    const map = new Map<string, ProviderRecord>();
    for (const p of providers) {
      map.set(p.id, {
        id: p.id,
        logoUrl: 'logoUrl' in p && typeof p.logoUrl === 'string' ? p.logoUrl : null,
        icon: 'icon' in p && p.icon ? (p.icon as ProviderRecord['icon']) : null,
      });
    }
    return map;
  }, [providers]);

  const handleStop = useCallback(() => {
    if (!run || stopping) return;
    setStopping(true);
    setStopError(null);
    rpc.call('stopRun', { runId: run.id }).then(
      () => {
        setStopping(false);
        reload();
      },
      cause => {
        setStopping(false);
        setStopError(cause instanceof Error ? cause.message : String(cause));
      },
    );
  }, [rpc, run, stopping, reload]);

  const handleOpenThread = useCallback(
    (threadId: string) => {
      navigate.toThread(threadId);
    },
    [navigate],
  );

  if (error) {
    return (
      <section className="cm-card" aria-label="Code Mode run">
        <p className="cm-note" data-tone="error" role="alert">
          Could not load Code Mode run: {error}
        </p>
      </section>
    );
  }

  if (run === undefined) {
    return (
      <section className="cm-card" aria-label="Code Mode run">
        <p className="cm-note">Loading Code Mode run…</p>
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

  const elapsedMs = (run.finishedAt ?? now) - run.startedAt;
  const quietMs = Math.max(0, now - run.updatedAt);
  const sortedCalls = [...run.calls].sort((a, b) => a.seq - b.seq);
  const hasFooter =
    run.returnBytes !== null ||
    run.spilledPath !== null ||
    run.logs.length > 0 ||
    sortedCalls.length > 0;
  const bannerError = run.error ?? stopError;

  return (
    <section className="cm-card" aria-label={`Code Mode run: ${run.label}`}>
      <header className="cm-head">
        <span className="cm-status-pill" data-status={run.status}>
          <StatusDot state={run.status} />
          {run.status}
        </span>
        <span className="cm-title" title={run.label}>
          {run.label}
        </span>
        {run.phase && (
          <span className="cm-phase" title={`Phase: ${run.phase}`}>
            {run.phase}
          </span>
        )}
        {run.resumedFromRunId && (
          <span
            className="cm-badge"
            data-tone="accent"
            title={`Resumed from run ${run.resumedFromRunId}`}
          >
            <Icon name="RotateCcw" aria-hidden />
            resumed
          </span>
        )}
        {run.backgrounded && (
          <span className="cm-badge" title="Run continued in background">
            bg
          </span>
        )}
        <div className="cm-head-right">
          <span className="cm-timers">
            <span title="Elapsed duration">{formatElapsed(elapsedMs)}</span>
            {isRunning && (
              <span className="cm-timer-quiet" title="Time since last progress update">
                · quiet {formatElapsed(quietMs)}
              </span>
            )}
          </span>
          {isRunning && (
            <button
              type="button"
              className="cm-stop"
              disabled={stopping}
              onClick={handleStop}
              title="Stop this Code Mode run"
            >
              <Icon name="Square" aria-hidden />
              {stopping ? 'Stopping…' : 'Stop'}
            </button>
          )}
        </div>
      </header>

      {sortedCalls.length > 0 && (
        <ol className="cm-calls">
          {sortedCalls.map(call => (
            <CallRow
              key={call.id}
              call={call}
              now={now}
              providerRecord={call.providerId ? (providerMap.get(call.providerId) ?? null) : null}
              onOpenThread={handleOpenThread}
            />
          ))}
        </ol>
      )}

      {bannerError && (
        <div className="cm-error-banner" role="alert">
          <Icon name="AlertTriangle" aria-hidden />
          <span>{bannerError}</span>
        </div>
      )}

      {hasFooter && (
        <footer className="cm-foot">
          <div className="cm-foot-row">
            <span>
              {sortedCalls.length === 1 ? '1 call' : `${sortedCalls.length} calls`}
            </span>
            {run.returnBytes !== null && (
              <span title={`${run.returnBytes} bytes returned`}>
                · return {formatBytes(run.returnBytes)}
              </span>
            )}
            {run.spilledPath && (
              <span className="cm-spilled" title={run.spilledPath}>
                · spilled <code>{run.spilledPath}</code>
              </span>
            )}
          </div>
          {run.logs.length > 0 && (
            <details className="cm-logs">
              <summary>
                Logs ({run.logs.length})
              </summary>
              <pre className="cm-log-list">{run.logs.join('\n')}</pre>
            </details>
          )}
        </footer>
      )}
    </section>
  );
}

function RunDirective({ attributes, source }: PluginMessageDirectiveProps) {
  const runId = (attributes.id ?? attributes.runId ?? '').trim();
  if (!RUN_ID_PATTERN.test(runId)) {
    return <code>{source}</code>;
  }
  return <LoadedRunCard runId={runId} />;
}

function ScriptApprovalInteraction(props: PluginPendingInteractionProps) {
  const { interaction } = props;
  const propsRef = useRef(props);
  propsRef.current = props;
  const payload = (interaction.payload && typeof interaction.payload === 'object'
    ? interaction.payload
    : {}) as Record<string, unknown>;
  const kind = payload['kind'] === 'input' ? 'input' : 'approval';
  const fields = Array.isArray(payload['fields'])
    ? (payload['fields'] as Array<{ name: string; label?: string; type?: string; required?: boolean; default?: unknown }>)
    : [];
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, string | boolean>>(() => {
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
  });

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const send = useCallback(
    async (reply: Record<string, string | number | boolean | Record<string, string | number | boolean>>) => {
      if (busy) return;
      setBusy(true);
      setError(null);
      try {
        await propsRef.current.submit(reply);
      } catch (cause) {
        if (mountedRef.current) {
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      } finally {
        if (mountedRef.current) {
          setBusy(false);
        }
      }
    },
    [busy],
  );

  const onFormSubmit = (event: FormEvent) => {
    event.preventDefault();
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
        out[f.name] = String(raw ?? '');
      }
    }
    void send({ kind: 'submit', values: out });
  };

  const summary =
    typeof payload['message'] === 'string'
      ? payload['message']
      : typeof payload['tool'] === 'string'
        ? `Tool: ${payload['tool']}`
        : interaction.title;

  return (
    <div className="cm-card">
      <div className="cm-header">
        <strong>{interaction.title}</strong>
      </div>
      <p className="cm-meta">{summary}</p>
      {payload['args'] !== undefined && (
        <pre className="cm-log-list">{JSON.stringify(payload['args'], null, 2)}</pre>
      )}
      {error && <p className="cm-error">{error}</p>}
      {kind === 'input' ? (
        <form onSubmit={onFormSubmit} className="cm-approval-form">
          {fields.map(field => (
            <label key={field.name} className="cm-approval-field">
              <span>{field.label ?? field.name}</span>
              {field.type === 'boolean' ? (
                <input
                  type="checkbox"
                  checked={Boolean(values[field.name])}
                  onChange={e => setValues(v => ({ ...v, [field.name]: e.target.checked }))}
                />
              ) : (
                <input
                  type={field.type === 'number' || field.type === 'integer' ? 'number' : 'text'}
                  required={Boolean(field.required)}
                  value={String(values[field.name] ?? '')}
                  onChange={e => setValues(v => ({ ...v, [field.name]: e.target.value }))}
                />
              )}
            </label>
          ))}
          <div className="cm-actions">
            <button type="submit" disabled={busy}>Submit</button>
            <button type="button" disabled={busy} onClick={() => void send({ kind: 'cancel' })}>Cancel</button>
          </div>
        </form>
      ) : (
        <div className="cm-actions">
          <button type="button" disabled={busy} onClick={() => void send({ kind: 'approve', scope: 'once' })}>Allow once</button>
          <button type="button" disabled={busy} onClick={() => void send({ kind: 'approve', scope: 'session' })}>Allow for thread</button>
          <button type="button" disabled={busy} onClick={() => void send({ kind: 'deny' })}>Deny</button>
        </div>
      )}
    </div>
  );
}

export default definePluginApp(app => {
  app.slots.messageDirective({ id: RUN_DIRECTIVE, component: RunDirective });
  app.slots.pendingInteraction({ id: 'executor-approval', component: ScriptApprovalInteraction });
});
