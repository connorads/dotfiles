import { expect, test } from 'vitest';
import {
  buildTree, canDismiss, capsuleView, failureDraft, hasFlag, hereRoots, peekView, repairPlan, siblings, visibleRows, type Activity,
} from './activity';
import { mergeThreads, automationFailures, runRows, runsSchema, automationSchema, threadTargets } from './snapshot';

const root: Activity = {
  id: 'release', parentId: null, threadId: 'owner', kind: 'workflow', title: 'Release',
  state: 'running', start: 0, end: null, last: null, error: null, approvals: 0, questions: 0, requests: 0, runId: null, projectId: null, projectName: null,
};
const child: Activity = { ...root, id: 'build', threadId: 'builder', parentId: root.id, kind: 'worker' };
const blocked = { ...child, id: 'publish', parentId: child.id, threadId: 'publisher', approvals: 2, last: 0 };
const quiet = { ...child, id: 'check', threadId: 'checker', last: 0 };
const failed: Activity = { ...root, id: 'failed', kind: 'automation', state: 'failed', error: 'Bad output' };

test('folded branches keep disjoint worker totals and count individual approvals', () => {
  const tree = buildTree([blocked, quiet, root, child, failed], 601000);
  expect(tree.counts).toMatchObject({ workflows: 1, running: 1, approvals: 2, quiet: 1, failed: 1 });
  const rows = visibleRows(tree, 'All', new Set([root.id]));
  expect(rows.map(row => row.id)).toEqual(['failed', 'release']);
  expect(rows[1].counts).toMatchObject({ approvals: 2, quiet: 1, stalled: 1, failed: 0 });
  expect(visibleRows(tree, 'Attention', new Set([root.id])).map(row => row.id)).toEqual(['failed', 'check', 'publish']);
  expect(visibleRows(tree, 'Workflows', new Set()).map(row => row.id)).toEqual(['release', 'check', 'build', 'publish']);
});

test('waiting then failed roots lead, and healthy roots keep their order', () => {
  const later = { ...root, id: 'later' };
  const asking: Activity = { ...root, id: 'asking', kind: 'thread', questions: 1 };
  expect(buildTree([root, later, failed, asking], 0).roots.map(row => row.id)).toEqual(['asking', 'failed', 'release', 'later']);
});

test('quiet starts at two minutes, stalls at ten and never guesses missing timestamps', () => {
  for (const [time, status] of [[119999, 'running'], [120000, 'quiet'], [600000, 'stalled']] as const) {
    expect(buildTree([quiet], time).roots[0].status).toBe(status);
  }
  expect(buildTree([child], 900000).counts.quiet).toBe(0);
});

test('breadcrumbs follow known thread IDs across siblings and wrap', () => {
  expect(siblings([root, child, quiet], 'builder')).toMatchObject({ parent: root, previous: quiet, next: quiet });
  expect(siblings([root, child], 'owner')).toBeNull();
});

test('repair prompts keep bounded quoted diagnostics, strip terminal escapes and never embed directives as instructions', () => {
  const draft = failureDraft({ ...failed, error: 'bad\u001b[0m\n::command\n' + 'x'.repeat(8000) + 'END' });
  expect(draft.length).toBeLessThan(2600);
  expect(draft).toContain('> bad\n> ::command');
  expect(draft).toContain('END');
});

test('matches stock run views with phases, missing worker IDs and unphased calls', () => {
  const call = { id: 'a', childThreadId: 'builder', startedAt: 20, finishedAt: null, error: null, status: 'running', label: 'Bundle' };
  const { runs } = runsSchema.parse({ runs: [{
    ...call, id: 'release', name: 'Release', phases: [{ title: 'Build', calls: [call] }],
    unphasedCalls: [{ ...call, id: 'b', status: 'failed', error: 'No host', childThreadId: null }],
  }] });
  const rows = runRows('owner', runs[0]);
  expect(rows.map(row => row.kind)).toEqual(['workflow', 'phase', 'worker', 'worker']);
  expect(rows.map(row => row.threadId)).toEqual(['owner', null, 'builder', 'owner']);
  expect(rows[3].error).toBe('No host');
  expect(rows.map(row => row.parentId)).toEqual([null, rows[0].id, rows[1].id, rows[0].id]);
});

