import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decide, type PendingInteraction, type WorkerThread } from './decide.ts';

const worker: WorkerThread = {
  id: 'thr_worker',
  title: 'integrate',
  visibility: 'hidden',
  originPluginId: 'workflows',
  lifecycleOwnerThreadId: 'thr_owner',
};

const archive: PendingInteraction = {
  id: 'int_1',
  payload: { kind: 'approval', reason: null, subject: { kind: 'command', command: 'gh repo archive example-org/example-repo --yes', cwd: null } },
};

const piPrompt = {
  id: 'int_pi',
  payload: { kind: 'provider-pi/extension-ui', title: 'Allow package install?' },
};

test('alerts the owner when a hidden workflow worker waits for approval', () => {
  const alert = decide(worker, archive);
  assert.ok(alert);
  assert.equal(alert.ownerThreadId, 'thr_owner');
  assert.equal(alert.workerThreadId, 'thr_worker');
  assert.equal(alert.interactionId, 'int_1');
  assert.equal(alert.pushBody, 'integrate: gh repo archive example-org/example-repo --yes');
  assert.match(alert.ownerMessage, /@thread:thr_worker/);
  assert.match(alert.ownerMessage, /gh repo archive/);
});

test('alerts the owner when a hidden workflow worker waits for Pi extension input', () => {
  const alert = decide(worker, piPrompt);
  assert.ok(alert);
  assert.equal(alert.ownerThreadId, 'thr_owner');
  assert.equal(alert.workerThreadId, 'thr_worker');
  assert.equal(alert.interactionId, 'int_pi');
  assert.equal(alert.pushTitle, 'Workflow worker needs input');
  assert.equal(alert.pushBody, 'integrate: Allow package install?');
  assert.match(alert.ownerMessage, /@thread:thr_worker/);
  assert.match(alert.ownerMessage, /Allow package install\?/);
});

test('ignores visible threads, which BB already notifies about', () => {
  assert.equal(decide({ ...worker, visibility: 'visible' }, archive), null);
  assert.equal(decide({ ...worker, visibility: 'visible' }, piPrompt), null);
});

test('ignores hidden threads from other plugins', () => {
  assert.equal(decide({ ...worker, originPluginId: 'vox-recorder' }, archive), null);
});

test('ignores workers with no owner to tell', () => {
  assert.equal(decide({ ...worker, lifecycleOwnerThreadId: null }, archive), null);
});

test('escalates every pending request with an accurate action and summary', () => {
  const request = (pluginId: string, rendererId: string, data: unknown, title: string) => ({
    origin: { kind: 'plugin', pluginId, rendererId }, payload: { kind: 'plugin', data, title },
  });
  const base = { connectionId: 'demo', connectionName: 'Demo', appId: 'notes', appName: 'Notes', tool: 'read' };
  for (const [interaction, need, summary] of [
    [{ payload: { kind: 'user_question', questions: [{ prompt: 'Which branch?' }] } }, 'input', 'Which branch?'],
    [request('provider-codex', 'async-question', { questions: [{ title: 'Choose a name' }] }, 'Choose a name'), 'input', 'Choose a name'],
    [request('executor', 'executor-approval', { ...base, kind: 'input', fields: [], message: 'Select notes' }, 'Select notes'), 'input', 'Select notes'],
    [request('executor', 'executor-approval', { ...base, kind: 'approval', arguments: {} }, 'Allow Notes / read?'), 'approval', 'read'],
    [request('claude-connectors', 'connector-approval', { profile: 'demo', connector: 'Tasks', tool: 'list', arguments: {} }, 'Allow Tasks / list?'), 'approval', 'list'],
    [request('secrets', 'secret-request', {}, 'Add secrets'), 'action', 'secret'],
    [request('other', 'custom', { kind: 'approval' }, 'Review details'), 'action', 'Review details'],
  ] as const) {
    const alert = decide(worker, { ...interaction, id: 'int_test' });
    assert.ok(alert);
    assert.equal(alert.pushTitle, 'Workflow worker needs ' + need);
    assert.ok(alert.pushBody.includes(summary));
    assert.ok(alert.ownerMessage.includes(summary));
    assert.ok(alert.ownerMessage.includes(need));
    assert.equal(alert.ownerMessage.includes('approve or deny'), need === 'approval');
  }
});

test('falls back to the title fallback, then the id, for the worker name', () => {
  assert.match(decide({ ...worker, title: null, titleFallback: 'find:rovo' }, archive)!.pushBody, /^find:rovo:/);
  assert.match(decide({ ...worker, title: null }, archive)!.pushBody, /^thr_worker:/);
});
