import { expect, test } from 'vitest';
import { buildTree, failureDraft, siblings, visibleRows, type Activity } from './activity';
import { mergeThreads, automationFailures, runRows, runsSchema, automationSchema } from './snapshot';

const root: Activity = {
  id: 'release', parentId: null, threadId: 'owner', kind: 'workflow', title: 'Release',
  state: 'running', start: 0, end: null, last: null, error: null, approvals: 0, questions: 0,
};
const child: Activity = { ...root, id: 'build', threadId: 'builder', parentId: root.id, kind: 'worker' };
const blocked = { ...child, id: 'publish', parentId: child.id, threadId: 'publisher', approvals: 2, last: 0 };
const quiet = { ...child, id: 'check', threadId: 'checker', last: 0 };
const failed: Activity = { ...root, id: 'failed', kind: 'automation', state: 'failed', error: 'Bad output' };

test('folded branches keep disjoint worker totals and count individual approvals', () => {
  const tree = buildTree([blocked, quiet, root, child, failed], 601000);
  expect(tree.counts).toMatchObject({ workflows: 1, running: 1, blocked: 1, approvals: 2, quiet: 1, failed: 1 });
  const rows = visibleRows(tree, 'All', new Set([root.id]));
  expect(rows.map(row => row.id)).toEqual(['failed', 'release']);
  expect(rows[1].counts).toMatchObject({ approvals: 2, blocked: 1, quiet: 1, stalled: 1, failed: 0 });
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
  expect(failures[0]).toMatchObject({ title: 'Lint', threadId: null, error: 'Lint failed' });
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
