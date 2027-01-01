import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { experimental_copyToClipboard, useRpc, useSdk } from '@get-bb/plugin-sdk/app';
import type { Timeline, rpcContract } from '../contracts';
import { describeObservation, targetKey } from '../observation';
import { contextInput, measuredPrompt } from './context-input';
import { ContextPanel } from './context-panel';
import { NativePanel, useNativeReport } from './native-panel';
import { readObservation, useThreadChanges, type Observed } from './observe';
import { openPanels } from './panel-tab';
import type { RawSource } from './raw-modal';
import { computeContentSig, createRefresher, keepIdentity, type Refresher } from './refresh';
import { settleWithin } from './settle';
import { buildContextView } from './view-model';

interface Loaded { providerId: string; model: string | null; observed: Observed; timeline: Timeline }

/** Each native read parses the whole trace, so it follows new requests at a slower pace than the counts. */
const reportIntervalMs = 5_000;
const transcriptLagMs = 2_000;
const noTimeline: Timeline = { steps: [], source: 'events', error: null };

export function ConnectedContextPanel({ threadId }: { threadId: string }) {
  useEffect(() => openPanels.track(threadId), [threadId]);
  // A new thread starts from nothing, so no reading, pin or report crosses over.
  return <ThreadContext key={threadId} threadId={threadId} />;
}

function usedTokens({ state }: Observed): number | null {
  return state.kind === 'recorded' ? state.observation.context.usage?.usedTokens ?? null : null;
}

function ThreadContext({ threadId }: { threadId: string }) {
  const sdk = useSdk();
  const rpc = useRpc<typeof rpcContract>();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(async () => {
    try {
      const { providerId, environmentId } = await settleWithin(sdk.threads.get({ threadId }));
      const hostId = environmentId ? (await settleWithin(sdk.environments.get({ environmentId }))).hostId : 'Unknown';
      const [observed, timeline, options] = await Promise.all([
        readObservation(sdk, { threadId, hostId, providerId }),
        settleWithin(rpc.call('timeline', { threadId })).catch(() => null),
        settleWithin(sdk.threads.defaultExecutionOptions({ threadId })).catch(() => null),
      ]);
      setFailed(!observed.complete);
      setLoaded(previous => {
        const next: Loaded = { providerId, model: options?.model ?? null,
          observed: previous ? observed.complete ? keepReading(previous.observed, observed) : previous.observed : observed,
          timeline: timeline ?? { ...previous?.timeline ?? noTimeline, error: 'The request history could not be read.' } };
        return previous ? keepIdentity(previous, { ...next, timeline: keepIdentity(previous.timeline, next.timeline) }) : next;
      });
    } catch { setFailed(true); }
  }, [sdk, rpc, threadId]);
  // Every read goes through one queue. A slow early answer would otherwise replace a newer one.
  const refresh = useThreadChanges(sdk, threadId, load);
  useEffect(refresh, [refresh]);

  const used = loaded && usedTokens(loaded.observed);
  useEffect(() => {
    if (loaded?.providerId !== 'claude-code' || used === null) return;
    // Claude Code can write its last request to the transcript after BB's last event for the turn.
    const timer = setTimeout(refresh, transcriptLagMs);
    return () => clearTimeout(timer);
  }, [refresh, loaded?.providerId, used]);

  if (!loaded) return <div className="cx cx-panel-root"><div className="cx-panel">
    {failed ? <><p className="cx-notice" role="alert">This thread could not be read.</p><button type="button" className="cx-pill" onClick={refresh}>Try again</button></> : <p className="cx-line" role="status">Reading this thread.</p>}
  </div></div>;
  // A cleared or replaced session takes its report, pin and Raw reader with it.
  return <SessionContext key={targetKey(loaded.observed.target)} threadId={threadId} loaded={loaded} stale={failed} onRetry={refresh} />;
}
/** The time of an unchanged reading is not news, and without this every event would redraw the panel. */
function keepReading(previous: Observed, next: Observed): Observed {
  const content = ({ target, state }: Observed) => computeContentSig([target, state.kind === 'recorded' ? { ...state.observation, receivedAt: null } : state]);
  return content(previous) === content(next) ? previous : next;
}

function SessionContext({ threadId, loaded, stale, onRetry }: { threadId: string; loaded: Loaded; stale: boolean; onRetry: () => void }) {
  const { observed, timeline, providerId, model } = loaded;
  const rpc = useRpc<typeof rpcContract>();
  const [revision, setRevision] = useState(0);
  const hasDiagnostics = providerId === 'codex' || providerId === 'claude-code';
  const native = useNativeReport(threadId, revision, hasDiagnostics);
  const used = usedTokens(observed);
  const reports = useRef<Refresher | null>(null);
  const read = useRef(used);
  useEffect(() => {
    const refresher = createRefresher(async () => { setRevision(value => value + 1); }, reportIntervalMs);
    reports.current = refresher;
    return () => refresher.dispose();
  }, []);
  useEffect(() => {
    if (used === read.current) return;
    read.current = used;
    // A Claude report exists only on request, so nothing re-reads it.
    if (providerId === 'codex') reports.current?.request();
  }, [used, providerId]);

  const { report } = native;
  const observation = useMemo(() => describeObservation(observed.target, observed.state), [observed]);
  const view = useMemo(() => buildContextView(contextInput({ observation, sessionId: observed.target.providerSessionId, providerId, model, report, steps: timeline.steps })),
    [observation, observed, providerId, model, report, timeline]);
  const measure = (startedAt: string) => measuredPrompt(observation.request, timeline.steps, startedAt);
  const raw = useMemo((): RawSource | null => providerId === 'codex' ? {
    loadIndex: () => rpc.call('rawIndex', { threadId }),
    loadPart: (requestId, index) => rpc.call('rawPart', { threadId, requestId, index }),
    copy: text => experimental_copyToClipboard({ text }),
  } : null, [providerId, rpc, threadId]);

  return <ContextPanel view={view} timeline={timeline} onRetryTimeline={onRetry} raw={raw} measure={measure}
    onRequestChanged={() => native.read(false)}
    onExport={() => rpc.call('exportSnapshot', { threadId })}
    notice={stale && <p className="cx-notice" role="status">The last update failed, so these counts may be out of date. <button type="button" className="cx-retry" onClick={onRetry}>Try again</button></p>}>
    {hasDiagnostics && <details className="cx-diagnostics"><summary>Native diagnostics</summary>
      <NativePanel native={native} measured={report?.provider === 'codex' ? measure(report.capturedAt) : used} /></details>}
  </ContextPanel>;
}
