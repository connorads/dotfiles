import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createDropHysteresis, createSteadyStatus, type HeldValue } from '../chip/motion';
import { siblings, type Activity, type StatusText, type Totals } from './activity';
import { formatElapsed } from './timers';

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

const glyphs = { chevron: 'M3 4.5 6 7.5 9 4.5', close: 'M2.5 2.5l7 7M9.5 2.5l-7 7' };

export function Glyph({ name }: { name: keyof typeof glyphs }) {
  return <svg className="wt-glyph" viewBox="0 0 12 12" aria-hidden="true"><path d={glyphs[name]} /></svg>;
}

export function Status({ value }: { value: StatusText }) {
  const shown = useHeld(value, false, initial => createSteadyStatus(initial, performance.now(), {
    urgent: status => ['approval', 'question', 'failed'].includes(status),
  }));
  return <span className="wt-status" data-status={shown}>{shown}</span>;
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
  return <span ref={ref}>{formatElapsed((end ?? now) - start)}</span>;
}

interface CapsuleProps {
  counts: Pick<Totals, 'running' | 'workflows' | 'approvals' | 'questions' | 'failed'>;
  busy: boolean;
  open: boolean;
  onOpen: () => void;
}

export function Capsule({ counts, busy, open, onOpen }: CapsuleProps) {
  const workers = useHeld(counts.running, busy, createDropHysteresis);
  const workflows = useHeld(counts.workflows, busy, createDropHysteresis);
  const parts = [
    { count: open ? counts.running : workers, name: 'worker' },
    { count: open ? counts.workflows : workflows, name: 'workflow' },
    { count: counts.approvals, name: 'approval' },
    { count: counts.questions, name: 'question' },
    { count: counts.failed, name: 'failed' },
  ].filter(item => item.count).map(item => ({
    ...item, label: item.name + (item.count > 1 && item.name !== 'failed' ? 's' : ''),
  }));
  const description = parts.map(part => part.count + ' ' + part.label).join(', ');
  return <div className="wt-lane">
    <button type="button" className="wt-capsule" hidden={!parts.length}
      aria-label={'Open orchestration tree, ' + description} title={description}
      aria-expanded={open} aria-haspopup="dialog" onClick={onOpen}
      onKeyDown={event => {
        if (event.key === 'ArrowDown') { event.preventDefault(); onOpen(); }
      }}>
      {parts.map(({ count, label, name }) => <span key={name} data-kind={name}>
        <strong>{count}</strong> <span>{label}</span>
      </span>)}
      <span className="wt-expand"><Glyph name="chevron" /></span>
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
    <button type="button" onClick={() => parent.threadId && go(parent.threadId)}>{parent.title}</button>
    <span aria-hidden="true">›</span><strong aria-current="page">{current.title}</strong>
    {total > 1 && <>
      <button type="button" aria-label="Previous worker" title={previous?.title}
        onClick={() => previous?.threadId && go(previous.threadId)}>‹</button>
      {index + 1}/{total}
      <button type="button" aria-label="Next worker" title={next.title}
        onClick={() => next.threadId && go(next.threadId)}>›</button>
    </>}
  </nav>;
}
