import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createDropHysteresis, createSteadyStatus, type HeldValue } from '../chip/motion';
import { isAlert, siblings, type Activity, type StatusText, type Totals } from './activity';

function useHeld<T>(value: T, busy: boolean, create: (initial: T) => HeldValue<T> & {
  see(value: T, now: number, busy: boolean): T;
}) {
  const [machine] = useState(() => create(value));
  const [shown, show] = useState(value);
  useLayoutEffect(() => {
    show(machine.see(value, performance.now(), busy));
    let timer: ReturnType<typeof setTimeout>;
    function wait() {
      if (machine.dueAt === null) return;
      timer = setTimeout(() => {
        show(machine.tick(performance.now()));
        wait();
      }, Math.ceil(machine.dueAt - performance.now()));
    }
    wait();
    return () => clearTimeout(timer);
  }, [machine, value, busy]);
  return shown;
}

const glyphs = {
  chevron: 'M3 4.5 6 7.5 9 4.5', previous: 'M7.5 3 4.5 6 7.5 9', next: 'M4.5 3 7.5 6 4.5 9',
  close: 'M2.5 2.5l7 7M9.5 2.5l-7 7', search: 'M8 8l2.5 2.5M8.75 5.25a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0',
};

export function Glyph({ name }: { name: keyof typeof glyphs }) {
  return <svg className="wt-glyph" viewBox="0 0 12 12" aria-hidden="true"><path d={glyphs[name]} /></svg>;
}

/** `note` belongs to `value`, so it stays hidden while an earlier status is still held on screen. */
export function Status({ value, note }: { value: StatusText; note?: string | null }) {
  const shown = useHeld(value, false, initial => createSteadyStatus(initial, performance.now(), {
    urgent: status => ['approval', 'question', 'failed'].includes(status),
  }));
  return <span className="wt-status" data-status={shown} data-alert={isAlert(shown) || undefined}>{shown}{note && shown === value && ' ' + note}</span>;
}

/** Spaced units read faster in a column than the compact form that matches BB's inline rows. */
export function duration(ms: number) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  const pad = (value: number) => String(value).padStart(2, '0');
  if (!minutes) return seconds + 's';
  return minutes < 60 ? minutes + 'm ' + pad(seconds % 60) + 's' : Math.floor(minutes / 60) + 'h ' + pad(minutes % 60) + 'm';
}

export function Elapsed({ start, end }: { start: number; end: number | null }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const element = ref.current;
    if (!element || end !== null) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    let visible = typeof IntersectionObserver === 'undefined';
    function sync() {
      clearInterval(timer);
      if (visible && !document.hidden) {
        setNow(Date.now());
        timer = setInterval(() => setNow(Date.now()), 1000);
      }
    }
    const observer = visible ? null : new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      sync();
    });
    observer?.observe(element);
    document.addEventListener('visibilitychange', sync);
    sync();
    return () => {
      clearInterval(timer);
      observer?.disconnect();
      document.removeEventListener('visibilitychange', sync);
    };
  }, [end]);
  return <span ref={ref}>{duration((end ?? now) - start)}</span>;
}

const plain = new Set(['running', 'failed', 'stalled', 'quiet']);
const noun = (count: number, name: string) => name + (count === 1 || plain.has(name) ? '' : 's');
export const plural = (count: number, name: string) => count + ' ' + noun(count, name);

type Alerts = Pick<Totals, 'approvals' | 'questions' | 'failed' | 'stalled'>;

/** Names each rise in work that needs the user, once. Empty until `ready`, so the first load stays silent. */
export function useNews({ approvals, questions, failed, stalled }: Alerts, ready = true) {
  const seen = useRef<number[] | null>(null);
  const [news, tell] = useState('');
  useEffect(() => {
    if (!ready) return;
    const counts = [approvals, questions, failed, stalled];
    const before = seen.current ?? counts;
    seen.current = counts;
    const names = ['approval', 'question', 'failed', 'stalled'];
    const risen = names.flatMap((name, i) => counts[i] > before[i] ? [plural(counts[i], name)] : []);
    tell(risen.length ? 'Needs attention: ' + risen.join(', ') : '');
  }, [approvals, questions, failed, stalled, ready]);
  return news;
}

interface CapsuleProps {
  counts: Alerts & Pick<Totals, 'running' | 'workflows' | 'quiet'>;
  busy: boolean;
  open: boolean;
  onOpen: () => void;
}

export function Capsule({ counts, busy, open, onOpen }: CapsuleProps) {
  const workers = useHeld(counts.running, busy, createDropHysteresis);
  const workflows = useHeld(counts.workflows, busy, createDropHysteresis);
  const loud = [
    { count: open ? counts.running : workers, name: 'running' },
    { count: open ? counts.workflows : workflows, name: 'workflow' },
    { count: counts.approvals, name: 'approval' },
    { count: counts.questions, name: 'question' },
    { count: counts.failed, name: 'failed' },
    { count: counts.stalled, name: 'stalled' },
  ].filter(item => item.count);
  // Quiet work shows only when the capsule would otherwise vanish.
  const parts = loud.length || !counts.quiet ? loud : [{ count: counts.quiet, name: 'quiet' }];
  const description = parts.map(({ count, name }) => plural(count, name === 'running' ? 'running worker' : name)).join(', ');
  return <div className="wt-lane">
    <button type="button" className="wt-capsule" hidden={!parts.length}
      aria-label={'Open orchestration tree, ' + description} title={description}
      aria-expanded={open} aria-haspopup="dialog" onClick={onOpen}
      onKeyDown={event => {
        if (event.key === 'ArrowDown') { event.preventDefault(); onOpen(); }
      }}>
      <span className="wt-surface">
        {parts.map(({ count, name }) => <span key={name} className="wt-part" data-status={name} data-alert={isAlert(name) || undefined}>
          {(name === 'running' || name === 'quiet') && <span className="wt-dot" data-status={name} />}
          <strong>{count}</strong> <span className="wt-label">{noun(count, name)}</span>
        </span>)}
        <span className="wt-expand"><Glyph name="chevron" /></span>
      </span>
    </button>
  </div>;
}

export function Breadcrumbs({ items, threadId, go }: {
  items: readonly Activity[]; threadId: string | null; go: (id: string) => void;
}) {
  const trail = siblings(items, threadId);
  if (!trail) return null;
  const { current, previous, next, parent, index, total } = trail;
  return <nav className="wt-crumbs" aria-label="Worker ancestry">
    <button type="button" className="wt-parent" title={parent.title}
      onClick={() => parent.threadId && go(parent.threadId)}><span>{parent.title}</span></button>
    <Glyph name="next" />
    <strong aria-current="page" title={current.title}>{current.title}</strong>
    {total > 1 && <span className="wt-steps" role="group" aria-label={`Worker ${index + 1} of ${total} in ${parent.title}`}>
      <button type="button" aria-label="Previous worker" title={previous?.title}
        onClick={() => previous?.threadId && go(previous.threadId)}><Glyph name="previous" /></button>
      <span>{index + 1} of {total}</span>
      <button type="button" aria-label="Next worker" title={next.title}
        onClick={() => next.threadId && go(next.threadId)}><Glyph name="next" /></button>
    </span>}
  </nav>;
}