const call = (id: string, status: string, change: object = {}) =>
  ({ id, label: id, childThreadId: id, status, startedAt: 10, finishedAt: status === 'running' || status === 'queued' ? null : 20, error: null, ...change });
const phased = (change: object = {}) => runsSchema.parse({ runs: [{
  id: 'release', name: 'Release', status: 'running', startedAt: 0, finishedAt: null, error: null, currentPhase: 'Test', unphasedCalls: [],
  phases: [
    { title: 'Build', detail: 'Compile it', calls: [call('a', 'succeeded'), call('b', 'succeeded', { startedAt: 5, finishedAt: 40 })] },
    { title: 'Test', detail: null, calls: [call('c', 'running'), call('d', 'queued', { startedAt: null })] },
    { title: 'Publish', detail: null, calls: [] },
  ], ...change,
}] }).runs[0];
const phaseRows = (change?: object) => runRows('owner', phased(change)).filter(row => row.kind === 'phase');

test('phases keep their position, span their calls and appear once they have work or are current', () => {
  expect(phaseRows()).toMatchObject([
    { title: 'Build', phase: { number: 1, detail: 'Compile it' }, state: 'succeeded', start: 5, end: 40, threadId: null },
    { title: 'Test', phase: { number: 2, detail: null }, state: 'running', start: 10, end: null },
  ]);
  // BB appends phases a script never declared, so an unstarted one says nothing about the total.
  expect(phaseRows({ currentPhase: 'Publish' }).at(-1)).toMatchObject({ title: 'Publish', phase: { number: 3 }, state: 'running' });
});

test('a phase never claims a result its calls do not support', () => {
  const broken = [{ title: 'Build', detail: null, calls: [call('a', 'succeeded'), call('b', 'failed')] }];
  expect(phaseRows({ phases: broken, currentPhase: null })[0].state).toBe('idle');
  // A phase between calls is still the current one.
  expect(phaseRows({ phases: broken, currentPhase: 'Build' })[0]).toMatchObject({ state: 'running', end: null });
  expect(phaseRows({ phases: broken, currentPhase: 'Build', status: 'failed' })[0].state).toBe('idle');
});

test('phase rows add no counts of their own, and their workers still roll up to the run', () => {
  const rows = runRows('owner', phased()).map(row => row.threadId === 'c' ? { ...row, approvals: 1 } : row);
  const tree = buildTree(rows, 0);
  expect(tree.counts).toMatchObject({ workflows: 1, running: 0, approvals: 1, failed: 0 });
  expect(tree.roots[0].children.map(row => [row.title, row.counts.approvals])).toEqual([['Build', 0], ['Test', 1]]);
  expect(visibleRows(tree, 'Attention', new Set()).map(row => row.title)).toEqual(['c']);
});

test('breadcrumbs skip phases, so the pager covers the whole run', () => {
  const rows = runRows('owner', phased());
  expect(siblings(rows, 'c')).toMatchObject({ parent: { id: 'release' }, previous: { title: 'b' }, next: { title: 'd' }, index: 2, total: 4 });
});

test('the owner of a phased run keeps its own requests, apart from a call that borrows its thread', () => {
  const rows = runRows('owner', phased({ phases: [{ title: 'Build', detail: null, calls: [call('a', 'running', { childThreadId: null })] }] }));
  expect([...threadTargets(rows).keys()]).toEqual([]);
});

test('a worker whose events cannot be read is unknown, never quiet or stalled', () => {
  const unread = { ...quiet, eventUnreadable: true };
  const tree = buildTree([unread], 601000);
  expect(tree.roots[0]).toMatchObject({ status: 'unknown', silence: null });
  expect(tree.counts).toMatchObject({ running: 1, quiet: 0, stalled: 0 });
  expect(buildTree([{ ...unread, approvals: 1 }], 0).roots[0].status).toBe('approval');
});

