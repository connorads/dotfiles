import { useLayoutEffect, useRef, useState } from 'react';
import { buildTree, capsuleView, type Activity } from './activity';
import { Breadcrumbs, Capsule } from './capsule';
import { QuickPeek } from './peek';
import { runRows, type Run } from './snapshot';
import { OrchestrationTree } from './tree';
import '../chip/elevation.css';
import './app.css';

const project = { projectId: 'demo', projectName: 'Demo' };

/** A run in its second phase, with one approval, one quiet worker and one whose events cannot be read. */
function releaseRun(now: number): Activity[] {
  const call = (label: string, index: number, finished: boolean) => ({
    id: 'call-' + index, label, childThreadId: 'worker-' + index, status: finished ? 'succeeded' as const : 'running' as const,
    startedAt: now - 1420000 + index * 48000, finishedAt: finished ? now - 700000 + index * 9000 : null, error: null,
  });
  const run: Run = {
    id: 'release', name: 'Prepare the release', status: 'running', startedAt: now - 1482000, finishedAt: null, error: null,
    currentPhase: 'Verify', unphasedCalls: [],
    phases: [
      { title: 'Prepare', detail: 'Generate everything the release ships.', calls:
        ['Check package exports', 'Update release notes', 'Rebuild search index', 'Generate API reference'].map((label, i) => call(label, i, true)) },
      { title: 'Verify', detail: 'Test the built package before it is published.', calls:
        ['Verify keyboard bindings', 'Review text contrast', 'Validate distribution files', 'Publish preview', 'Run browser tests',
          'Test upgrade path', 'Check translated strings', 'Audit dependencies'].map((label, i) => call(label, i + 4, i < 3)) },
      { title: 'Announce', detail: null, calls: [] },
    ],
  };
  return runRows('owner', run).map(row => ({
    ...row, ...project, last: row.kind === 'worker' ? now - (row.title === 'Run browser tests' ? 285000 : 16000) : null,
    approvals: row.title === 'Publish preview' ? 1 : 0, eventUnreadable: row.title === 'Audit dependencies',
  }));
}

function sample(now: number): Activity[] {
  const plain: Activity = {
    ...project, id: 'nightly', title: 'Nightly link check', threadId: 'nightly', kind: 'automation', parentId: null, runId: 'nightly',
    state: 'failed', start: now - 384000, end: now - 320000, last: null, approvals: 0, questions: 0, requests: 0,
    error: 'Link check failed.\nMissing page /guide/quick-start\nReferenced by docs/index.md at line 28.',
  };
  const group: Activity = {
    ...plain, id: 'codemode/tidy', title: 'Code Mode: Tidy imports', threadId: 'tidy', kind: 'codemode', runId: null, state: 'running', start: null, end: null, error: null,
  };
  const helper: Activity = { ...group, id: 'thread/lint', title: 'Sort package imports', threadId: 'lint', kind: 'worker', parentId: group.id, start: now - 95000, last: now - 4000 };
  return [...releaseRun(now), group, helper, { ...helper, id: 'thread/unused', title: 'Remove unused exports', threadId: 'unused' }, plain];
}

type View = 'tree' | 'peek' | null;

/** Synthetic activity in the real components. `initialView` picks what starts open, and the capsule opens `opens`. */
export function ActivityPreview({ initialOpen = true, initialView = initialOpen ? 'tree' : null, opens = 'tree' }: {
  initialOpen?: boolean; initialView?: View; opens?: 'tree' | 'peek';
}) {
  const [items] = useState(() => sample(Date.now()));
  const [thread, go] = useState('owner');
  const [view, show] = useState<View>(null);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
  const [draft, write] = useState('');
  const page = useRef<HTMLDivElement>(null);
  const anchor = useRef<HTMLElement>(null);
  const tree = buildTree(items, Date.now(), dismissed);
  const counts = capsuleView(tree, thread);
  // The card measures the capsule, so both open once it is on the page.
  useLayoutEffect(() => {
    anchor.current = page.current?.querySelector<HTMLElement>('.wt-capsule') ?? null;
    show(initialView);
  }, [initialView]);
  const shared = {
    tree, thread, project: project.projectId, draft: { threadId: thread, projectId: project.projectId }, close: () => show(null), go,
    dismiss: (id: string) => setDismissed(current => new Set([...current, id])),
    fix: async (text: string) => { write(value => [value, text].filter(Boolean).join('\n\n')); return 'staged' as const; },
  };
  return <div className="wt-preview" ref={page}>
    <Breadcrumbs items={items} threadId={thread} go={go} />
    <Capsule counts={counts?.counts ?? buildTree([], 0).counts} place={counts?.place} also={counts?.also} busy={true} open={view !== null}
      onOpen={capsule => { anchor.current = capsule; show(opens); }} />
    <textarea aria-label="Message" value={draft} placeholder="Reply to thread…" onChange={event => write(event.target.value)} />
    {view === 'tree' && <OrchestrationTree {...shared} restore={() => setDismissed(new Set())} />}
    {view === 'peek' && <QuickPeek {...shared} anchor={anchor.current} seeAll={() => show('tree')} />}
  </div>;
}
