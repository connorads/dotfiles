// @vitest-environment jsdom
import { beforeAll, expect, test, vi } from 'vitest';
import { fireEvent, waitFor } from '@testing-library/react';
import { loadPluginApp, renderSlot } from '@get-bb/plugin-sdk/testing/app';
import type { PluginRpcTestHandlers } from '@get-bb/plugin-sdk/testing/app';
import type { ThreadHeaderChipProps } from '@bb-plugins/chip/header';
import type { rpcContract } from './contracts.ts';
import type { ExperimentState } from './src/experiment.ts';
import { EV_PROBE_PROMPT } from './popover.tsx';

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
});

const defaultProps: ThreadHeaderChipProps = {
  threadId: 'thr_test',
  projectId: 'proj_test',
  isCompactViewport: false,
};

async function render(
  thread: PluginRpcTestHandlers<typeof rpcContract>['thread'],
  props: ThreadHeaderChipProps = defaultProps,
) {
  const app = await loadPluginApp(() => import('./app.tsx'));
  const registration = app.threadHeaderActions[0];
  if (!registration) throw new Error('Missing claude-experiments header chip.');
  return renderSlot<ThreadHeaderChipProps, typeof rpcContract>(registration, props, { rpc: { thread } });
}

test('stays hidden when thread has no active or historical experiment', async () => {
  const slot = await render(() => null);
  try {
    await waitFor(() => expect(slot.container.innerHTML).toBe(''));
  } finally {
    slot.lifecycle.unmount();
  }
});

test('renders active experiment chip and opens details popover with copy controls', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

  const state: ExperimentState = {
    active: '604969e91dab83cd',
    totalLatches: 19,
    experimentLatches: 19,
    lastModel: 'claude-opus-5-5',
    lastEffort: 'xhigh',
    lastSeenAt: Date.parse('2026-11-06T22:47:00.000Z'),
    experiments: [{
      atis: '604969e91dab83cd',
      latches: 19,
      requests: 12,
      firstSeenAt: Date.parse('2026-11-06T13:14:00.000Z'),
      lastSeenAt: Date.parse('2026-11-06T22:47:00.000Z'),
      models: ['claude-opus-5-5'],
      experimentKey: 'claude_code_sample_exp',
    }],
  };

  const slot = await render(() => state);
  try {
    const chip = await slot.findByRole('button');
    expect(chip.textContent).toBe('exp 604969');
    expect(chip.getAttribute('title')).toContain('Active Claude experiment: 604969e91dab83cd');

    fireEvent.click(chip);
    const dialog = await slot.findByRole('dialog', { name: 'Claude experiment details' });
    expect(dialog.textContent).toContain('Active experiment');
    expect(dialog.textContent).toContain('604969e91dab83cd');
    expect(dialog.textContent).toContain('claude_code_sample_exp');
    expect(dialog.textContent).toContain('12 req');
    expect(dialog.textContent).toContain('opus-5-5');

    fireEvent.click(slot.getByRole('button', { name: 'Copy EV probe' }));
    expect(writeText).toHaveBeenCalledWith(EV_PROBE_PROMPT);
  } finally {
    slot.lifecycle.unmount();
  }
});

test('renders muted historical chip when an experiment returned to baseline', async () => {
  const state: ExperimentState = {
    active: null,
    totalLatches: 10,
    experimentLatches: 4,
    lastModel: 'claude-sonnet-5-5',
    lastEffort: 'high',
    lastSeenAt: 2000,
    experiments: [{
      atis: 'ac0d0280b7b3618b',
      latches: 4,
      requests: 2,
      firstSeenAt: 1000,
      lastSeenAt: 1500,
      models: ['claude-sonnet-5-5'],
      experimentKey: null,
    }],
  };

  const slot = await render(() => state);
  try {
    const chip = await slot.findByRole('button');
    expect(chip.textContent).toBe('was ac0d02');
    expect(chip.querySelector('.ce-inactive')).not.toBeNull();
  } finally {
    slot.lifecycle.unmount();
  }
});

test('appears live when realtime experiment-changed arrives', async () => {
  let current: ExperimentState | null = null;
  const slot = await render(() => current);
  try {
    await waitFor(() => expect(slot.container.innerHTML).toBe(''));
    current = {
      active: 'ac0d0280b7b3618b',
      totalLatches: 1,
      experimentLatches: 1,
      lastModel: 'claude-sonnet-5-5',
      lastEffort: 'xhigh',
      lastSeenAt: 1000,
      experiments: [{
        atis: 'ac0d0280b7b3618b',
        latches: 1,
        requests: 1,
        firstSeenAt: 1000,
        lastSeenAt: 1000,
        models: ['claude-sonnet-5-5'],
        experimentKey: null,
      }],
    };
    await slot.emitRealtime('experiment-changed', { threadId: 'thr_test' });
    const chip = await slot.findByRole('button');
    expect(chip.textContent).toBe('exp ac0d02');
  } finally {
    slot.lifecycle.unmount();
  }
});