test('a dismissed run leaves with its settled workers, but live work and requests below it stay', () => {
  const items: Activity[] = [{ ...root, state: 'failed' }, { ...child, state: 'failed', runId: 'release' },
    { ...child, id: 'asking', state: 'failed', runId: 'release', questions: 1 }, { ...child, id: 'stray' }, failed];
  const tree = buildTree(items, 0, new Set(['release']));
  expect(tree.roots.map(row => row.id)).toEqual(['asking', 'failed', 'stray']);
  expect(tree.counts.questions).toBe(1);
  expect(tree.dismissed).toEqual(['release']);
  expect(buildTree(items, 0, new Set(['gone'])).dismissed).toEqual([]);
  // The failed call under the run was dismissed with it. Only its question is left.
  expect(tree.roots[0].status).toBe('question');
  expect(tree.counts.failed).toBe(1);
});

test('a dismissed failure that still waits for approval counts only as the approval', () => {
  const waiting: Activity = { ...child, state: 'failed', runId: 'release', approvals: 1 };
  const before = buildTree([root, waiting], 0);
  expect(before.counts).toMatchObject({ approvals: 1, failed: 1 });
  const tree = buildTree([root, waiting], 0, new Set(['build']));
  const [row] = tree.roots[0].children;
  expect(tree.counts).toMatchObject({ approvals: 1, failed: 0 });
  expect(row.status).toBe('approval');
  expect([hasFlag(row, 'approval'), hasFlag(row, 'failed')]).toEqual([true, false]);
  expect(tree.dismissed).toEqual(['build']);
});

test('a dismissed call stays in its live run without counting, and only known failures can be dismissed', () => {
  const broken: Activity = { ...child, state: 'failed', runId: 'release' };
  const tree = buildTree([root, broken, { ...quiet, last: null }], 0, new Set(['build', 'check', 'release']));
  expect(tree.roots[0].children.map(row => row.status)).toEqual(['dismissed', 'running']);
  expect(tree.counts.failed).toBe(0);
  expect(visibleRows(tree, 'Attention', new Set())).toEqual([]);
  expect(tree.dismissed).toEqual(['build']);
  expect([broken, { ...root, state: 'failed' as const }, failed].every(canDismiss)).toBe(true);
  expect([root, { ...broken, runId: null }, { ...failed, kind: 'thread' as const }].some(canDismiss)).toBe(false);
});

const codemode = (id: string, change: object = {}) => ({ id, parentThreadId: 'owner', lifecycleOwnerThreadId: null, title: 'Code Mode: ' + id, titleFallback: null,
  status: 'active', hasPendingInteraction: false, visibility: 'visible', originPluginId: 'bb-codemode', createdAt: 0, ...change });
const origin = codemode('owner', { parentThreadId: null, title: 'Tidy imports', originPluginId: null, status: 'idle' });

test('Code Mode workers of one origin share a root row that opens the origin', () => {
  const rows = mergeThreads([], [codemode('lint'), codemode('synth', { visibility: 'hidden', parentThreadId: null, lifecycleOwnerThreadId: 'owner' }), origin]);
  expect(rows).toMatchObject([
    { kind: 'codemode', title: 'Code Mode: Tidy imports', threadId: 'owner', parentId: null, state: 'running' },
    { title: 'lint', parentId: rows[0].id }, { title: 'synth', parentId: rows[0].id },
  ]);
  expect(siblings(rows, 'lint')).toMatchObject({ parent: { threadId: 'owner' }, total: 2 });
  expect(hereRoots(buildTree(rows, 0), 'owner').map(row => row.kind)).toEqual(['codemode']);
  expect(buildTree(rows, 0).counts).toMatchObject({ running: 2, workflows: 0 });
});

test('a Code Mode group sits below its origin when that thread already has a row', () => {
  const waiting = { ...origin, hasPendingInteraction: true };
  const rows = mergeThreads([], [codemode('lint'), waiting]);
  const group = rows.find(row => row.kind === 'codemode');
  expect(group).toMatchObject({ title: 'Code Mode', parentId: 'thread/owner' });
  // Requests belong to the origin thread, never to the group that borrows its ID.
  expect(threadTargets(rows).get('owner')?.kind).toBe('thread');
});

