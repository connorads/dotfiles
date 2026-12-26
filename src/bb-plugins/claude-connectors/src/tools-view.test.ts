import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ToolRow } from '../contracts.ts';
import {
  chipDot, connectorPolicyTag, connectorTally, filterConnectors, filterTools, isCustomOverride, modeIn, modesFor, nextConnector, pickDefaultProfile,
  summarizeTools, usableConnectors,
} from './tools-view.ts';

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

test('modesFor trusts the shared state, and uses the loaded list only when the state has no modes', () => {
  const list = { list: ['Slack'], modes: { slack: 'off' as const }, error: null };
  assert.deepEqual(modesFor('work', { work: { slack: 'read-only' } }, list), { slack: 'read-only' });
  // The server leaves out a profile whose connectors all use the default, so an older list must not win.
  assert.deepEqual(modesFor('work', {}, list), {});
  assert.deepEqual(modesFor('work', undefined, list), { slack: 'off' });
  assert.deepEqual(modesFor('work', undefined, 'loading'), {});
  assert.deepEqual(modesFor('work', undefined, { ...list, error: 'Not signed in' }), {});
  assert.deepEqual(modesFor(null, { work: { slack: 'off' } }, undefined), {});
});

test('modeIn matches connector names case-insensitively and falls back to the default', () => {
  assert.equal(modeIn({ 'google calendar': 'off' }, 'Google Calendar'), 'off');
  assert.equal(modeIn({}, 'Slack'), 'ask-writes');
});

test('connectorPolicyTag names only modes that differ from the default', () => {
  assert.equal(connectorPolicyTag('ask-writes', false), null);
  assert.equal(connectorPolicyTag('read-only', false), 'read-only');
  assert.equal(connectorPolicyTag('allow-all', false), 'allow all');
  assert.equal(connectorPolicyTag('off', false), 'off in Tools');
});

test('connectorPolicyTag shows only Off in an inherited read-only thread', () => {
  assert.equal(connectorPolicyTag('allow-all', true), null);
  assert.equal(connectorPolicyTag('read-only', true), null);
  assert.equal(connectorPolicyTag('off', true), 'off in Tools');
});

test('chipDot keeps amber for faults', () => {
  const healthy = { fault: false, compact: true, profile: 'work', exposed: 6 };
  assert.deepEqual(chipDot({ ...healthy, fault: true }), { tone: 'warn', collapsedOnly: false });
  assert.deepEqual(chipDot({ ...healthy, fault: true, compact: false, profile: null }), { tone: 'warn', collapsedOnly: false });
  assert.deepEqual(chipDot(healthy), { tone: 'ok', collapsedOnly: false });
  assert.deepEqual(chipDot({ ...healthy, exposed: null }), { tone: 'ok', collapsedOnly: false }, 'connector list still loading');
  assert.equal(chipDot({ ...healthy, exposed: 0 }), null);
  assert.equal(chipDot({ ...healthy, profile: null }), null);
});

test('chipDot marks a wide healthy chip to show its dot only once a narrow pane hides the value', () => {
  const wide = { fault: false, compact: false, profile: 'work', exposed: 6 };
  assert.deepEqual(chipDot(wide), { tone: 'ok', collapsedOnly: true });
  assert.equal(chipDot({ ...wide, exposed: 0 }), null, 'nothing usable looks like Off');
  assert.equal(chipDot({ ...wide, profile: null }), null);
});

test('usableConnectors leaves out connectors outside the thread scope or off in Tools', () => {
  const names = ['Linear', 'Slack', 'Notion'];
  assert.deepEqual(usableConnectors(names, null, {}), names);
  assert.deepEqual(usableConnectors(names, ['linear', 'Slack'], {}), ['Linear', 'Slack']);
  assert.deepEqual(usableConnectors(names, ['Slack'], { slack: 'off' }), []);
  assert.deepEqual(usableConnectors(names, null, { slack: 'off', notion: 'read-only' }), ['Linear', 'Notion']);
});

test('connectorTally is reduced by the thread scope, by Off in Tools, or by both', () => {
  const names = ['Linear', 'Slack', 'Notion'];
  assert.deepEqual(connectorTally(names, null, {}), { usable: 3, total: 3, reduced: false });
  assert.deepEqual(connectorTally(names, null, { slack: 'read-only' }), { usable: 3, total: 3, reduced: false });
  assert.deepEqual(connectorTally(names, null, { slack: 'off' }), { usable: 2, total: 3, reduced: true });
  assert.deepEqual(connectorTally(names, ['Linear', 'Slack'], { slack: 'off' }), { usable: 1, total: 3, reduced: true });
  assert.deepEqual(connectorTally(names, null, { linear: 'off', slack: 'off', notion: 'off' }), { usable: 0, total: 3, reduced: true });
  assert.deepEqual(connectorTally([], null, {}), { usable: 0, total: 0, reduced: false });
});

test('nextConnector steps with the arrows of its axis, wraps, and jumps with Home and End', () => {
  const names = ['Linear', 'Slack', 'Notion'];
  assert.equal(nextConnector(names, 'Linear', 'ArrowDown', 'vertical'), 'Slack');
  assert.equal(nextConnector(names, 'Linear', 'ArrowUp', 'vertical'), 'Notion');
  assert.equal(nextConnector(names, 'Notion', 'ArrowRight', 'horizontal'), 'Linear');
  assert.equal(nextConnector(names, 'Slack', 'ArrowLeft', 'horizontal'), 'Linear');
  assert.equal(nextConnector(names, 'Slack', 'Home', 'vertical'), 'Linear');
  assert.equal(nextConnector(names, 'Slack', 'End', 'horizontal'), 'Notion');
  assert.equal(nextConnector(names, 'Slack', 'ArrowRight', 'vertical'), null);
  assert.equal(nextConnector(names, 'Slack', 'ArrowDown', 'horizontal'), null);
  assert.equal(nextConnector(names, 'Slack', 'a', 'vertical'), null);
  assert.equal(nextConnector(names, 'Sentry', 'ArrowDown', 'vertical'), null, 'the active connector is not listed');
  assert.equal(nextConnector([], '', 'Home', 'vertical'), null);
});
