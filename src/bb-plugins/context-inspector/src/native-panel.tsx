import { useEffect, useRef, useState } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import type { rpcContract } from '../contracts';
import type { NativeReport } from '../native-contract';
import { NativeCosts } from '../native-view';
import { keepIdentity } from './refresh';

interface NativeState {
  providerId: string | null;
  tracingEnabled: boolean;
  /** The last good report. It names its own request and time, so it stays when a later read fails. */
  report: NativeReport | null;
  /** Why the last read or change brought nothing new. */
  problem: string | null;
  failed: boolean;
}
export interface NativeReader extends NativeState {
  loading: boolean;
  read(collect: boolean): void;
  setTracing(enabled: boolean): void;
  purge(): void;
}
const initial: NativeState = { providerId: null, tracingEnabled: false, report: null, problem: null, failed: false };

/** The native report of one provider session. Key the component that calls this by session, so no report outlives its own. */
export function useNativeReport(threadId: string, revision: number, supported = true): NativeReader {
  const rpc = useRpc<typeof rpcContract>();
  const [state, setState] = useState(initial);
  const [loading, setLoading] = useState(false);
  const generation = useRef(0);
  /** Runs one operation. A later one makes its outcome obsolete. */
  async function run(problem: string, operation: () => Promise<Partial<NativeState>>, failed = false) {
    const id = ++generation.current;
    setLoading(true);
    const change = await operation().catch((): Partial<NativeState> => ({ problem, failed }));
    if (id !== generation.current) return;
    setState(previous => {
      const { report = previous.report } = change;
      return { ...previous, ...change, report: report && previous.report ? keepIdentity(previous.report, report) : report };
    });
    setLoading(false);
  }
  const fetchReport = async (collect: boolean): Promise<Partial<NativeState>> => {
    const { providerId, tracingEnabled, report } = await rpc.call('native', { threadId, collect });
    const found = report.kind === 'available' ? { report, problem: null } : { problem: report.reason };
    return { providerId, tracingEnabled, failed: false, ...found };
  };
  const read = (collect: boolean) => run('Native context read failed.', () => fetchReport(collect), true);
  // Claude reports only on request, so a passive read has nothing to add to a report already here.
  const passive = supported && state.report?.provider !== 'claude-code';
  useEffect(() => { if (passive) void read(false); }, [threadId, rpc, revision]);
  useEffect(() => () => { generation.current++; }, []);
  return { ...state, loading, read: collect => { void read(collect); },
    setTracing: enabled => { void run('Recording preference could not be changed.', async () => { await rpc.call('tracing', { threadId, enabled }); return fetchReport(false); }); },
    purge: () => { void run('Trace deletion was refused. Finish queued work and stop the thread recorder first.', async () => {
      if (!(await rpc.call('purge', { threadId })).purged) throw new Error('Recorder did not confirm deletion.');
      return { report: null, ...await fetchReport(false) };
    }); } };
}

/** The controls and source rows over a report state that its caller holds. */
export function NativePanel({ native, measured }: { native: NativeReader; measured?: number | null }) {
  const { report, problem, providerId, tracingEnabled, loading, failed } = native;
  return <NativeCosts report={report} problem={problem} provider={providerId ?? undefined} tracingEnabled={tracingEnabled} measured={measured} loading={loading}
    onCollect={() => native.read(true)} onRetry={failed ? () => native.read(false) : undefined} onTracingChange={enabled => native.setTracing(enabled)} onPurge={() => native.purge()} />;
}
