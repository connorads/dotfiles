import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { classifyInteraction } from './request-kind';

const provider = { kind: 'provider', providerId: 'codex', providerThreadId: 'session', providerRequestId: '1' };
const plugin = (pluginId: string, rendererId: string, title: string, data: unknown) =>
  ({ origin: { kind: 'plugin', pluginId, rendererId }, payload: { kind: 'plugin', title, data } });
const extension = (kind: string, title: string, data: unknown = null) => ({ origin: provider, payload: { kind, title, data } });
const approval = (subject: unknown, reason: string | null = null) =>
  ({ origin: provider, payload: { kind: 'approval', subject, reason, availableDecisions: ['allow_once', 'deny'] } });
const executor = { connectionId: 'demo', connectionName: 'Demo', appId: 'tracker', appName: 'Tracker', tool: 'issues.create' };
const connector = { profile: 'default', connector: 'Calendar', tool: 'create_event', arguments: { title: 'Demo' } };
const questions = [{ id: 'colour', prompt: 'Which colour?', multiSelect: false, allowFreeText: true }];

test.each([
  ['command', approval({ kind: 'command', command: 'pnpm  test\n--run', cwd: '/demo' }), 'pnpm test --run'],
  ['file change', approval({ kind: 'file_change' }), 'a file change'],
  ['permission grant', approval({ kind: 'permission_grant', toolName: 'Browser' }), 'permission for Browser'],
  ['unnamed permission grant', approval({ kind: 'permission_grant', toolName: null }), 'a permission grant'],
  ['plan', approval({ kind: 'plan', plan: 'Steps' }), 'a plan'],
  ['tool use', approval({ kind: 'tool_use', tool: 'search', presentation: { title: 'Search docs' } }), 'Search docs'],
  ['tool use without a title', approval({ kind: 'tool_use', tool: 'search', presentation: {} }), 'search'],
  ['unknown subject', approval({ kind: 'later' }, 'Needs access'), 'Needs access'],
  ['missing subject', { payload: { kind: 'approval' } }, 'an action'],
])('a native approval for a %s is an approval', (_, interaction, summary) => {
  expect(classifyInteraction(interaction)).toEqual({ category: 'approval', label: 'Approval', summary });
});

test.each([
  ['Executor', plugin('executor', 'executor-approval', 'Allow Tracker?', { kind: 'approval', ...executor, arguments: {} }), 'Executor approval'],
  ['Executor through Code Mode', plugin('bb-codemode', 'executor-approval', 'Allow Tracker?', { kind: 'approval', ...executor, arguments: {} }), 'Executor approval'],
  ['connector', plugin('claude-connectors', 'connector-approval', 'Allow Calendar?', connector), 'Connector approval'],
  ['Codex computer use', extension('provider-codex/mcp-elicitation', 'Use Notes?', { kind: 'computer_use' }), 'Codex approval'],
  ['Codex tool', extension('provider-codex/mcp-elicitation', 'Run search?', { kind: 'tool_approval' }), 'Codex approval'],
])('the %s approval is an approval', (_, interaction, label) => {
  expect(classifyInteraction(interaction)).toEqual({ category: 'approval', label, summary: interaction.payload.title });
});

test.each([
  ['native question', { origin: provider, payload: { kind: 'user_question', questions } }, 'Question', 'Which colour?'],
  ['Codex async question', plugin('provider-codex', 'async-question', 'Pick a colour', { questions }), 'Question', 'Pick a colour'],
  ['Ask User Question form', plugin('ask-user-question', 'ask-user-question', 'Pick a colour', { questions }), 'Question', 'Pick a colour'],
  ['Pi extension prompt', extension('provider-pi/extension-ui', 'Name the branch', { method: 'input' }), 'Pi prompt', 'Name the branch'],
  ['Executor input form', plugin('executor', 'executor-approval', 'Input needed', { kind: 'input', ...executor, message: 'Pick a board', fields: [] }), 'Executor input', 'Input needed'],
])('the %s is a question', (_, interaction, label, summary) => {
  expect(classifyInteraction(interaction)).toEqual({ category: 'question', label, summary });
});

test.each([
  ['secret', plugin('secrets', 'secret-request', 'Add secrets', { purpose: 'Deploy', destination: { kind: 'dotenv', path: '/demo/.env' }, fields: [] }), 'Secret request', 'Add secrets'],
  ['unknown plugin', plugin('demo', 'demo-form', 'Choose a board', { kind: 'approval' }), 'Request', 'Choose a board'],
  ['unknown Executor payload', plugin('executor', 'executor-approval', 'Later', { kind: 'later', ...executor }), 'Request', 'Later'],
  ['malformed Executor approval', plugin('executor', 'executor-approval', 'Broken', { kind: 'approval' }), 'Request', 'Broken'],
  ['other Executor renderer', plugin('executor', 'sign-in', 'Sign in', { kind: 'approval', ...executor, arguments: {} }), 'Request', 'Sign in'],
  ['borrowed connector renderer', plugin('demo', 'connector-approval', 'Copycat', connector), 'Request', 'Copycat'],
  ['malformed connector payload', plugin('claude-connectors', 'connector-approval', 'Broken', null), 'Request', 'Broken'],
  ['Codex form', extension('provider-codex/mcp-elicitation', 'Fill in the form', { mode: 'form' }), 'Request', 'Fill in the form'],
  ['unknown provider extension', extension('provider-demo/prompt', 'Continue?'), 'Request', 'Continue?'],
  ['empty', {}, 'Request', 'a request'],
])('the %s request stays neutral', (_, interaction, label, summary) => {
  expect(classifyInteraction(interaction)).toEqual({ category: 'request', label, summary });
});

test('summaries stay on one short line', () => {
  const { summary } = classifyInteraction(approval({ kind: 'command', command: 'echo ' + 'word '.repeat(100) }));
  expect(summary).toHaveLength(200);
  expect(summary.endsWith('\u2026')).toBe(true);
});

// BB rejects server imports from another plugin, so each plugin keeps its own copy of the classifier.
test('Worker Attention classifies requests with the same source', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  expect(read('./request-kind.ts')).toBe(read('../worker-attention/src/request-kind.ts'));
});