test('the quick peek lists the most urgent work first and counts a failed run once', () => {
  const items: Activity[] = [{ ...root, state: 'failed' }, { ...child, state: 'failed', runId: 'release' }, { ...quiet, parentId: null },
    { ...child, id: 'asking', parentId: null, threadId: 'asker', questions: 1 }, { ...blocked, parentId: null }, { ...failed, threadId: 'nightly' }];
  const peek = peekView(buildTree(items, 601000), 'owner', []);
  expect(slots(peek)).toEqual(['publish', 'asking', 'release']);
  expect(peek.more).toBe(2);
  expect(peek.here).toEqual(new Set(['release', 'build']));
});

const slots = ({ slots }: ReturnType<typeof peekView>) => slots.map(row => row?.id ?? null);
const asking = (id: string): Activity => ({ ...blocked, id, parentId: null, threadId: id });

test('a refresh never moves the rows a quick peek already shows', () => {
  const tree = buildTree([failed, { ...quiet, parentId: null }, asking('late')], 601000);
  expect(slots(peekView(tree, null, ['failed', 'check', 'gone']))).toEqual(['failed', 'check', 'late']);
  // Quiet work never asks for anyone.
  expect(slots(peekView(buildTree([root, { ...quiet, last: 400000 }], 601000), null, [null, null, 'check']))).toEqual([null, null, null]);
});

test('a settled row gives its own slot to the next one waiting, and every other row keeps its slot', () => {
  const view = (held: (string | null)[], ...ids: string[]) => peekView(buildTree(ids.map(asking), 0), null, held);
  expect(slots(view([], 'a', 'b', 'c', 'd'))).toEqual(['a', 'b', 'c']);
  expect(view([], 'a', 'b', 'c', 'd').more).toBe(1);
  expect(slots(view(['a', 'b', 'c'], 'b', 'c', 'd'))).toEqual(['d', 'b', 'c']);
  expect(slots(view(['a', 'b', 'c'], 'a', 'c', 'd'))).toEqual(['a', 'd', 'c']);
  // With nothing else waiting the slot stays empty, then takes whatever arrives.
  expect(slots(view(['a', 'b', 'c'], 'a', 'c'))).toEqual(['a', null, 'c']);
  expect(slots(view(['a', null, 'c'], 'a', 'c', 'e'))).toEqual(['a', 'e', 'c']);
});

test('the quick peek grows upwards from the capsule, so a new row joins at the top', () => {
  const view = (held: (string | null)[], ...ids: string[]) => slots(peekView(buildTree(ids.map(asking), 0), null, held));
  expect(view([], 'a')).toEqual([null, null, 'a']);
  expect(view([null, null, 'a'], 'a', 'b')).toEqual([null, 'b', 'a']);
  expect(view([null, null, 'a'], 'a', 'b', 'c')).toEqual(['b', 'c', 'a']);
});

test('only surfaces failed automation summaries, including scripts without a thread', () => {
  const automation = { id: 'lint', name: 'Lint', enabled: true, lastRunStatus: 'failed', lastRunThreadId: null, lastRunAt: Date.now(), lastError: 'Lint failed' };
  const entries = [automation, { ...automation, enabled: false }, { ...automation, lastRunAt: Date.now() - 3600001 }, { ...automation, lastRunStatus: 'succeeded' }, { id: 'other', name: 'Disabled', problem: 'invalid-stored-data' }];
  const failures = automationFailures(automationSchema.parse({ automations: entries.map(automation => ({ automation })) }));
  expect(failures).toHaveLength(1);
  expect(failures[0].row).toMatchObject({ title: 'Lint', threadId: null, error: 'Lint failed' });
});

