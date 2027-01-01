import { expect, it, vi } from 'vitest';
import { contextTabOpener, openPanels, registerContextTab } from './panel-tab';

it('registers a flush thread tab, and nothing on a BB without tabs', () => {
  const experimental_tab = vi.fn();
  const component = () => null;
  expect(registerContextTab({ slots: { experimental_tab } }, component)).toBe(true);
  expect(experimental_tab).toHaveBeenCalledWith({ id: 'context', context: { kind: 'thread' }, availability: 'action', title: 'Context', icon: 'Layers', layout: 'flush', component });
  expect(registerContextTab({ slots: {} }, component)).toBe(false);
});
it('opens the same tab each time and passes on a refusal', () => {
  const openTab = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
  const opener = contextTabOpener({ openTab });
  expect([opener?.(), opener?.()]).toEqual([true, false]);
  expect(openTab).toHaveBeenCalledWith({ tab: { id: 'context', context: { kind: 'thread' }, availability: 'action' } });
  expect(contextTabOpener({ openFixedTab: () => true })).toBeNull();
});
it('knows a thread as open until its last panel closes', () => {
  const listener = vi.fn();
  const stop = openPanels.subscribe(listener);
  const [first, second] = [openPanels.track('thread-a'), openPanels.track('thread-a')];
  first();
  expect([openPanels.has('thread-a'), openPanels.has('thread-b'), openPanels.has(null)]).toEqual([true, false, false]);
  second();
  expect(openPanels.has('thread-a')).toBe(false);
  expect(listener).toHaveBeenCalledTimes(4);
  stop();
});
