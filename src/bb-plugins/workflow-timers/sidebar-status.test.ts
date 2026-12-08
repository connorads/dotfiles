import { afterEach, expect, test } from 'vitest';
import {
  WORKFLOW_RUNNING_STATUS,
  getSetThreadRowStatus,
  mountWorkflowRowStatus,
  setActiveWorkflowThreads,
  type ThreadRowStatus,
} from './sidebar-status';

afterEach(() => {
  setActiveWorkflowThreads([]);
});

test('sets running status for active workflow threads, avoids redundant writes, and clears finished ones', () => {
  const calls: Array<[string, ThreadRowStatus | null]> = [];
  const dispose = mountWorkflowRowStatus((threadId, status) => {
    calls.push([threadId, status]);
  });

  setActiveWorkflowThreads(['thr_a', 'thr_b']);
  expect(calls).toEqual([
    ['thr_a', WORKFLOW_RUNNING_STATUS],
    ['thr_b', WORKFLOW_RUNNING_STATUS],
  ]);

  setActiveWorkflowThreads(['thr_b', 'thr_c']);
  expect(calls).toEqual([
    ['thr_a', WORKFLOW_RUNNING_STATUS],
    ['thr_b', WORKFLOW_RUNNING_STATUS],
    ['thr_c', WORKFLOW_RUNNING_STATUS],
    ['thr_a', null],
  ]);

  dispose();
  expect(calls).toEqual([
    ['thr_a', WORKFLOW_RUNNING_STATUS],
    ['thr_b', WORKFLOW_RUNNING_STATUS],
    ['thr_c', WORKFLOW_RUNNING_STATUS],
    ['thr_a', null],
    ['thr_b', null],
    ['thr_c', null],
  ]);

  setActiveWorkflowThreads(['thr_d']);
  expect(calls).toHaveLength(6);
});

test('degrades cleanly when experimental_setThreadRowStatus is absent', () => {
  expect(getSetThreadRowStatus({})).toBeUndefined();
  expect(getSetThreadRowStatus(null)).toBeUndefined();
  const fn = () => {};
  expect(getSetThreadRowStatus({ experimental_setThreadRowStatus: fn })).toBe(fn);

  const dispose = mountWorkflowRowStatus(undefined);
  setActiveWorkflowThreads(['thr_a']);
  dispose();
});
