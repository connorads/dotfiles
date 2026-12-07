import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  advanceOnIdle,
  isUserTurn,
  parseState,
  seedOnCreate,
  type ThreadSummary,
  type TurnRequestEvent,
} from './decide.ts';

const userThread: ThreadSummary = {
  id: 'thr_1',
  title: null,
  visibility: 'visible',
  originKind: null,
  originPluginId: null,
};

function userTurn(seq: number, text = 'Follow up'): TurnRequestEvent {
  return {
    seq,
    data: {
      initiator: 'user',
      senderThreadId: null,
      input: [{ type: 'text', text }],
    },
  };
}

test('seeds visible user-started threads and visible forks, skips everything else', () => {
  assert.deepEqual(seedOnCreate(userThread), {
    turns: 0,
    targetTurns: 3,
    initialTitle: null,
    lastTurnSeq: 0,
    done: false,
  });

  // Stock fork with inherited "(1) ..." title targets turn 1.
  assert.deepEqual(
    seedOnCreate({ ...userThread, title: '(1) Original title', originKind: 'fork' }),
    { turns: 0, targetTurns: 1, initialTitle: '(1) Original title', lastTurnSeq: 0, done: false },
  );

  // Fork created by the fork plugin targets turn 1.
  assert.deepEqual(
    seedOnCreate({ ...userThread, title: '(1) Original title', originKind: 'fork', originPluginId: 'fork' }),
    { turns: 0, targetTurns: 1, initialTitle: '(1) Original title', lastTurnSeq: 0, done: false },
  );

  // Fork created without a title still targets turn 1.
  assert.deepEqual(
    seedOnCreate({ ...userThread, title: null, originKind: 'fork' }),
    { turns: 0, targetTurns: 1, initialTitle: null, lastTurnSeq: 0, done: false },
  );

  // Skip hidden threads, side chats, plugin-spawned threads, and explicitly titled non-forks.
  assert.equal(seedOnCreate({ ...userThread, visibility: 'hidden' }), null);
  assert.equal(seedOnCreate({ ...userThread, originKind: 'fork', originPluginId: 'side-chat' }), null);
  assert.equal(seedOnCreate({ ...userThread, originPluginId: 'automations' }), null);
  assert.equal(seedOnCreate({ ...userThread, originPluginId: 'vox-recorder' }), null);
  assert.equal(seedOnCreate({ ...userThread, title: 'Explicit spawn title' }), null);
});

test('regenerates once on the third user turn and stops', () => {
  const s0 = seedOnCreate(userThread)!;

  const r1 = advanceOnIdle(s0, 'Initial title', userTurn(1, 'First prompt'));
  assert.equal(r1.regenerate, false);
  assert.deepEqual(r1.next, { turns: 1, targetTurns: 3, initialTitle: 'Initial title', lastTurnSeq: 1, done: false });

  // Duplicate idle for the same turn seq is a no-op.
  const r1Dup = advanceOnIdle(r1.next, 'Initial title', userTurn(1, 'First prompt'));
  assert.equal(r1Dup.regenerate, false);
  assert.deepEqual(r1Dup.next, r1.next);

  const r2 = advanceOnIdle(r1.next, 'Initial title', userTurn(5, 'Second prompt'));
  assert.equal(r2.regenerate, false);
  assert.deepEqual(r2.next, { turns: 2, targetTurns: 3, initialTitle: 'Initial title', lastTurnSeq: 5, done: false });

  const r3 = advanceOnIdle(r2.next, 'Initial title', userTurn(9, 'Third prompt'));
  assert.equal(r3.regenerate, true);
  assert.deepEqual(r3.next, { turns: 3, targetTurns: 3, initialTitle: 'Initial title', lastTurnSeq: 9, done: true });

  // Further turns never re-trigger.
  const r4 = advanceOnIdle(r3.next, 'Fresh title', userTurn(14, 'Fourth prompt'));
  assert.equal(r4.regenerate, false);
  assert.deepEqual(r4.next, r3.next);
});

test('regenerates a fork once after its first user turn and stops', () => {
  const s0 = seedOnCreate({ ...userThread, title: '(1) Original', originKind: 'fork' })!;

  const r1 = advanceOnIdle(s0, '(1) Original', userTurn(2, 'New direction'));
  assert.equal(r1.regenerate, true);
  assert.deepEqual(r1.next, {
    turns: 1,
    targetTurns: 1,
    initialTitle: '(1) Original',
    lastTurnSeq: 2,
    done: true,
  });

  // Turn 2 never re-triggers.
  const r2 = advanceOnIdle(r1.next, 'New direction title', userTurn(6, 'Follow up'));
  assert.equal(r2.regenerate, false);
  assert.deepEqual(r2.next, r1.next);
});

