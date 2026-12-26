import { useEffect, useState } from 'react';
import type { StateView } from './contracts.ts';
import { checkAll, message, refresh } from './store.ts';

/**
 * Check all, as the popover header and Settings run it. `problem` covers a failed check and a failed read of the
 * state, because both leave old rows on screen. It clears with the next view, which is fresh.
 */
export function useCheckAll(view: StateView | null, loadError: string | null) {
  const [running, setRunning] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  useEffect(() => { setFailure(null); }, [view]);
  async function run() {
    if (running) return;
    setRunning(true);
    try {
      await checkAll(true);
      setFailure(null);
    } catch (cause) {
      setFailure(message(cause));
    } finally {
      setRunning(false);
    }
  }
  const checking = running || (view?.connections.some(c => c.health?.state === 'checking') ?? false);
  return { run, checking, problem: failure ?? loadError, retry: failure ? run : refresh };
}

/** `stale`: a view is still on screen, so only the refresh failed. */
export function RefreshProblem({ reason, stale, retry }: { reason: string; stale: boolean; retry: () => Promise<void> }) {
  const [retrying, setRetrying] = useState(false);
  return <div className="ex-problem" role="alert">
    <span>{stale ? 'Could not refresh.' : 'Could not load connections.'} {reason}</span>
    {/* aria-disabled, not disabled: a disabled button drops keyboard focus to the page body. */}
    <button type="button" className="ex-button" aria-disabled={retrying || undefined} onClick={() => {
      if (retrying) return;
      setRetrying(true);
      void retry().finally(() => setRetrying(false));
    }}>{retrying ? 'Trying again…' : 'Try again'}</button>
  </div>;
}
