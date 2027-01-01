// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { renderSlot } from '@get-bb/plugin-sdk/testing/app';
import { afterEach, describe, expect, it } from 'vitest';
import { NoteView } from './NoteView.tsx';

const VAULT = '/synthetic/vault';
const beta = {
  relPath: 'notes/beta.md',
  absolutePath: `${VAULT}/notes/beta.md`,
  title: 'Beta',
  noteType: null,
};

afterEach(() => {
  cleanup();
  document.getSelection()?.removeAllRanges();
});

describe('NoteView quotes', () => {
  it.each([
    ['its own text', 'Written in alpha.', 'notes/alpha.md'],
    ['an embedded note', 'Written in beta.', 'notes/beta.md'],
  ])('names the source of %s', async (_, words, source) => {
    // jsdom has no layout.
    const box = new DOMRect(0, 0, 100, 20);
    Range.prototype.getBoundingClientRect = () => box;
    Range.prototype.getClientRects = () => Object.assign([box], { item: () => box });

    const slot = renderSlot({ component: NoteView }, {
      content: 'Written in alpha.\n\n![[beta]]\n',
      fileUrl: 'http://127.0.0.1/synthetic/notes/alpha.md',
      vaultRoot: VAULT,
      vaultName: 'Synthetic',
      relPath: 'notes/alpha.md',
      documentPath: `${VAULT}/notes/alpha.md`,
      hostId: 'host_synthetic',
      workspaceRoot: VAULT,
      environmentId: null,
      sourceKind: 'host',
    }, {
      composer: { scope: { kind: 'thread', threadId: 'thr_synthetic', projectId: 'proj_synthetic', environmentId: null } },
      rpc: {
        inspectNote: () => ({
          hostId: 'host_synthetic',
          previewBaseUrl: null,
          resolutions: {
            beta: {
              rawTarget: 'beta',
              status: 'resolved',
              resolvedPath: beta.relPath,
              absolutePath: beta.absolutePath,
              kind: 'note',
              candidates: [beta],
            },
          },
          backlinks: [],
          localGraph: { nodes: [], edges: [] },
          noteCount: 2,
        }),
        hoverPreview: () => ({ ...beta, found: true, tags: [], markdown: 'Written in beta.', truncated: false }),
      },
    });

    const text = (await screen.findByText(words)).firstChild!;
    act(() => {
      document.getSelection()!.setBaseAndExtent(text, 0, text, words.length);
      document.dispatchEvent(new Event('selectionchange'));
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Quote' }));
    await screen.findByRole('status');
    expect(slot.inspection.composer.text).toBe(`From \`${source}\`:\n\n> ${words}\n\n`);
  });
});
