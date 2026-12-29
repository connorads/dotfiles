import { afterEach, describe, expect, it } from 'vitest';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import draftCardsPlugin, { DRAFT_CARDS_INSTRUCTION } from './server.ts';

describe('draft-cards server plugin', () => {
  let disposeHost: (() => Promise<void>) | null = null;

  afterEach(async () => {
    if (disposeHost) {
      await disposeHost();
      disposeHost = null;
    }
  });

  it('registers the concise draft-cards agent instruction', () => {
    const { bb, harness } = createFakePluginHost({ pluginId: 'draft-cards' });
    disposeHost = () => harness.lifecycle.dispose();

    draftCardsPlugin(bb);

    const provider = harness.inspection.registrations.instructionProvider;
    expect(provider).not.toBeNull();

    const text = provider?.({ threadId: 'thr_1', projectId: 'prj_1' });
    expect(text).toBe(DRAFT_CARDS_INSTRUCTION);
  });
});