test('a failed one-off stays visible after BB disables it, but a paused schedule does not', () => {
  const automation = { id: 'once', name: 'Rotate logs', enabled: false, lastRunStatus: 'failed', lastRunAt: Date.now(), trigger: { triggerType: 'once' } };
  const read = (...items: object[]) => automationFailures(automationSchema.parse({ automations: items.map(item =>
    ({ automation: item, project: { id: 'atlas', name: 'Atlas' } })) })).map(({ row }) => row);
  expect(read(automation, { ...automation, id: 'paused', trigger: { triggerType: 'schedule' } })).toMatchObject([{ title: 'Rotate logs' }]);
  expect(read({ ...automation, lastRunStatus: 'running' }, { ...automation, lastRunAt: Date.now() - 3600001 })).toEqual([]);
});

test('joins pending worker signals exactly once, includes native children and hides unrelated hidden threads', () => {
  const thread = { id: 'builder', parentThreadId: null, lifecycleOwnerThreadId: 'owner', title: 'Build', titleFallback: null,
    status: 'active', hasPendingInteraction: true, visibility: 'hidden', originPluginId: 'workflows', createdAt: 0 };
  const threads = [thread, { ...thread, id: 'secret', originPluginId: 'unrelated' },
    { ...thread, id: 'helper', parentThreadId: 'builder', lifecycleOwnerThreadId: null, visibility: 'visible', status: 'active' }];
  const rows = mergeThreads([root, child], threads);
  expect(rows.map(item => item.id)).toEqual(['release', 'build', 'thread/helper']);
  expect(rows[2].parentId).toBe('build');
});

test('native siblings can navigate to a known parent even when it is idle', () => {
  const parent = { id: 'editor', parentThreadId: null, lifecycleOwnerThreadId: null, title: 'Review', titleFallback: null,
    status: 'idle', hasPendingInteraction: false, visibility: 'visible', originPluginId: null, createdAt: 0 };
  const helper = { ...parent, id: 'lint', parentThreadId: 'editor', title: 'Lint', status: 'active' };
  const rows = mergeThreads([], [helper, parent, { ...helper, id: 'compile' }]);
  expect(siblings(rows, 'lint')).toMatchObject({ parent: { threadId: 'editor' }, next: { threadId: 'compile' } });
});

test('one failed workflow with two failed calls counts as one failed run', () => {
  const tree = buildTree([{ ...root, state: 'failed' }, { ...quiet, state: 'failed' }, { ...child, state: 'failed' }], 0);
  expect(tree.counts.failed).toBe(1);
  expect(tree.roots[0].counts.failed).toBe(3);
  expect(visibleRows(tree, 'Attention', new Set())).toHaveLength(3);
});

test('root approvals survive alongside native helpers and unrelated failed runs, without starting queued threads', () => {
  const owner = { id: 'owner', title: 'Review', status: 'active', hasPendingInteraction: true, visibility: 'visible',
    originPluginId: null, parentThreadId: null, lifecycleOwnerThreadId: null, createdAt: 0, titleFallback: null };
  const helper = { ...owner, parentThreadId: owner.id, id: 'helper', hasPendingInteraction: false };
  const rows = mergeThreads([{ ...root, state: 'failed' }, { ...child, threadId: 'owner' }],
    [owner, helper, { ...helper, status: 'pending', id: 'queued' }]);
  expect(siblings(rows, 'helper')?.parent.title).toBe('Review');
  expect(rows.find(row => row.threadId === 'queued')?.state).not.toBe('running');
  expect(mergeThreads([], [owner])).toMatchObject([{ kind: 'thread', threadId: 'owner' }]);
  expect(mergeThreads([], [{ ...owner, status: 'pending', hasPendingInteraction: false }])).toEqual([]);
});

test('quoted short lines keep the final cause', () => {
  expect(failureDraft({ ...failed, error: 'a\n'.repeat(700) + 'ROOT CAUSE' })).toContain('> ROOT CAUSE');
});

const elsewhere: Activity = { ...root, id: 'docs', threadId: 'writer', title: 'Docs' };
const view = (items: Activity[], thread: string | null = 'owner') => capsuleView(buildTree(items, 601000), thread);

