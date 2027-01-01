import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { experimental_createHostEntryHarness } from '@get-bb/plugin-sdk/testing/host';
import entry from '../host.ts';
import plugin from '../server.ts';
import { fixtureGit, tempDir } from './test-git.ts';

test('a checkout below its repository opens in Diff Viewer at the repository root', async () => {
  const repo = tempDir(), below = join(repo, 'packages', 'web');
  mkdirSync(below, { recursive: true });
  fixtureGit(repo, 'init', '-q');
  const host = experimental_createHostEntryHarness(entry);
  const { bb, harness } = createFakePluginHost({
    sdk: {
      threads: { get: async () => makeThreadResponse({ environmentId: 'env_example' }) },
      environments: { get: async () => ({ id: 'env_example', hostId: 'host_example', path: below }) },
    },
    experimental_callHostRpc: ({ method, input }) => host.experimental_call(method as 'select', input as never),
  });
  plugin(bb);
  try {
    const target = (root: string) => harness.behavior.callRpc('reviewTarget', { threadId: 'thr_example', root });
    assert.deepEqual(await target(below), { hostId: 'host_example', path: repo });
    await assert.rejects(target(repo), /selection changed/);
  } finally { await harness.lifecycle.dispose(); await host.experimental_dispose(); }
});
