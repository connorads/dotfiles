import { useCallback, useEffect, useState } from 'react';
import { experimental_useAppPanel, useRealtime, useRpc, useSdk } from '@get-bb/plugin-sdk/app';
// Relative, because this package does not list chip as a dependency and the workspace lockfile has another owner.
import { Chip, ChipDot, ChipValue } from '../../chip/chip.tsx';
import type { ThreadHeaderChipProps } from '../../chip/header.ts';
import { recordingChannel, type Recording, type rpcContract } from '../contracts';
import { useThreadChanges } from './observe';
import { contextTabOpener } from './panel-tab';
import { settleWithin } from './settle';

const statusIntervalMs = 5_000;
const recheckMs = 60_000;
function describe({ enabled, writer }: Recording): string {
  if (writer === 'writing') return enabled ? 'Codex is recording raw requests for this thread' : 'Recording is off, but the running Codex process records until it stops';
  if (writer === 'unknown') return enabled ? 'Codex may be recording raw requests for this thread' : 'Recording is off, but an earlier Codex process may still record. Nothing shows that it stopped';
  return 'Codex will record raw requests when it next starts';
}
/** Pins itself to the header while Codex records raw requests, so nobody leaves recording on unawares. */
export const TraceChip = ({ threadId }: ThreadHeaderChipProps) => <ThreadTrace key={threadId} threadId={threadId} />;

function ThreadTrace({ threadId }: { threadId: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const sdk = useSdk();
  const openTab = contextTabOpener(experimental_useAppPanel());
  const [recording, setRecording] = useState<Recording | null>(null);
  const [checks, setChecks] = useState(0);
  const read = useCallback(async () => {
    try { setRecording(await settleWithin(rpc.call('recording', { threadId }))); }
    catch { /* Keep the last known state: hiding the chip would claim that recording stopped. */ }
    finally { setChecks(value => value + 1); }
  }, [rpc, threadId]);
  const refresh = useThreadChanges(sdk, threadId, read, statusIntervalMs);
  useEffect(refresh, [refresh]);
  useRealtime(recordingChannel, payload => { if (payload && typeof payload === 'object' && 'threadId' in payload && payload.threadId === threadId) refresh(); });
  // A process can stop without a thread event, and a failed check has to be made again. Only a confirmed stop ends this.
  const settled = recording?.writer === 'stopped';
  useEffect(() => {
    if (settled || !checks) return;
    const timer = setTimeout(refresh, recheckMs);
    return () => clearTimeout(timer);
  }, [settled, checks, refresh]);
  if (!recording || (!recording.enabled && settled)) return null;
  const state = describe(recording);
  return <Chip icon={<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.65" /><circle cx="8" cy="8" r="2.5" fill="currentColor" /></svg>}
    tone="warn" title={`${state}. The files hold conversation and tool content.`} aria-label={`Trace recording. ${state}.`} onClick={() => { openTab?.(); }}>
    <ChipValue>Trace rec</ChipValue>{recording.writer === 'writing' && <ChipDot tone="warn" />}
  </Chip>;
}
