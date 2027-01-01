import { useState } from 'react';
import { AppPanel } from '../bb-codemode/src/embedded/deck.tsx';
import { ApprovalCard } from './approval-card.tsx';
import { RunCard } from '../bb-codemode/src/run-card.tsx';
import type { RunView } from '../bb-codemode/contracts.ts';
import './app.css';
import './preview.css';

const rows = [
  'Keep the search field focused',
  'Align the review controls',
  'Preserve drafts after refresh',
  'Check the empty state',
];
const pages = [
  '<header><b>Issue triage</b><button onclick="document.body.classList.toggle(\'filtered\')">Open only</button></header>' +
    rows
      .map(
        (r, i) =>
          '<label><input type="checkbox"><code>UI-' +
          (108 - i) +
          '</code><span>' +
          r +
          '</span><small>' +
          (i % 2 ? 'Review' : 'Open') +
          '</small></label>',
      )
      .join(''),
  '<header><b>Review draft</b><small># release</small></header><textarea aria-label="Draft">The review is ready. Please check the new search controls on mobile.</textarea>',
  '<header><b>Worktree changes</b><small>src/list.ts</small></header><pre>- const size = 10\n+ const size = 25\n+ const page = 1</pre>',
];
const style = `<style>body{margin:0;padding:16px;font:15px system-ui;color:#222}body.dark{color:#eee}header,label{display:flex;align-items:center;gap:12px;padding:12px;border-bottom:1px solid #8884}span{flex:1}code{color:#888}small,button{margin-left:auto;border-radius:6px;padding:4px 8px;background:#8882}button,textarea{border:1px solid #8885;color:inherit}textarea{width:100%;height:130px;box-sizing:border-box;font:inherit;background:transparent;padding:10px;margin-top:8px}.filtered label:nth-of-type(even){display:none}</style>
<script>
const rpc=(method,id,params)=>parent.postMessage({jsonrpc:'2.0',method,id,params},'*');
addEventListener('message',e=>{
 if(e.source!==parent)return;
 const m=e.data;
 const ctx=m.result?.hostContext??m.params;
 if(ctx?.theme)document.body.classList.toggle('dark',ctx.theme==='dark');
 if(m.id===1){
  rpc('ui/notifications/initialized');
  new ResizeObserver(()=>rpc('ui/notifications/size-changed',undefined,{height:document.body.offsetHeight})).observe(document.body);
 }
});
addEventListener('load',()=>rpc('ui/initialize',1,{}));
</script>`;
const apps = ['triage', 'draft', 'changes'].map((name, i) => ({
  name,
  id: String(i),
  uri: 'ui://review/' + name,
  result: { content: [] },
  input: {},
  tools: [name],
}));
function sample(now: number): RunView {
  return {
    id: 'sample',
    originThreadId: 'sample',
    projectId: null,
    environmentId: null,
    status: 'running',
    label: 'Triage issues and review changes',
    phase: 'Review',
    backgrounded: true,
    startedAt: now - 1250000,
    updatedAt: now,
    finishedAt: null,
    returnBytes: null,
    spilledPath: null,
    error: null,
    logs: [],
    calls: [],
    extras: {
      apps,
      delta: ['+ issues (more: search)'],
      repair: {
        before: { limit: '25', cwd: 'src' },
        after: { limit: 25, workdir: 'src' },
        rulesApplied: ['limit to integer', 'cwd to workdir'],
      },
      scratch: {
        state: 'warm',
        expires: now + 1620000,
        bytes: 1434,
        bindings: [
          { name: 'issues', type: 'array' },
          { name: 'filters', type: 'object' },
        ],
      },
      files: ['src/list.ts', 'src/list.test.ts', 'docs/search.md'].map((path, i) => {
        const added = [12, 8, 2][i];
        const removed = [3, 0, 1][i];
        return {
          branch: 'review',
          path,
          added,
          removed,
          partial: false,
          revision: i,
        };
      }),
    },
  };
}

export function CodeModePreview() {
  const [now] = useState(Date.now);
  const [run, setRun] = useState(() => sample(now));
  const [decision, setDecision] = useState('');
  return (
    <div className="cm-preview">
      <RunCard
        run={run}
        now={now}
        loadApps={async () => apps}
        loadPatch={async (_, path) => {
          const file = run.extras?.files.find(f => f.path === path);
          if (!file) return null;
          return [
            '@@ -1,' + file.removed + ' +1,' + file.added + ' @@',
            ...Array.from({ length: file.removed }, (_, n) => '- item ' + n),
            ...Array.from({ length: file.added }, (_, n) => '+ result ' + n),
          ].join('\n');
        }}
        evict={async () => {
          if (!run.extras?.scratch) return false;
          setRun({ ...run, extras: { ...run.extras, scratch: { ...run.extras.scratch, state: 'cleared' } } });
          return true;
        }}
        progress={
          <span className="cm-seg-bar">
            {['done', 'done', 'active', 'upcoming'].map((state, i) => (
              <span className="cm-seg" data-state={state} key={i} />
            ))}
          </span>
        }
        openPanel={() => true}
        request={async (id) => ({
          contents: [{ uri: apps[Number(id)].uri, mimeType: 'text/html', text: style + pages[Number(id)] }],
        })}
      >
        {decision ? (
          <div className="cm-note-row">
            {decision}
            <button type="button" className="cm-ghost-btn" onClick={() => setDecision('')}>
              Reset
            </button>
          </div>
        ) : (
          <ApprovalCard
            interaction={{
              id: 'sample',
              threadId: 'sample',
              title: 'Review issue update',
              createdAt: now - 822000,
              expiresAt: now + 78000,
              payload: {
                kind: 'approval',
                connectionName: 'Example',
                connectionId: 'sample',
                appId: 'issues',
                appName: 'Issues',
                tool: 'updateIssue',
                arguments: { issue: 'UI-108', state: 'In review' },
              },
            }}
            submit={async (value) =>
              setDecision(
                typeof value === 'object' && value && 'action' in value && value.action === 'deny'
                  ? 'Denied'
                  : 'Approved',
              )
            }
            cancel={async () => setDecision('Cancelled')}
          />
        )}
      </RunCard>
      <AppPanel threadId="sample" />
    </div>
  );
}
