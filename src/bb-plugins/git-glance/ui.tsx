import { createContext, useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { experimental_copyToClipboard, experimental_Icon as Icon } from '@get-bb/plugin-sdk/app';
import type { Change, Repo } from './contracts.ts';
import { age, ago, countColumns } from './src/format.ts';

export const codeNames: Record<Change['code'], string> = {
  A: 'Added', C: 'Copied', D: 'Deleted', M: 'Modified', R: 'Renamed', T: 'Type changed', U: 'Conflicted', '?': 'Untracked',
};
export const operationNames: Record<NonNullable<Repo['operation']>, string> = {
  bisect: 'Bisect', 'cherry-pick': 'Cherry-pick', merge: 'Merge', rebase: 'Rebase', revert: 'Revert',
};
export const message = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);
export const changeKey = (change: Change) => `${change.area}:${change.path}`;
/** Zoomed views have room for side-by-side diffs. */
export const Zoomed = createContext(false);

const clockListeners = new Set<() => void>();
let clock: ReturnType<typeof setInterval> | null = null;
/** One clock for every age on screen, stopped while there is none. */
function onTick(listener: () => void) {
  clockListeners.add(listener);
  clock ??= setInterval(() => clockListeners.forEach(tick => tick()), 1000);
  return () => {
    clockListeners.delete(listener);
    if (clockListeners.size === 0 && clock !== null) { clearInterval(clock); clock = null; }
  };
}
/** A live age. Its component renders only when the text changes, not on every tick. */
const useClock = (unixSeconds: number | null, format: typeof age) => useSyncExternalStore(onTick, () => unixSeconds === null ? null : format(unixSeconds));
export function Age({ at }: { at: number }) { return useClock(at, age); }
/** A live age as a phrase, such as "5m ago". */
export const useAgo = (unixSeconds: number | null) => useClock(unixSeconds, ago);
export function Ago({ at }: { at: number }) { return useAgo(at); }

/** Copies text, and names it as copied for a moment afterwards. */
export function useCopy() {
  const [copied, setCopied] = useState<{ text: string } | null>(null);
  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(null), 1400);
    return () => clearTimeout(id);
  }, [copied]);
  const copy = (text: string) => { void experimental_copyToClipboard({ text }).then(ok => { if (ok) setCopied({ text }); }); };
  return [copied?.text ?? null, copy] as const;
}

/** Added and removed line counts, without a zero for the side that has none. */
export function LineCounts({ added, removed }: { added: number; removed: number }) {
  if (added === 0 && removed === 0) return null;
  return <span className="gg-stat">{added > 0 && <span className="gg-add">+{added}</span>}{removed > 0 && <span className="gg-del">−{removed}</span>}</span>;
}
/** Set on an element around file rows: the column widths their line counts share. */
export function countColumnStyle(files: Parameters<typeof countColumns>[0]): CSSProperties {
  const { added, removed } = countColumns(files);
  return { '--gg-added': `${added}ch`, '--gg-removed': removed ? `calc(${removed}ch + 6px)` : '0px' } as CSSProperties;
}
/** Copy and Check stacked, cross-faded, so the swap has both an exit and an entry. */
export function CopyIcon({ done }: { done: boolean }) {
  return <span className="gg-swap" data-done={done || undefined} aria-hidden>
    <Icon name="Copy" className="size-3" /><Icon name="Check" className="size-3" />
  </span>;
}

/**
 * A destructive action that needs intent: hold the pointer for the fill to
 * complete, or click or press twice. Releasing early stops the hold.
 */
export function HoldButton({ icon, label, confirmLabel, shortcut, onConfirm, disabled = false }: {
  icon: string; label: string; confirmLabel: string; onConfirm: () => void; disabled?: boolean;
  /** The row key that presses this button, for its tooltip. */
  shortcut?: string;
}) {
  const [holding, setHolding] = useState(false);
  const [armed, setArmed] = useState(false);
  const held = useRef(false);
  const confirm = useRef(onConfirm);
  useEffect(() => { confirm.current = onConfirm; }, [onConfirm]);
  useEffect(() => {
    if (!holding || disabled) return;
    const id = setTimeout(() => {
      held.current = true;
      setHolding(false);
      setArmed(false);
      confirm.current();
    }, 2000);
    return () => clearTimeout(id);
  }, [holding, disabled]);
  useEffect(() => {
    if (!armed) return;
    const id = setTimeout(() => setArmed(false), 3000);
    return () => clearTimeout(id);
  }, [armed]);
  const release = () => setHolding(false);
  return <button type="button" className="gg-hold" data-holding={holding || undefined} data-armed={armed || undefined}
    disabled={disabled} aria-label={armed ? confirmLabel : label} title={armed ? confirmLabel : `Hold or press twice to ${label.toLowerCase()}${shortcut ? ` (${shortcut})` : ''}`}
    onPointerDown={event => { if (event.button === 0) { held.current = false; event.currentTarget.setPointerCapture(event.pointerId); setHolding(true); } }}
    onPointerUp={release} onPointerCancel={release} onLostPointerCapture={release}
    onClick={() => {
      if (held.current) { held.current = false; return; }
      if (armed) { setArmed(false); onConfirm(); } else setArmed(true);
    }}>
    <span className="gg-hold-fill" aria-hidden />
    <Icon name={icon} className="size-3.5" />
    {/* Short even when armed, so it never covers or squeezes out the name of what it acts on. */}
    <span>{armed ? `${label}?` : label}</span>
  </button>;
}
