import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import {
  loadConnectors, loadSkills, loadThread, refresh, registerTarget, reloadChoices,
  resetStore, setClient, setProjectDefault, setSkillsDefault, setToolError, snapshot, targetFor, type Rpc,
} from '../store.ts';

// A fake server: `failing` names the methods that reject; every call is logged.
const calls: string[] = [];
const failing = new Set<string>();
const connectorErrors = new Map<string, string>();
const skillErrors = new Map<string, string>();
const hanging = new Set<string>();
let threadReplyProfile = 'personal';
let skillsDefaultReply = true;
let threadDeferred: { resolve: (value: unknown) => void } | null = null;

const fakeRpc = {
  call: async (method: string, input: { profile?: string; enabled?: boolean }) => {
    calls.push(input?.profile ? `${method}:${input.profile}` : method);
    if (failing.has(method)) throw new Error(`down: ${method}`);
    if (hanging.has(method)) return new Promise(() => {});
    if (method === 'setProject') return null;
    if (method === 'setSkillsDefault') { skillsDefaultReply = Boolean(input?.enabled); return null; }
    if (method === 'state') return { profiles: ['personal'], defaultChoice: 'personal', skillsDefault: skillsDefaultReply, projects: [] };
    if (method === 'thread') {
      if (threadDeferred) {
        const d = threadDeferred;
        threadDeferred = null;
        return new Promise(resolve => { d.resolve = resolve; });
      }
      return {
        threadId: 'thr_test01',
        own: null,
        ownSkills: null,
        resolved: { profile: threadReplyProfile, source: 'default', readOnly: false, only: null, skills: skillsDefaultReply },
        share: true,
        owner: null,
      };
    }
    if (method === 'connectors') {
      const error = connectorErrors.get(input.profile!);
      return { connectors: error ? [] : ['Slack'], modes: {}, error: error ?? null };
    }
    if (method === 'skills') {
      const error = skillErrors.get(input.profile!);
      return {
        skills: error ? [] : [{ id: 'acme-eng:review', name: 'review', description: 'Review PRs', plugin: 'acme-eng', fileCount: 2 }],
        syncedAt: error ? null : 1_000,
        error: error ?? null,
      };
    }
    throw new Error(`unexpected ${method}`);
  },
} as unknown as Rpc;

beforeEach(() => {
  resetStore();
  calls.length = 0;
  failing.clear();
  connectorErrors.clear();
  skillErrors.clear();
  hanging.clear();
  threadReplyProfile = 'personal';
  skillsDefaultReply = true;
  threadDeferred = null;
  setClient(fakeRpc);
});

test('a failed connector list is fetched again, by the next load and by refresh', async () => {
  connectorErrors.set('studio', 'Not signed in.');
  await loadConnectors('studio');
  assert.deepEqual(snapshot().connectors.get('studio'), { list: [], modes: {}, error: 'Not signed in.' });
  connectorErrors.delete('studio');
  await refresh();
  assert.deepEqual(snapshot().connectors.get('studio'), { list: ['Slack'], modes: {}, error: null });
  calls.length = 0;
  await loadConnectors('studio');
  await refresh();
  assert.deepEqual(calls.filter(c => c.startsWith('connectors')), [], 'a loaded list is not fetched again');
  failing.add('connectors');
  await loadConnectors('work');
  failing.delete('connectors');
  await loadConnectors('work');
  assert.deepEqual(snapshot().connectors.get('work'), { list: ['Slack'], modes: {}, error: null });
});

test('refresh retries a thread whose load failed, and a success clears the error', async () => {
  failing.add('thread');
  await loadThread('thr_test01', 'prj_test01');
  assert.equal(snapshot().loadErrors.get('thread:thr_test01')?.error, 'down: thread');
  failing.delete('thread');
  await refresh();
  assert.equal(snapshot().loadErrors.has('thread:thr_test01'), false);
  assert.equal(snapshot().threads.get('thr_test01')?.resolved.profile, 'personal');
});

