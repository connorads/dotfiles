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

test('registers fallback providers and dynamically discovered providers once each', async () => {
  const registered: { providerId: string; resolve: EnvResolver }[] = [];
  const warnings: string[] = [];

  const result = await registerProviderEnv(
    {
      providers: {
        experimental_contributeEnv(providerId, resolve) {
          registered.push({ providerId, resolve });
        },
      },
      sdk: {
        providers: {
          list: async () => [
            { id: 'claude-code' },
            { id: 'acp-antigravity' },
            { id: 'acp-antigravity-profile-work' },
            { id: 'acp-antigravity-profile-work' },
            { id: '' },
            { id: '   ' },
            { id: 'acp-custom' },
          ],
        },
      },
      log: { warn: message => { warnings.push(message); } },
    },
    noopResolve,
  );

  const expected = [...EXPECTED_FALLBACK, 'acp-antigravity-profile-work', 'acp-custom'];
  assert.deepEqual(FALLBACK_PROVIDERS, EXPECTED_FALLBACK);
  assert.deepEqual(result, expected);
  assert.deepEqual(registered.map(entry => entry.providerId), expected);
  assert.ok(registered.every(entry => entry.resolve === noopResolve));
  assert.deepEqual(warnings, []);
});

test('falls back to the built-in providers when provider listing rejects', async () => {
  const registered: string[] = [];
  const warnings: string[] = [];

  const result = await registerProviderEnv(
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

  assert.deepEqual(result, EXPECTED_FALLBACK);
  assert.deepEqual(registered, EXPECTED_FALLBACK);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /loopback unavailable/);
});

test('falls back gracefully when sdk is missing or throws on access', async () => {
  const missingSdkRegistered: string[] = [];
  await registerProviderEnv(
    {
      providers: {
        experimental_contributeEnv(providerId) {
          missingSdkRegistered.push(providerId);
        },
      },
    },
    noopResolve,
  );
  assert.deepEqual(missingSdkRegistered, EXPECTED_FALLBACK);

  const throwingSdkRegistered: string[] = [];
  const warnings: string[] = [];
  await registerProviderEnv(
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
  assert.deepEqual(throwingSdkRegistered, EXPECTED_FALLBACK);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /SDK not bound/);
});
