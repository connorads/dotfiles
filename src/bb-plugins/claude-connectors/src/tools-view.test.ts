import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ToolRow } from '../contracts.ts';
import { filterConnectors, filterTools, isCustomOverride, pickDefaultProfile, summarizeTools } from './tools-view.ts';

const sample: ToolRow[] = [
  { name: 'slack_read_channel', description: 'Reads recent messages from a channel.', readOnly: true, access: 'allow', overridden: false },
  { name: 'slack_search_users', description: 'Searches workspace users by name.', readOnly: true, access: 'off', overridden: true },
  { name: 'slack_send_message', description: 'Sends a message immediately.', readOnly: false, access: 'ask', overridden: false },
  { name: 'slack_send_message_draft', description: 'Creates a draft saved to Drafts & Sent.', readOnly: false, access: 'allow', overridden: true },
];

test('isCustomOverride reflects explicit overrides and 3-state defaults', () => {
  assert.equal(isCustomOverride(sample[0]!), false);
  assert.equal(isCustomOverride(sample[1]!), true);
  assert.equal(isCustomOverride(sample[2]!), false);
  assert.equal(isCustomOverride(sample[3]!), true);
  assert.equal(isCustomOverride({ readOnly: false, access: 'ask' }), false);
  assert.equal(isCustomOverride({ readOnly: false, access: 'off' }), true);
});

test('filterConnectors matches connector names case-insensitively', () => {
  const names = ['Slack', 'HubSpot', 'Claude Code Artifacts', 'Claude in Chrome'];
  assert.deepEqual(filterConnectors(names, ''), names);
  assert.deepEqual(filterConnectors(names, 'art'), ['Claude Code Artifacts']);
  assert.deepEqual(filterConnectors(names, 'CLAUDE'), ['Claude Code Artifacts', 'Claude in Chrome']);
});

test('filterTools matches both name and description and applies mode filters', () => {
  assert.equal(filterTools(sample, '', 'all').length, 4);
  assert.deepEqual(filterTools(sample, '', 'writes').map(t => t.name), ['slack_send_message', 'slack_send_message_draft']);
  assert.deepEqual(filterTools(sample, '', 'allowed').map(t => t.name), ['slack_read_channel', 'slack_send_message_draft']);
  assert.deepEqual(filterTools(sample, 'Drafts & Sent', 'all').map(t => t.name), ['slack_send_message_draft']);
  assert.deepEqual(filterTools(sample, 'immediately', 'writes').map(t => t.name), ['slack_send_message']);
  assert.deepEqual(filterTools(sample, 'immediately', 'allowed'), []);
});

test('summarizeTools counts totals, allow, ask, off, writes, and overrides', () => {
  assert.deepEqual(summarizeTools(sample), {
    total: 4,
    allowed: 2,
    ask: 1,
    off: 1,
    writes: 2,
    writesAllowed: 1,
    overridden: 2,
  });
});

test('pickDefaultProfile prefers global default, then healthy project default, then healthy profile', () => {
  const broken = new Map([['alpha', { list: [], error: 'Not signed in' }], ['beta', { list: ['Slack'], error: null }]]);
  assert.equal(pickDefaultProfile(['alpha', 'beta', 'gamma'], 'gamma', [], broken), 'gamma');
  assert.equal(pickDefaultProfile(['alpha', 'beta', 'gamma'], 'alpha', [{ choice: 'beta' }], broken), 'beta');
  assert.equal(pickDefaultProfile(['alpha', 'beta', 'gamma'], 'off', [{ choice: 'alpha' }, { choice: 'beta' }], broken), 'beta');
  assert.equal(pickDefaultProfile(['alpha', 'beta'], 'off', [], broken), 'beta');
  assert.equal(pickDefaultProfile(['alpha'], 'off', [], broken), 'alpha');
  assert.equal(pickDefaultProfile([], 'off', [], broken), '');
});