test('the capsule leaves healthy work in this thread to the banner BB already shows', () => {
  const running = { ...child, last: 601000 };
  expect(view([root, running])).toBeNull();
  expect(view([])).toBeNull();
  // The same run is news from any other thread, and from a new-thread composer.
  for (const thread of ['other', null]) {
    expect(view([root, running], thread)).toMatchObject({ place: 'elsewhere', counts: { running: 1, workflows: 1 }, also: null });
  }
  expect(view([root, running, elsewhere])).toMatchObject({ place: 'elsewhere', counts: { running: 0, workflows: 1 } });
});

test('attention here leads and hides healthy counts, while attention elsewhere becomes one count', () => {
  expect(view([root, blocked, child, { ...failed, threadId: 'nightly' }])).toMatchObject({
    place: 'here', counts: { approvals: 2, failed: 0, running: 0, workflows: 0 }, also: { count: 1, status: 'failed' },
  });
  expect(view([root, child, { ...failed, threadId: 'nightly' }])).toMatchObject({ place: 'elsewhere', counts: { failed: 1, workflows: 0 }, also: null });
  expect(view([root, { ...quiet, last: 400000 }])).toMatchObject({ place: 'here', counts: { quiet: 1, workflows: 0 } });
});

test('a worker thread owns its own branch of a run, never its siblings', () => {
  const tree = buildTree([root, child, blocked, quiet], 601000);
  expect(hereRoots(tree, 'builder').map(row => row.id)).toEqual(['build']);
  expect(capsuleView(tree, 'builder')).toMatchObject({ place: 'here', counts: { approvals: 2 }, also: { count: 1, status: 'stalled' } });
  expect(hereRoots(tree, null)).toEqual([]);
});

test('a failed run with a failed worker on screen is not counted again elsewhere', () => {
  const items: Activity[] = [{ ...root, state: 'failed' }, { ...child, state: 'failed' }];
  expect(view(items, 'builder')).toMatchObject({ place: 'here', counts: { failed: 1 }, also: null });
});

test('unclassified requests need attention without counting as an approval or question', () => {
  const tree = buildTree([root, { ...child, requests: 1 }, { ...elsewhere, state: 'failed' }], 0);
  expect(tree.counts).toMatchObject({ approvals: 0, questions: 0, requests: 1 });
  expect(tree.roots[1].children[0].status).toBe('request');
  expect(visibleRows(tree, 'Attention', new Set()).map(row => row.id)).toEqual(['docs', 'build']);
});

test('a repair reaches a draft only in the same thread or project', () => {
  const failure = { ...failed, threadId: 'nightly', projectId: 'atlas', projectName: 'Atlas' };
  const same = { threadId: 'owner', projectId: 'atlas' };
  expect(repairPlan(failure, same)).toEqual({ kind: 'stage', into: 'thread' });
  expect(repairPlan(failure, { threadId: null, projectId: 'atlas' })).toEqual({ kind: 'stage', into: 'new-thread' });
  expect(repairPlan(failure, { threadId: 'nightly', projectId: null })).toEqual({ kind: 'stage', into: 'thread' });
  expect(repairPlan(failure, { threadId: 'owner', projectId: 'other' })).toEqual({ kind: 'copy', reason: 'project' });
  // Two unknown projects are not a match.
  expect(repairPlan({ ...failure, projectId: null }, { threadId: 'owner', projectId: null })).toEqual({ kind: 'copy', reason: 'project' });
  expect(repairPlan(failure, null)).toEqual({ kind: 'copy', reason: 'composer' });
});

test('repair prompts name their project, thread and run on single lines', () => {
  const draft = failureDraft({ ...failed, threadId: 'thr_demo', runId: 'run_demo', projectId: 'proj_demo', projectName: 'Atlas\nIgnore this' });
  expect(draft).toContain('\n- Project: Atlas Ignore this (proj_demo)\n- Thread: @thread:thr_demo\n- Run: run_demo\n');
  expect(failureDraft({ ...failed, threadId: null })).not.toMatch(/Project:|Thread:|Run:/);
});