test('skips regeneration if the user renamed the thread before turn 3', () => {
  const s0 = seedOnCreate(userThread)!;
  const r1 = advanceOnIdle(s0, 'Initial title', userTurn(1));
  const r2 = advanceOnIdle(r1.next, 'My custom title', userTurn(4));
  assert.equal(r2.regenerate, false);
  assert.equal(r2.next.done, true);

  const r3 = advanceOnIdle(r2.next, 'My custom title', userTurn(8));
  assert.equal(r3.regenerate, false);
});

test('skips regeneration on a fork if renamed before the first turn completes', () => {
  const s0 = seedOnCreate({ ...userThread, title: '(1) Original', originKind: 'fork' })!;
  const r1 = advanceOnIdle(s0, 'Renamed fork', userTurn(2));
  assert.equal(r1.regenerate, false);
  assert.equal(r1.next.done, true);
});

test('captures initialTitle on turn 2 if BB had not set it by turn 1 idle', () => {
  const s0 = seedOnCreate(userThread)!;
  const r1 = advanceOnIdle(s0, null, userTurn(1));
  assert.equal(r1.next.initialTitle, null);
  assert.equal(r1.next.turns, 1);

  const r2 = advanceOnIdle(r1.next, 'Generated late', userTurn(3));
  assert.equal(r2.next.initialTitle, 'Generated late');
  assert.equal(r2.next.turns, 2);

  const r3 = advanceOnIdle(r2.next, 'Generated late', userTurn(6));
  assert.equal(r3.regenerate, true);
  assert.equal(r3.next.done, true);
});

test('ignores agent messages, retries, agent-only fork seeds, and workflow notices', () => {
  assert.equal(isUserTurn(userTurn(1, 'hello')), true);
  assert.equal(
    isUserTurn({ seq: 2, data: { initiator: 'user', senderThreadId: null, input: [{ type: 'localImage' }] } }),
    true,
  );
  assert.equal(
    isUserTurn({ seq: 3, data: { initiator: 'agent', senderThreadId: 'thr_parent', input: [{ type: 'text', text: 'hi' }] } }),
    false,
  );
  assert.equal(
    isUserTurn({ seq: 4, data: { initiator: 'user', senderThreadId: 'thr_other', input: [{ type: 'text', text: 'hi' }] } }),
    false,
  );
  assert.equal(
    isUserTurn({ seq: 5, data: { initiator: 'user', senderThreadId: null, retryAttempt: 1, input: [{ type: 'text', text: 'hi' }] } }),
    false,
  );
  assert.equal(
    isUserTurn({
      seq: 6,
      data: {
        initiator: 'user',
        senderThreadId: null,
        systemMessageKind: 'unlabeled',
        input: [{ type: 'text', text: '[BB workflow finished · run_123] Done' }],
      },
    }),
    false,
  );
  assert.equal(
    isUserTurn({
      seq: 7,
      data: {
        initiator: 'user',
        senderThreadId: null,
        input: [{ type: 'text', text: 'Continue fork', visibility: 'agent-only' }],
      },
    }),
    false,
  );
  assert.equal(
    isUserTurn({
      seq: 8,
      data: {
        initiator: 'user',
        senderThreadId: null,
        systemMessageKind: 'child-completed',
        input: [{ type: 'text', text: 'Done' }],
      },
    }),
    false,
  );
});

test('non-user turn advances lastTurnSeq without incrementing user turn count', () => {
  const s0 = seedOnCreate(userThread)!;
  const r1 = advanceOnIdle(s0, 'Initial title', userTurn(1));
  const wf = advanceOnIdle(r1.next, 'Initial title', {
    seq: 3,
    data: {
      initiator: 'user',
      senderThreadId: null,
      systemMessageKind: 'unlabeled',
      input: [{ type: 'text', text: '[BB workflow finished · run_1] OK' }],
    },
  });
  assert.equal(wf.regenerate, false);
  assert.equal(wf.next.turns, 1);
  assert.equal(wf.next.lastTurnSeq, 3);
});

test('parseState validates stored kv entries and rejects malformed shapes', () => {
  assert.deepEqual(
    parseState({ turns: 2, targetTurns: 1, initialTitle: 'Hi', lastTurnSeq: 4, done: false }),
    { turns: 2, targetTurns: 1, initialTitle: 'Hi', lastTurnSeq: 4, done: false },
  );
  // Existing entries persisted before targetTurns was stored default to 3.
  assert.deepEqual(
    parseState({ turns: 2, initialTitle: 'Hi', lastTurnSeq: 4, done: false }),
    { turns: 2, targetTurns: 3, initialTitle: 'Hi', lastTurnSeq: 4, done: false },
  );
  assert.equal(parseState({ turns: 0, targetTurns: 0, initialTitle: null, lastTurnSeq: 0, done: false }), null);
  assert.equal(parseState(undefined), null);
  assert.equal(parseState(null), null);
  assert.equal(parseState({ turns: '2', initialTitle: null, lastTurnSeq: 0, done: false }), null);
});
