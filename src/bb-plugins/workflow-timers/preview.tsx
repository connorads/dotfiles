import { useState } from 'react';
import { buildTree, capsuleView, type Activity } from './activity';
import { Breadcrumbs, Capsule } from './capsule';
import { OrchestrationTree } from './tree';
import '../chip/elevation.css';
import './app.css';

function sample(now: number): Activity[] {
  const root: Activity = {
    id: 'release', title: 'Prepare the release', threadId: 'owner', kind: 'workflow', parentId: null,
    state: 'running', start: now - 1482000, last: null, end: null, error: null, approvals: 0, questions: 0, requests: 0,
    runId: 'release', projectId: 'demo', projectName: 'Demo',
  };
  const names = ['Check package exports', 'Update release notes', 'Publish preview', 'Verify keyboard bindings',
    'Rebuild search index', 'Review text contrast', 'Run browser tests', 'Generate API reference',
    'Test upgrade path', 'Check translated strings', 'Audit dependencies', 'Validate distribution files'];
  return [root, ...names.map((title, index): Activity => ({
    ...root, title, id: 'call-' + index, threadId: 'worker-' + index, parentId: root.id, kind: 'worker',
    start: now - 1420000 + index * 48000, last: now - (index === 6 ? 285000 : 16000),
    approvals: index === 2 ? 1 : 0,
  })), {
    ...root, id: 'automation', runId: 'nightly', title: 'Nightly link check', threadId: 'nightly', kind: 'automation', state: 'failed',
    start: now - 384000, end: now - 320000, error: 'Link check failed.\nMissing page /guide/quick-start\nReferenced by docs/index.md at line 28.',
  }];
}

export function ActivityPreview({ initialOpen = true }: { initialOpen?: boolean }) {
  const [items] = useState(() => sample(Date.now()));
  const [thread, go] = useState('owner');
  const [open, show] = useState(initialOpen);
  const [draft, write] = useState('');
  const tree = buildTree(items, Date.now());
  const view = capsuleView(tree, thread);
  return <div className="wt-preview">
    <Breadcrumbs items={items} threadId={thread} go={go} />
    <Capsule counts={view?.counts ?? buildTree([], 0).counts} place={view?.place} also={view?.also} busy={true} open={open} onOpen={() => show(true)} />
    <textarea aria-label="Message" value={draft} placeholder="Reply to thread…" onChange={event => write(event.target.value)} />
    {open && <OrchestrationTree tree={tree} thread={thread} project="demo" draft={{ threadId: thread, projectId: 'demo' }} close={() => show(false)} go={go}
      fix={async text => { write(value => [value, text].filter(Boolean).join('\n\n')); return 'staged'; }} />}
  </div>;
}
