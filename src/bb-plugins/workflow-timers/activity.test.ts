import { expect, test } from 'vitest';
import {
  buildTree, capsuleView, failureDraft, hereRoots, repairPlan, siblings, visibleRows, type Activity,
} from './activity';
import { mergeThreads, automationFailures, runRows, runsSchema, automationSchema } from './snapshot';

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
  expect(rows.map(row => row.threadId)).toEqual(['owner', 'builder', 'owner']);
  expect(rows[2].error).toBe('No host');
  expect(rows[1].parentId).toBe(rows[0].id);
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
