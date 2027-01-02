import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  decideOnIdle,
  isNumberedForkTitle,
  isUserTurn,
  isVisibleFork,
  parseState,
  type ThreadSummary,
  type TurnRequestEvent,
} from './decide.ts';

const fork: ThreadSummary = {
  id: 'thr_1',
  title: '(1) Original',
  visibility: 'visible',
  originKind: 'fork',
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

test('accepts visible forks and rejects every other thread', () => {
  assert.equal(isVisibleFork(fork), true);
  assert.equal(isVisibleFork({ ...fork, originPluginId: 'fork' }), true);
  assert.equal(isVisibleFork({ ...fork, title: null }), true);
  assert.equal(isVisibleFork({ ...fork, title: 'Renamed fork' }), true);

  assert.equal(isVisibleFork({ ...fork, visibility: 'hidden' }), false);
  assert.equal(isVisibleFork({ ...fork, originPluginId: 'side-chat' }), false);
  assert.equal(isVisibleFork({ ...fork, originKind: null }), false);
  assert.equal(isVisibleFork({ ...fork, originKind: null, title: null }), false);
});

test('isNumberedForkTitle matches BB numbered fork prefixes only', () => {
  assert.equal(isNumberedForkTitle('(1) Original'), true);
  assert.equal(isNumberedForkTitle('(42) Deep dive'), true);
  assert.equal(isNumberedForkTitle(null), false);
  assert.equal(isNumberedForkTitle(''), false);
  assert.equal(isNumberedForkTitle('Explicit title'), false);
  assert.equal(isNumberedForkTitle('(1)   '), false);
  assert.equal(isNumberedForkTitle('(abc) Title'), false);
});

test('regenerates after the first user turn when the numbered inherited title is unchanged', () => {
  assert.equal(decideOnIdle({ initialTitle: '(1) Original' }, '(1) Original', userTurn(2)), 'regenerate');
});

test('stops when initialTitle is null or unnumbered', () => {
  assert.equal(decideOnIdle({ initialTitle: null }, 'Generated late', userTurn(2)), 'stop');
  assert.equal(decideOnIdle({ initialTitle: 'Explicit title' }, 'Explicit title', userTurn(2)), 'stop');
});

test('stops when the fork was renamed before its first user turn finished', () => {
  assert.equal(decideOnIdle({ initialTitle: '(1) Original' }, 'Renamed fork', userTurn(2)), 'stop');
});

test('waits until the latest turn is a user turn', () => {
  assert.equal(decideOnIdle({ initialTitle: '(1) Original' }, '(1) Original', null), 'wait');
  const notice = userTurn(3, '[BB workflow finished · run_1] OK');
  assert.equal(decideOnIdle({ initialTitle: '(1) Original' }, '(1) Original', notice), 'wait');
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

test('parseState accepts stored fork entries and rejects malformed shapes', () => {
  assert.deepEqual(parseState({ initialTitle: '(1) Hi' }), { initialTitle: '(1) Hi' });
  assert.deepEqual(parseState({ initialTitle: null }), { initialTitle: null });
  assert.equal(parseState(undefined), null);
  assert.equal(parseState(null), null);
  assert.equal(parseState({}), null);
  assert.equal(parseState({ initialTitle: 2 }), null);
});
