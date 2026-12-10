import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FALLBACK_PROVIDERS, registerProviderEnv, type EnvResolver } from './providers.ts';

const EXPECTED_FALLBACK = [
  'claude-code',
  'codex',
  'pi',
  'acp-antigravity',
  'acp-antigravity-profile-secondary',
  'acp-opencode',
  'acp-grok',
  'acp-omp',
];

const noopResolve: EnvResolver = () => [];

test('registers fallbacks immediately without blocking on provider listing, then adds discovered providers once listing resolves', async () => {
  const registered: { providerId: string; resolve: EnvResolver }[] = [];
  const warnings: string[] = [];
  let releaseList!: (providers: readonly { readonly id: string }[]) => void;
  const listPromise = new Promise<readonly { readonly id: string }[]>(resolve => {
    releaseList = resolve;
  });

  const handle = registerProviderEnv(
    {
      providers: {
        experimental_contributeEnv(providerId, resolve) {
          registered.push({ providerId, resolve });
        },
      },
      sdk: {
        providers: {
          list: () => listPromise,
        },
      },
      log: { warn: message => { warnings.push(message); } },
    },
    noopResolve,
  );

  assert.deepEqual(FALLBACK_PROVIDERS, EXPECTED_FALLBACK);
  assert.deepEqual(handle.registered, EXPECTED_FALLBACK);
  assert.deepEqual(registered.map(entry => entry.providerId), EXPECTED_FALLBACK);

  releaseList([
    { id: 'claude-code' },
    { id: 'acp-antigravity' },
    { id: 'acp-antigravity-profile-work' },
    { id: 'acp-antigravity-profile-work' },
    { id: '' },
    { id: '   ' },
    { id: 'acp-custom' },
  ]);

  const discovered = await handle.discovery;
  const expected = [...EXPECTED_FALLBACK, 'acp-antigravity-profile-work', 'acp-custom'];
  assert.deepEqual(discovered, ['acp-antigravity-profile-work', 'acp-custom']);
  assert.deepEqual(registered.map(entry => entry.providerId), expected);
  assert.ok(registered.every(entry => entry.resolve === noopResolve));
  assert.deepEqual(warnings, []);
});

test('skips discovered registrations when disposed before provider listing resolves', async () => {
  const registered: string[] = [];
  const warnings: string[] = [];
  let releaseList!: (providers: readonly { readonly id: string }[]) => void;
  const listPromise = new Promise<readonly { readonly id: string }[]>(resolve => {
    releaseList = resolve;
  });

  const handle = registerProviderEnv(
    {
      providers: {
        experimental_contributeEnv(providerId) {
          registered.push(providerId);
        },
      },
      sdk: {
        providers: {
          list: () => listPromise,
        },
      },
      log: { warn: message => { warnings.push(message); } },
    },
    noopResolve,
  );

  handle.dispose();
  releaseList([{ id: 'acp-late' }]);

  assert.deepEqual(await handle.discovery, []);
  assert.deepEqual(registered, EXPECTED_FALLBACK);
  assert.deepEqual(warnings, []);
});

test('falls back to the built-in providers when provider listing rejects', async () => {
  const registered: string[] = [];
  const warnings: string[] = [];

  const handle = registerProviderEnv(
    {
      providers: {
        experimental_contributeEnv(providerId) {
          registered.push(providerId);
        },
      },
      sdk: {
        providers: {
          list: async () => {
            throw new Error('loopback unavailable');
          },
        },
      },
      log: { warn: message => { warnings.push(message); } },
    },
    noopResolve,
  );

  assert.deepEqual(await handle.discovery, []);
  assert.deepEqual(handle.registered, EXPECTED_FALLBACK);
  assert.deepEqual(registered, EXPECTED_FALLBACK);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /loopback unavailable/);
});

test('falls back gracefully when sdk is missing or throws on access', async () => {
  const missingSdkRegistered: string[] = [];
  const missingHandle = registerProviderEnv(
    {
      providers: {
        experimental_contributeEnv(providerId) {
          missingSdkRegistered.push(providerId);
        },
      },
    },
    noopResolve,
  );
  assert.deepEqual(await missingHandle.discovery, []);
  assert.deepEqual(missingSdkRegistered, EXPECTED_FALLBACK);

  const throwingSdkRegistered: string[] = [];
  const warnings: string[] = [];
  const throwingHandle = registerProviderEnv(
    {
      providers: {
        experimental_contributeEnv(providerId) {
          throwingSdkRegistered.push(providerId);
        },
      },
      get sdk(): never {
        throw new Error('SDK not bound');
      },
      log: { warn: message => { warnings.push(message); } },
    },
    noopResolve,
  );
  assert.deepEqual(await throwingHandle.discovery, []);
  assert.deepEqual(throwingSdkRegistered, EXPECTED_FALLBACK);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /SDK not bound/);
});

test('ensure registers unseen providers once each and stops after dispose', async () => {
  const registered: string[] = [];

  const handle = registerProviderEnv(
    {
      providers: {
        experimental_contributeEnv(providerId) {
          registered.push(providerId);
        },
      },
      sdk: {
        providers: {
          list: async () => [{ id: 'acp-runtime' }],
        },
      },
    },
    noopResolve,
  );

  assert.equal(handle.ensure('claude-code'), false);
  assert.equal(handle.ensure('   '), false);
  assert.equal(handle.ensure('acp-runtime'), true);
  assert.equal(handle.ensure('acp-runtime'), false);
  assert.deepEqual(await handle.discovery, []);
  assert.deepEqual(registered, [...EXPECTED_FALLBACK, 'acp-runtime']);

  handle.dispose();
  assert.equal(handle.ensure('acp-after-dispose'), false);
  assert.deepEqual(registered, [...EXPECTED_FALLBACK, 'acp-runtime']);
});
