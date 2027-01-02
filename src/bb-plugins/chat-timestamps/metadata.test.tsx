// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { act, cleanup } from '@testing-library/react';
import { loadPluginApp, renderSlot } from '@get-bb/plugin-sdk/testing/app';
import type { ExperimentalMessageMetadataProps } from '@get-bb/plugin-sdk/app';
import { getWanted, setTimes, setWanted } from './store';

afterEach(() => {
  cleanup();
  setTimes([]);
  setWanted(new Set());
});

const app = await loadPluginApp(() => import('./app'));
const gapSlot = app.messageMetadata.find(slot => slot.id === 'gap-marker')!;
const exactSlot = app.messageMetadata.find(slot => slot.id === 'exact-time')!;

function message(
  id: string,
  createdAt: number,
  role: 'user' | 'assistant' = 'assistant',
): ExperimentalMessageMetadataProps['message'] {
  return role === 'user'
    ? { id, threadId: 'thread', messageSeq: 1, createdAt, turnId: null, role: 'user', initiator: 'user' }
    : { id, threadId: 'thread', messageSeq: 1, createdAt, turnId: null, role: 'assistant' };
}

it('registers above and actionRow messageMetadata slots without a content script', () => {
  expect(gapSlot.placement).toBe('above');
  expect(exactSlot.placement).toBe('actionRow');
  expect(app.contentScripts).toEqual([]);
});

it('tracks wanted rows on mount/unmount and renders gap markers for start, pauses, and date changes', () => {
  const start = new Date(2026, 9, 19, 12).getTime();
  setTimes([
    { id: 'first', timestamp: start, previousTimestamp: null, role: 'user' },
    { id: 'near', timestamp: start + 60_000, previousTimestamp: start, role: 'assistant' },
    { id: 'gap', timestamp: start + 660_000, previousTimestamp: start + 60_000, role: 'assistant' },
    { id: 'unknown', timestamp: start + 9_999_999, role: 'assistant' },
    {
      id: 'midnight',
      timestamp: new Date(2026, 9, 20, 0, 1).getTime(),
      previousTimestamp: new Date(2026, 9, 19, 23, 59).getTime(),
      role: 'user',
    },
  ]);

  const first = renderSlot(gapSlot, { message: message('first', start, 'user') });
  const near = renderSlot(gapSlot, { message: message('near', start + 60_000) });
  const gap = renderSlot(gapSlot, { message: message('gap', start + 660_000) });
  const unknown = renderSlot(gapSlot, { message: message('unknown', start + 9_999_999) });
  const midnight = renderSlot(gapSlot, { message: message('midnight', new Date(2026, 9, 20, 0, 1).getTime(), 'user') });

  expect([...getWanted()].sort()).toEqual(['first', 'gap', 'midnight', 'near', 'unknown']);
  expect(first.container.querySelector('time.bb-message-time')?.getAttribute('aria-label')).toMatch(/^Conversation starts /);
  expect(near.container.querySelector('time')).toBeNull();
  expect(gap.container.querySelector('time.bb-message-time')?.getAttribute('aria-label')).toMatch(/^Conversation resumes /);
  expect(unknown.container.querySelector('time')).toBeNull();
  expect(midnight.container.querySelector('time.bb-message-time')?.getAttribute('aria-label')).toMatch(/^Conversation resumes /);

  first.lifecycle.unmount();
  expect(getWanted().has('first')).toBe(false);
  expect(near.container.querySelector('time')).toBeNull();
});

it('updates gap markers reactively when timeline metadata arrives or changes start of history', () => {
  const start = new Date(2026, 9, 19, 12).getTime();
  const slot = renderSlot(gapSlot, { message: message('later', start + 3_600_000, 'user') });

  expect(slot.container.querySelector('time')).toBeNull();

  act(() => {
    setTimes([{ id: 'later', timestamp: start + 3_600_000, previousTimestamp: start, role: 'user' }]);
  });
  expect(slot.container.querySelector('time.bb-message-time')?.getAttribute('aria-label')).toMatch(/^Conversation resumes /);

  act(() => {
    setTimes([{ id: 'later', timestamp: start + 3_600_000, previousTimestamp: null, role: 'user' }]);
  });
  expect(slot.container.querySelector('time.bb-message-time')?.getAttribute('aria-label')).toMatch(/^Conversation starts /);

  act(() => {
    setTimes([]);
  });
  expect(slot.container.querySelector('time')).toBeNull();
});

it('renders exact message time from slot createdAt and updates from recorded timeline times', () => {
  const assistant = renderSlot(exactSlot, { message: message('a', 1000, 'assistant') });
  const time = assistant.container.querySelector<HTMLTimeElement>('time.bb-message-exact')!;
  expect(time.dateTime).toBe('1970-01-01T00:00:01.000Z');
  expect(time.getAttribute('aria-label')).toMatch(/^Message started /);

  act(() => {
    setTimes([{ id: 'a', timestamp: 2000, role: 'assistant' }]);
  });
  expect(assistant.container.querySelector<HTMLTimeElement>('time.bb-message-exact')?.dateTime).toBe('1970-01-01T00:00:02.000Z');

  const user = renderSlot(exactSlot, { message: message('u', 3000, 'user') });
  expect(user.container.querySelector<HTMLTimeElement>('time.bb-message-exact')?.getAttribute('aria-label')).toMatch(/^Message sent /);
});
