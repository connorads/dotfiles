// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup } from '@testing-library/react';
import { renderSlot } from '@get-bb/plugin-sdk/testing/app';
import { writeClipboard } from './clipboard.ts';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function installExecCommandMock(dispatchCopyEvent: boolean, result: boolean) {
  const written = new Map<string, string>();
  const execMock = vi.fn((command: string) => {
    if (command !== 'copy') return false;
    if (dispatchCopyEvent) {
      const event = new Event('copy', { cancelable: true }) as ClipboardEvent;
      Object.defineProperty(event, 'clipboardData', {
        value: {
          setData: (mime: string, value: string) => {
            written.set(mime, value);
          },
        },
      });
      window.dispatchEvent(event);
    }
    return result;
  });
  Object.defineProperty(document, 'execCommand', {
    value: execMock,
    configurable: true,
    writable: true,
  });
  return { written, execMock };
}

describe('writeClipboard', () => {
  it('writes custom MIME types alongside text/plain and text/html via copy event', async () => {
    const { inspection } = renderSlot({ component: () => null }, {});
    const { written, execMock } = installExecCommandMock(true, true);

    const result = await writeClipboard({
      text: 'Rollout **complete**',
      html: '<p>Rollout <strong>complete</strong></p>',
      custom: { 'slack/texty': '{"ops":[{"insert":"Rollout "},{"insert":"complete","attributes":{"bold":true}},{"insert":"\\n"}]}' },
    });

    expect(result).toBe('copied');
    expect(execMock).toHaveBeenCalledWith('copy');
    expect(written.get('text/plain')).toBe('Rollout **complete**');
    expect(written.get('text/html')).toBe('<p>Rollout <strong>complete</strong></p>');
    expect(written.get('slack/texty')).toContain('"bold":true');
    expect(inspection.experimental_clipboardWrites).toEqual([]);
  });

  it('returns fallback when custom MIME copy fails and experimental_copyToClipboard succeeds', async () => {
    const { inspection } = renderSlot({ component: () => null }, {});
    installExecCommandMock(true, false);

    const result = await writeClipboard({
      text: 'Rollout **complete**',
      html: '<p>Rollout <strong>complete</strong></p>',
      custom: { 'slack/texty': '{"ops":[]}' },
    });

    expect(result).toBe('fallback');
    expect(inspection.experimental_clipboardWrites).toEqual([
      {
        text: 'Rollout **complete**',
        html: '<p>Rollout <strong>complete</strong></p>',
      },
    ]);
  });

  it('returns failed when both custom MIME copy and fallback fail', async () => {
    renderSlot({ component: () => null }, {}, { experimental_copyToClipboard: async () => false });
    installExecCommandMock(true, false);

    const result = await writeClipboard({
      text: 'Rollout **complete**',
      html: '<p>Rollout <strong>complete</strong></p>',
      custom: { 'slack/texty': '{"ops":[]}' },
    });

    expect(result).toBe('failed');
  });

  it('uses experimental_copyToClipboard directly when no custom MIME types are present', async () => {
    const { inspection } = renderSlot({ component: () => null }, {});
    const { execMock } = installExecCommandMock(true, true);

    const result = await writeClipboard({ text: 'Plain text' });

    expect(result).toBe('copied');
    expect(execMock).not.toHaveBeenCalled();
    expect(inspection.experimental_clipboardWrites).toEqual([{ text: 'Plain text' }]);
  });
});
