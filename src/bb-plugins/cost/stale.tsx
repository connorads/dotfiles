import { useEffect, useState } from 'react';
import { ago } from './src/format.ts';

/** The time, read again each minute while `active`, so an age on screen keeps counting. */
export function useMinuteClock(active: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/** Sits beside figures kept after a failed refresh. Keep it outside the alert, which would repeat at every tick. */
export function LastUpdated({ at }: { at: number }) {
  const now = useMinuteClock(true);
  return <span className="cost-stale">Last updated {ago(at, now)}</span>;
}
