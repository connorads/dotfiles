// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup } from '@testing-library/react';
import { toast } from 'sonner';
import { experimental_makeActionContext } from '@get-bb/plugin-sdk/testing';
import {
  loadPluginApp,
  renderSlot,
  type RenderSlotOptions,
} from '@get-bb/plugin-sdk/testing/app';
import {
  experimental_MESSAGE_ACTION_GROUPS,
  type ExperimentalMessageActionSelectionInput,
} from '@get-bb/plugin-sdk/app';

afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
});

type Selection = ExperimentalMessageActionSelectionInput<unknown>['selection'];

function selectionInput(
  selection: Selection,
  settled = true,
): ExperimentalMessageActionSelectionInput<unknown> {
  return {
    ...experimental_makeActionContext(),
    message: {
      id: 'msg_1',
      threadId: 'thr_1',
      role: 'assistant',
      text: selection.markdown,
      sourceSeqEnd: 1,
      experimental_messageSeq: 1,
      experimental_settled: settled,
      experimental_attachments: [],
      experimental_imageUrls: [],
    },
    requestEdit: null,
    data: undefined,
    selection,
  };
}

async function setup(options: RenderSlotOptions = {}) {
  const captured = await loadPluginApp(() => import('../app.tsx'));
  const action = captured.messageActions.find(item => item.id === 'copy-selection-for-slack');
  if (!action) throw new Error('message action missing');
  // Clipboard writes and toasts are recorded on the most recently rendered slot.
  const { inspection } = renderSlot({ component: () => null }, {}, options);
  return { action, inspection };
}

async function runOn(action: Awaited<ReturnType<typeof setup>>['action'], selection: Selection) {
  const item = action.experimental_selectionItem?.(selectionInput(selection));
  if (!item) throw new Error('selection item missing');
  await item.run({
    invokedFrom: 'selection',
    confirm: () => {
      throw new Error('Selection menu actions cannot show inline confirmation');
    },
  });
  return item;
}

describe('copy-selection-for-slack', () => {
  it('registers a selection-only action in the compose group', async () => {
    const { action } = await setup();

    expect(action).toMatchObject({
      title: 'Copy for Slack',
      icon: 'Copy',
      experimental_group: experimental_MESSAGE_ACTION_GROUPS.compose,
    });
    expect(action).not.toHaveProperty('experimental_item');
    expect(action).not.toHaveProperty('run');
  });

  it('copies a quoted multi-paragraph draft via fallback and reports HTML fallback in the toast', async () => {
    const { action, inspection } = await setup();
    const successToast = vi.spyOn(toast, 'success');

    const item = await runOn(action, {
      text: 'Rollout complete.\nQueue drained\nAlerts quiet',
      markdown: '> Rollout **complete**.\n> \n> - Queue drained\n> - Alerts quiet',
    });

    expect(item.label).toBe('Copy for Slack');
    expect(inspection.experimental_clipboardWrites).toEqual([
      {
        text: 'Rollout **complete**.\n\n- Queue drained\n- Alerts quiet',
        html: '<p>Rollout <strong>complete</strong>.</p><ul><li>Queue drained</li><li>Alerts quiet</li></ul>',
      },
    ]);
    expect(successToast).toHaveBeenCalledWith('Copied as HTML (Slack format unavailable)');
    expect(inspection.experimental_errorToasts).toEqual([]);
  });

  it('shows Copied for Slack when slack/texty copy event succeeds', async () => {
    const { action, inspection } = await setup();
    const successToast = vi.spyOn(toast, 'success');
    const written = new Map<string, string>();
    Object.defineProperty(document, 'execCommand', {
      value: vi.fn((command: string) => {
        if (command !== 'copy') return false;
        const event = new Event('copy', { cancelable: true }) as ClipboardEvent;
        Object.defineProperty(event, 'clipboardData', {
          value: {
            setData: (mime: string, value: string) => {
              written.set(mime, value);
            },
          },
        });
        window.dispatchEvent(event);
        return true;
      }),
      configurable: true,
      writable: true,
    });

    try {
      await runOn(action, {
        text: 'Rollout complete.',
        markdown: '> Rollout **complete**.',
      });

      expect(written.get('slack/texty')).toContain('"bold":true');
      expect(successToast).toHaveBeenCalledWith('Copied for Slack');
      expect(inspection.experimental_clipboardWrites).toEqual([]);
      expect(inspection.experimental_errorToasts).toEqual([]);
    } finally {
      delete (document as { execCommand?: unknown }).execCommand;
    }
  });

  it('copies text selected inside a text fence as written', async () => {
    const { action, inspection } = await setup();
    const source = 'Plain **text**\n>= 2 replicas';

    await runOn(action, { text: source, markdown: source });

    expect(inspection.experimental_clipboardWrites).toEqual([
      {
        text: 'Plain **text**\n>= 2 replicas',
        html: '<p>Plain <strong>text</strong><br>&gt;= 2 replicas</p>',
      },
    ]);
  });

  it.each([
    ['a streaming message', { text: 'Hello', markdown: '> Hello' }, false],
    ['a blank selection', { text: '', markdown: ' \n ' }, true],
    ['an empty quote', { text: '', markdown: '>\n>' }, true],
    ['a selection with nothing to copy', { text: '[]()', markdown: '[]()' }, true],
  ])('offers nothing for %s', async (_name, selection, settled) => {
    const { action } = await setup();

    expect(action.experimental_selectionItem?.(selectionInput(selection, settled))).toBeNull();
  });

  it('shows one error toast when the clipboard write fails', async () => {
    const { action, inspection } = await setup({ experimental_copyToClipboard: async () => false });
    const successToast = vi.spyOn(toast, 'success');

    await runOn(action, { text: 'Hello', markdown: '> Hello' });

    expect(successToast).not.toHaveBeenCalled();
    expect(inspection.experimental_errorToasts).toHaveLength(1);
    expect(inspection.experimental_errorToasts[0]?.fallbackMessage).toBe("Couldn't copy for Slack");
  });
});