test('a project default save does not wait for a failed connector list to be fetched again', async () => {
  connectorErrors.set('lab', 'Not signed in.');
  await loadConnectors('lab');
  assert.equal((snapshot().connectors.get('lab') as { error: string }).error, 'Not signed in.');
  hanging.add('connectors');
  calls.length = 0;
  const saved = await Promise.race([
    setProjectDefault('prj_test01', 'personal').then(() => 'saved'),
    new Promise(resolve => setTimeout(resolve, 500, 'waiting')),
  ]);
  assert.equal(saved, 'saved');
  assert.deepEqual(calls.filter(c => c.startsWith('connectors')), []);
});

test('out-of-order loadThread responses never overwrite a newer result', async () => {
  const slow = { resolve: (_value: unknown) => {} };
  threadDeferred = slow;
  const first = loadThread('thr_test01', 'prj_test01');
  threadReplyProfile = 'work';
  await loadThread('thr_test01', 'prj_test01');
  assert.equal(snapshot().threads.get('thr_test01')?.resolved.profile, 'work');
  slow.resolve({
    threadId: 'thr_test01',
    own: null,
    resolved: { profile: 'personal', source: 'default', readOnly: false, only: null },
    share: true,
    owner: null,
  });
  await first;
  assert.equal(snapshot().threads.get('thr_test01')?.resolved.profile, 'work');
});

test('registerTarget resolves targetFor immediately and unmounting prevents O(N) reloads', async () => {
  const unregister = registerTarget({ kind: 'thread', threadId: 'thr_live', projectId: 'prj_live' });
  assert.deepEqual(targetFor('thr_live'), { kind: 'thread', threadId: 'thr_live', projectId: 'prj_live' });
  await reloadChoices();
  unregister();
  calls.length = 0;
  await reloadChoices();
  assert.deepEqual(calls.filter(c => c === 'thread'), [], 'unmounted threads are not refetched when Settings reloads');
});

test('refresh queues a trailing reload when called mid-flight and bumps revision immediately', async () => {
  const slow = { resolve: (_value: unknown) => {} };
  threadDeferred = slow;
  const unregister = registerTarget({ kind: 'thread', threadId: 'thr_test01', projectId: 'prj_test01' });
  const beforeRev = snapshot().revision;
  const first = refresh();
  await new Promise(resolve => setTimeout(resolve, 10));
  threadReplyProfile = 'updated';
  const second = refresh();
  assert.equal(snapshot().revision, beforeRev + 2);
  slow.resolve({
    threadId: 'thr_test01',
    own: null,
    resolved: { profile: 'stale', source: 'default', readOnly: false, only: null },
    share: true,
    owner: null,
  });
  await Promise.all([first, second]);
  assert.equal(snapshot().threads.get('thr_test01')?.resolved.profile, 'updated');
  unregister();
});

test('toolErrors persist across views and clear only for their own profile', () => {
  setToolError('studio', 'Slack', 'slack_send_message_draft', 'disk full');
  assert.equal(snapshot().toolErrors.size, 1);
  setToolError('personal', 'Slack', 'slack_send_message_draft', null);
  assert.equal(snapshot().toolErrors.size, 1);
  setToolError('studio', 'Slack', 'slack_send_message_draft', null);
  assert.equal(snapshot().toolErrors.size, 0);
});

test('dismissing one tool error keeps the others of the same profile', () => {
  setToolError('studio', 'Slack', 'slack_send_message', 'disk full');
  setToolError('studio', 'Linear', 'create_issue', 'timed out');
  setToolError('studio', 'Slack', 'slack_send_message', null);
  assert.deepEqual([...snapshot().toolErrors.values()].map(item => item.tool), ['create_issue']);
  setToolError('studio', 'Linear', 'create_issue', null);
  assert.equal(snapshot().toolErrors.size, 0);
});

test('failed profile skills retry on refresh and setSkillsDefault updates state', async () => {
  skillErrors.set('studio', 'Missing scope.');
  await loadSkills('studio');
  assert.equal((snapshot().skills.get('studio') as { error: string | null }).error, 'Missing scope.');
  skillErrors.delete('studio');
  await refresh();
  const loaded = snapshot().skills.get('studio');
  assert.ok(loaded && loaded !== 'loading' && loaded.error === null && loaded.list.length === 1);
  await setSkillsDefault(false);
  assert.equal(snapshot().view?.skillsDefault, false);
});
