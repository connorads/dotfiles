import { useCallback, useEffect, useRef, useState } from 'react';

export const errorMessage = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

export type Load<T> = { kind: 'loading' } | { kind: 'ready'; value: T } | { kind: 'failed'; reason: string };

// Loads on mount and whenever `load` changes. A reload keeps showing the last value until the
// new one lands, and only the latest load lands. `load` must be stable.
export function useLoad<T>(load: () => Promise<T>) {
  const [state, setState] = useState<Load<T>>({ kind: 'loading' });
  const latest = useRef(0);
  const reload = useCallback(() => {
    const token = ++latest.current;
    setState(current => current.kind === 'failed' ? { kind: 'loading' } : current);
    load().then(
      value => { if (token === latest.current) setState({ kind: 'ready', value }); },
      (cause: unknown) => { if (token === latest.current) setState({ kind: 'failed', reason: errorMessage(cause) }); },
    );
  }, [load]);
  useEffect(() => {
    reload();
    return () => { latest.current++; };
  }, [reload]);
  return [state, reload] as const;
}
