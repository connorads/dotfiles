import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createDropHysteresis, createSteadyStatus, type HeldValue } from '../chip/motion';
import { isAlert, siblings, type Activity, type CapsuleView, type StatusText, type Totals } from './activity';

/** A new `scope` drops whatever is still held, because it described something else. */
function useHeld<T>(value: T, busy: boolean, create: (initial: T) => HeldValue<T> & {
  see(value: T, now: number, busy: boolean): T;
}, scope?: string) {
  const machine = useMemo(() => create(value), [scope]);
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
  clock: 'M6 3.5V6l1.75 1.25M10.5 6a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0',
};

export function Glyph({ name }: { name: keyof typeof glyphs }) {
  return <svg className="wt-glyph" viewBox="0 0 12 12" aria-hidden="true"><path d={glyphs[name]} /></svg>;
}

/** `note` belongs to `value`, so it stays hidden while an earlier status is still held on screen. */
export function Status({ value, note }: { value: StatusText; note?: string | null }) {
  const shown = useHeld(value, false, initial => createSteadyStatus(initial, performance.now(), {
    urgent: status => ['approval', 'question', 'request', 'failed'].includes(status),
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

type Alerts = Pick<Totals, 'approvals' | 'questions' | 'requests' | 'failed' | 'stalled'>;

/** Names each rise in work that needs the user, once. Empty until `ready`, so the first load stays silent. */
export function useNews({ approvals, questions, requests, failed, stalled }: Alerts, ready = true) {
  const seen = useRef<number[] | null>(null);
  const [news, tell] = useState('');
  useEffect(() => {
    if (!ready) return;
    const counts = [approvals, questions, requests, failed, stalled];
    const before = seen.current ?? counts;
    seen.current = counts;
    const names = ['approval', 'question', 'request', 'failed', 'stalled'];
    const risen = names.flatMap((name, i) => counts[i] > before[i] ? [plural(counts[i], name)] : []);
    tell(risen.length ? 'Needs attention: ' + risen.join(', ') : '');
  }, [approvals, questions, requests, failed, stalled, ready]);
  return news;
}

interface CapsuleProps {
  counts: Alerts & Pick<Totals, 'running' | 'workflows' | 'quiet'>;
  /** Where the counted work is. Work in the thread on screen needs no label. */
  place?: CapsuleView['place'];
  also?: CapsuleView['also'];
  /** Some of the activity could not be read, or the last read failed. */
  stale?: boolean;
  busy: boolean;
  open: boolean;
  /** Receives the capsule, so a quick peek can sit above it. */
  onOpen: (capsule: HTMLElement) => void;
}

/** Takes no space when there is nothing to show. */
export function Capsule({ counts, place = 'here', also = null, stale = false, busy, open, onOpen }: CapsuleProps) {
  const workers = useHeld(counts.running, busy, createDropHysteresis, place);
  const workflows = useHeld(counts.workflows, busy, createDropHysteresis, place);
  const loud = [
    { count: open ? counts.running : workers, name: 'running' },
    { count: open ? counts.workflows : workflows, name: 'workflow' },
    { count: counts.approvals, name: 'approval' },
    { count: counts.questions, name: 'question' },
    { count: counts.requests, name: 'request' },
    { count: counts.failed, name: 'failed' },
    { count: counts.stalled, name: 'stalled' },
  ].filter(item => item.count);
  // Quiet work shows only when the capsule would otherwise vanish.
  const parts = loud.length || !counts.quiet ? loud : [{ count: counts.quiet, name: 'quiet' }];
  if (!parts.length) return null;
  const description = parts.map(({ count, name }) => plural(count, name === 'running' ? 'running worker' : name)).join(', ') +
    (place === 'elsewhere' ? ' in other threads' : '') +
    (also ? ', ' + also.count + (also.count === 1 ? ' needs' : ' need') + ' attention in other threads' : '') +
    (stale ? ', some activity unavailable' : '');
  return <div className="wt-lane">
    <button type="button" className="wt-capsule"
      aria-label={'Open orchestration tree, ' + description} title={description}
      aria-expanded={open} aria-haspopup="dialog" onClick={event => onOpen(event.currentTarget)}
      onKeyDown={event => {
        if (event.key === 'ArrowDown') { event.preventDefault(); onOpen(event.currentTarget); }
      }}>
      <span className="wt-surface">
        {parts.map(({ count, name }) => <span key={name} className="wt-part" data-status={name} data-alert={isAlert(name) || undefined}>
          {(name === 'running' || name === 'quiet') && <span className="wt-dot" data-status={name} />}
          <strong>{count}</strong> <span className="wt-label">{noun(count, name)}</span>
        </span>)}
        {also && <span className="wt-part wt-also" data-status={also.status} data-alert><strong>{also.count}</strong> <span className="wt-label">elsewhere</span></span>}
        {place === 'elsewhere' && <span className="wt-part wt-place"><span className="wt-label">elsewhere</span></span>}
        {stale && <span className="wt-part wt-stale"><Glyph name="clock" /><span className="wt-label">stale</span></span>}
        <span className="wt-expand"><Glyph name="chevron" /></span>
      </span>
    </button>
  </div>;
}

/** Stands in for the capsule when a read failed and nothing else can show. Without it, a fault would look like an idle workspace. */
export function Outage({ loaded, retrying, retry }: { loaded: boolean; retrying: boolean; retry: () => void }) {
  const text = loaded ? 'Some activity unavailable' : 'Activity unavailable';
  return <div className="wt-lane">
    <button type="button" className="wt-capsule wt-outage" aria-label={text + '. Retry'} onClick={retry}>
      <span className="wt-surface">
        <span className="wt-part"><span className="wt-label">{text}</span></span>
        <span className="wt-part"><strong>{retrying ? 'Retrying\u2026' : 'Retry'}</strong></span>
      </span>
    </button>
  </div>;
}

export function Breadcrumbs({ items, lineage = [], threadId, go }: {
  items: readonly Activity[];
  /** The finished run around this thread, once it has left the activity. */
  lineage?: readonly Activity[];
  threadId: string | null; go: (id: string) => void;
}) {
  const trail = siblings(items, threadId) ?? siblings(lineage, threadId);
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
