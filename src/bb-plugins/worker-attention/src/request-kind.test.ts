import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyInteraction } from './request-kind.ts';

function plugin(pluginId: string, rendererId: string, data: unknown, title = 'Review details') {
  return { origin: { kind: 'plugin', pluginId, rendererId }, payload: { kind: 'plugin', title, data } };
}

test('native approval summaries name the subject and keep commands on one short line', () => {
  for (const [subject, expected] of [
    [{ kind: 'command', command: 'list\n  examples' }, 'list examples'],
    [{ kind: 'file_change' }, 'a file change'],
    [{ kind: 'permission_grant', toolName: 'Shell' }, 'permission for Shell'],
    [{ kind: 'plan' }, 'a plan'],
    [{ kind: 'tool_use', tool: 'edit', presentation: { title: 'Update settings' } }, 'Update settings'],
    [{ kind: 'tool_use', tool: 'edit' }, 'edit'],
    [undefined, 'an action'],
  ] as const) {
    const result = classifyInteraction({ payload: { kind: 'approval', subject } });
    assert.equal(result.category, 'approval');
    assert.equal(result.label, 'Approval');
    assert.equal(result.summary, expected);
  }
  const subject = { kind: 'command', command: 'echo ' + 'x'.repeat(500) };
  const { summary } = classifyInteraction({ payload: { kind: 'approval', subject } });
  assert.equal(summary.length, 200);
  assert.ok(summary.endsWith('…'));
});

test('native, Codex async and Pi questions use the prompt or title', () => {
  const title = 'Which colour?';
  for (const interaction of [
    { payload: { kind: 'user_question', questions: [{ prompt: title }] } },
    plugin('provider-codex', 'async-question', { questions: [{ title }] }, title),
    plugin('ask-user-question', 'ask-user-question', { questions: [{ prompt: title }] }, title),
    { payload: { kind: 'provider-pi/extension-ui', title, data: {} } },
  ]) {
    const result = classifyInteraction(interaction);
    assert.equal(result.category, 'question');
    assert.equal(result.summary, title);
    assert.ok(result.label);
  }
});

const base = { connectionId: 'test', connectionName: 'Test', appId: 'notes', appName: 'Notes', tool: 'create' };
const approval = { ...base, kind: 'approval', arguments: { body: 'private' } };
const input = { ...base, kind: 'input', message: 'Choose a folder', fields: [{ name: 'folder', type: 'string', required: true }] };

test('Executor input and approval share a renderer but require different responses', () => {
  const permission = classifyInteraction(plugin('executor', 'executor-approval', approval, 'Allow Notes / create?'));
  assert.equal(permission.category, 'approval');
  assert.match(permission.summary, /create/);
  assert.doesNotMatch(permission.summary, /private/);
  const form = classifyInteraction(plugin('executor', 'executor-approval', input, 'Input needed for Notes / create'));
  assert.equal(form.category, 'question');
  assert.match(form.summary, /folder|create/);
});

test('connector approvals do not need an Executor discriminant', () => {
  const data = { profile: 'demo', connector: 'Tasks', tool: 'list', arguments: {} };
  const result = classifyInteraction(plugin('claude-connectors', 'connector-approval', data, 'Allow Tasks / list?'));
  assert.equal(result.category, 'approval');
  assert.match(result.summary, /list/);
});

test('secret requests stay neutral and never copy form details', () => {
  const secret = plugin('secrets', 'secret-request', { fields: [{ name: 'PRIVATE_KEY' }] }, 'Add secrets');
  const result = classifyInteraction(secret);
  assert.equal(result.category, 'request');
  assert.match(result.label + result.summary, /secret/i);
  assert.doesNotMatch(result.summary, /PRIVATE_KEY/);
});

test('unknown or mismatched origins, renderers and malformed data stay neutral', () => {
  for (const interaction of [
    plugin('other', 'executor-approval', approval),
    plugin('executor', 'different', approval),
    plugin('other', 'connector-approval', { connector: 'Notes', tool: 'list' }),
    plugin('claude-connectors', 'different', approval),
    plugin('other', 'async-question', { questions: [] }),
    plugin('provider-codex', 'different', {}),
    plugin('executor', 'executor-approval', null),
    plugin('executor', 'executor-approval', { kind: 'approval' }),
    plugin('executor', 'executor-approval', { ...base, kind: 'input', fields: 'invalid' }),
    plugin('claude-connectors', 'connector-approval', {}),
    { payload: { kind: 'provider-codex/mcp-elicitation', data: { mode: 'form' } } },
    plugin('executor', 'executor-approval', { kind: 'other' }),
    plugin('executor', 'executor-approval', ['approval']),
    plugin('other', 'different', { kind: 'question' }),
    { payload: { kind: 'example/custom', title: 'Choose' } },
  ]) {
    const result = classifyInteraction(interaction);
    assert.equal(result.category, 'request');
    assert.equal(result.label, 'Request');
    assert.ok(result.summary);
  }
});

test('Code Mode routes both Executor approvals and input forms', () => {
  const request = (data: unknown) => classifyInteraction(plugin('bb-codemode', 'executor-approval', data));
  assert.equal(request(approval).category, 'approval');
  assert.equal(request(input).category, 'question');
});

test('Codex computer use and tool permission requests require approval', () => {
  for (const kind of ['computer_use', 'tool_approval']) {
    const payload = { kind: 'provider-codex/mcp-elicitation', title: 'Allow action?', data: { kind } };
    assert.deepEqual(classifyInteraction({ payload }), { category: 'approval', label: 'Codex approval', summary: 'Allow action?' });
  }
});
