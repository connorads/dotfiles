import { useId, useLayoutEffect, useRef, useState } from 'react';
import {
  canDismiss, failureDraft, owner, peekView, repairPlan, visibleRows, waitingOn, type Draft, type Row, type Tree,
} from './activity';
import { copyText, destination, primaryAction, silentFor, type Fix } from './actions';
import { Glyph, plural, Status } from './capsule';

interface PeekProps {
  tree: Tree;
  partial?: boolean;
  /** The capsule the card sits above. */
  anchor: HTMLElement | null;
  thread: string | null;
  draft: Draft | null;
  close: () => void;
  seeAll: () => void;
  go: (id: string) => void;
  fix: Fix;
  dismiss: (id: string) => void;
}

const none: ReadonlySet<string> = new Set();
const gap = 6;
const edge = 8;
/** Below this much space, as on a landscape phone, the card covers the capsule instead of shrinking. */
const roomy = 280;

/** Places the card above the capsule, and keeps the last place once the capsule has gone. */
function place(card: HTMLElement, anchor: HTMLElement | null) {
  if (!anchor?.isConnected) return;
  const box = anchor.getBoundingClientRect();
  const { clientWidth, clientHeight } = document.documentElement;
  const left = Math.max(edge, Math.min(box.left, clientWidth - card.offsetWidth - edge));
  const bottom = box.top < roomy ? edge : clientHeight - box.top + gap;
  card.style.setProperty('--wt-left', left + 'px');
  card.style.setProperty('--wt-bottom', bottom + 'px');
}

function running({ workflows, running, quiet }: Tree['counts']) {
  return [
    workflows && plural(workflows, 'workflow'), running && plural(running, 'running'), !running && quiet && plural(quiet, 'quiet'),
  ].filter(Boolean).join(' \u00b7 ');
}

/** A glance at what needs the user, each with one action. The tree holds everything else. */
export function QuickPeek({ tree, partial, anchor, thread, draft, close, seeAll, go, fix, dismiss }: PeekProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [held, hold] = useState<readonly (string | null)[]>([]);
  const [feedback, report] = useState('');
  const attempt = useRef(0);
  const uid = useId();
  const { slots, more, here } = peekView(tree, thread, held);
  const ids = slots.map(row => row?.id ?? null);
  // The card rests on the capsule, so a gap above every row can close without moving one.
  const top = slots.findIndex(row => row !== null);
  const rows = top < 0 ? [] : slots.slice(top);
  const byId = new Map(visibleRows(tree, 'All', none).map(row => [row.id, row]));
  const parentOf = (row: Row) => owner(row, ({ parentId }) => parentId === null ? undefined : byId.get(parentId));
  const summary = running(tree.counts);
  const notice = feedback || (partial && 'Some activity is unavailable. Retrying\u2026');
  useLayoutEffect(() => hold(ids), [ids.join('\n')]);

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const trigger = document.activeElement;
    if (element.showModal) element.showModal();
    else element.open = true;
    element.focus();
    const move = () => place(element, anchor);
    move();
    window.addEventListener('resize', move);
    window.visualViewport?.addEventListener('resize', move);
    return () => {
      window.removeEventListener('resize', move);
      window.visualViewport?.removeEventListener('resize', move);
      element.close?.();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    };
  }, [anchor]);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    // The composer can grow while the card is open, and a resolved row takes its focused button with it.
    place(element, anchor);
    if (!element.contains(document.activeElement)) element.focus();
  });

  async function act(row: Row) {
    if (waitingOn(row) || row.status !== 'failed') {
      const { threadId } = destination(row, parentOf(row));
      close();
      if (threadId) go(threadId);
      return;
    }
    const plan = repairPlan(row, draft);
    const own = ++attempt.current;
    const result = await fix(failureDraft(row), plan);
    if (result === 'staged') close();
    else if (own === attempt.current) report(result === 'copied' ? copyText(result, plan, row) : 'Copy failed. Select See all to copy the output.');
  }

  /** Where work from outside this thread belongs. */
  function context(row: Row) {
    if (here.has(row.id)) return '';
    return [parentOf(row)?.title, row.projectName].filter(Boolean).join(' \u00b7 ');
  }

  return <dialog className="wt-peek" ref={dialog} tabIndex={-1} aria-modal="true" aria-labelledby={uid + 'title'}
    onCancel={close} onClick={event => { if (event.target === dialog.current) close(); }}
    onKeyDown={event => {
      // BB must not act behind a modal.
      event.stopPropagation();
      if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
      event.preventDefault();
      close();
    }}>
    <header>
      <h2 id={uid + 'title'}>{rows.length ? 'Needs you' : 'Nothing needs you'}</h2>
      <button type="button" className="wt-close" aria-label="Close" onClick={close}><Glyph name="close" /></button>
    </header>
    {/* Above the rows, so a message never moves their buttons. */}
    <div className="wt-notice" role="status">{notice && <p>{notice}</p>}</div>
    {rows.length > 0 && <ul>
      {rows.map((row, i) => {
        if (!row) return <li key={'empty' + i} className="wt-vacant">No longer needs you</li>;
        const where = context(row);
        return <li key={row.id}>
          <h3 id={uid + i} className="wt-title">{row.title}</h3>
          <p>
            <span className="wt-dot" data-status={row.status} />
            <Status value={row.status} note={silentFor(row)} />
            {where && <span className="wt-path">{where}</span>}
          </p>
          <div className="wt-actions">
            <button type="button" aria-describedby={uid + i} onClick={() => void act(row)}>
              {primaryAction(row, parentOf(row), repairPlan(row, draft))}
            </button>
            {canDismiss(row) && !waitingOn(row) && <button type="button" aria-describedby={uid + i}
              onClick={() => { dismiss(row.id); report('Dismissed ' + row.title); }}>Dismiss</button>}
          </div>
        </li>;
      })}
    </ul>}
    <footer>
      <p>
        {more > 0 && <strong>{more + (more === 1 ? ' more needs you' : ' more need you')}</strong>}
        {summary && <span>{summary}</span>}
      </p>
      <button type="button" onClick={seeAll}>See all</button>
    </footer>
  </dialog>;
}
