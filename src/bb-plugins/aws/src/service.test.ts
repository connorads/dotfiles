import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { Broker, MAX_REPORTED_LIFETIME_MS, parseSignInPrompt, type RunGranted } from './broker.ts';
import { AwsService, type Kv } from './service.ts';

const NOW = Date.parse('2026-11-13T12:00:00Z');

function memoryKv(): Kv {
  const rows = new Map<string, unknown>();
  return { get: async <T>(key: string) => rows.get(key) as T | undefined, set: async (key, value) => { rows.set(key, value); } };
}

/** A fake Granted: profiles in `signedOut` need --auto-login, others mint. */
function fakeGranted(signedOut = new Set<string>(), now = () => NOW) {
  const calls: string[][] = [];
  const run: RunGranted = async args => {
    calls.push(args);
    const profile = args[args.indexOf('--profile') + 1]!;
    if (signedOut.has(profile) && !args.includes('--auto-login')) {
      return { code: 1, stdout: '', stderr: '\u001b[0;31m[✘] error when retrieving credentials from custom process. please login using \'granted sso login\' or set --auto-login' };
    }
    signedOut.delete(profile);
    if (profile === 'static') return { code: 0, stderr: '', stdout: JSON.stringify({ Version: 1, AccessKeyId: 'AKIASTATIC', SecretAccessKey: 'secret' }) };
    return { code: 0, stderr: '', stdout: JSON.stringify({
      Version: 1, AccessKeyId: `ASIA${profile.toUpperCase()}`, SecretAccessKey: 'secret', SessionToken: 'session',
      Expiration: new Date(now() + 60 * 60_000).toISOString(),
    }) };
  };
  return { run, calls };
}

function setup(signedOut?: Set<string>, now = () => NOW, onChange?: () => void) {
  const granted = fakeGranted(signedOut, now);
  const regions = new Map<string, string | null>();
  const service = new AwsService({
    kv: memoryKv(),
    broker: new Broker(granted.run, now),
    profiles: async () => [{ name: 'dev', region: 'eu-west-1' }, { name: 'prod/ReadOnly', region: null }, { name: 'static', region: null }],
    writeRegion: async (threadId, region) => { regions.set(threadId, region); },
    now,
    onChange,
  });
  return { service, granted, regions };
}

test('a thread with no profile gets 404 and no Granted call', async () => {
  const { service, granted } = setup();
  const token = await service.token('t1');
  const served = await service.serve('t1', token);
  assert.equal(served.status, 404);
  assert.equal(granted.calls.length, 0);
});

test('only the thread token reads that thread', async () => {
  const { service } = setup();
  const t1 = await service.token('t1');
  const t2 = await service.token('t2');
  await service.setChoice('t1', { profile: 'dev', region: null });
  assert.equal((await service.serve('t1', t2)).status, 403);
  assert.equal((await service.serve('t1', null)).status, 401);
  assert.equal((await service.serve('t1', t1)).status, 200);
  assert.equal(await service.token('t1'), t1, 'token is stable');
});

test('serves the selected profile, caps the lifetime and caches the mint', async () => {
  const { service, granted } = setup();
  const token = await service.token('t1');
  await service.setChoice('t1', { profile: 'dev', region: null });
  const first = await service.serve('t1', token);
  const second = await service.serve('t1', `Bearer ${token}`);
  assert.equal(first.status, 200);
  assert.deepEqual(second, first);
  if (first.status !== 200) return;
  assert.equal(first.body.AccessKeyId, 'ASIADEV');
  assert.equal(first.body.Expiration, new Date(NOW + MAX_REPORTED_LIFETIME_MS).toISOString());
  assert.equal(granted.calls.length, 1);
  assert.ok(!granted.calls[0]!.includes('--auto-login'), 'a mint never opens a browser');
});

test('switching profile mid-thread changes the next answer', async () => {
  const { service } = setup();
  const token = await service.token('t1');
  await service.setChoice('t1', { profile: 'dev', region: null });
  await service.serve('t1', token);
  await service.setChoice('t1', { profile: 'prod/ReadOnly', region: null });
  const served = await service.serve('t1', token);
  assert.equal(served.status === 200 && served.body.AccessKeyId, 'ASIAPROD/READONLY');
});

test('an expired sign-in returns 503 until the person signs in from BB', async () => {
  const { service, granted } = setup(new Set(['dev']));
  const token = await service.token('t1');
  await service.setChoice('t1', { profile: 'dev', region: null });
  const blocked = await service.serve('t1', token);
  assert.equal(blocked.status, 503);
  assert.match(blocked.status === 503 ? blocked.body.message : '', /Do not sign in to AWS yourself/);
  assert.ok(service.signInNeeded.has('dev'));
  assert.deepEqual(await service.signIn('dev'), { ok: true });
  assert.ok(granted.calls.at(-1)!.includes('--auto-login'));
  assert.ok(!service.signInNeeded.has('dev'));
  assert.equal((await service.serve('t1', token)).status, 200);
});

test('region comes from the override, else the profile', async () => {
  const { service, regions } = setup();
  await service.setChoice('t1', { profile: 'dev', region: null });
  assert.equal(regions.get('t1'), 'eu-west-1');
  await service.setChoice('t1', { profile: 'dev', region: 'us-east-1' });
  assert.equal(regions.get('t1'), 'us-east-1');
  await service.setChoice('t1', { profile: null, region: null });
  assert.equal(regions.get('t1'), null);
});

test('rejects unknown profiles and malformed regions', async () => {
  const { service } = setup();
  await assert.rejects(service.setChoice('t1', { profile: 'nope', region: null }), /No AWS profile/);
  await assert.rejects(service.setChoice('t1', { profile: 'dev', region: 'eu-west-1\n[profile x]' }), /not an AWS region/);
});

test('the AWS CLI reads credentials from the endpoint with the thread token', async () => {
  // The CLI checks expiry against the real clock.
  const { service } = setup(undefined, Date.now);
  const token = await service.token('t1');
  await service.setChoice('t1', { profile: 'dev', region: null });
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const served = await service.serve(url.searchParams.get('thread'), req.headers.authorization ?? null);
    res.writeHead(served.status, { 'content-type': 'application/json' }).end(JSON.stringify(served.body));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const { stdout } = await promisify(execFile)('aws', ['configure', 'export-credentials', '--format', 'process'], {
      env: {
        PATH: process.env['PATH'], HOME: process.env['HOME'],
        AWS_CONFIG_FILE: '/dev/null', AWS_SHARED_CREDENTIALS_FILE: '/dev/null', AWS_EC2_METADATA_DISABLED: 'true',
        AWS_CONTAINER_CREDENTIALS_FULL_URI: `http://127.0.0.1:${port}/creds?thread=t1`,
        AWS_CONTAINER_AUTHORIZATION_TOKEN: token,
      },
    });
    assert.equal(JSON.parse(stdout).AccessKeyId, 'ASIADEV');
  } finally {
    server.close();
  }
});

test('choosing a profile mints it before the agent asks', async () => {
  const { service, granted } = setup();
  await service.setChoice('t1', { profile: 'dev', region: null });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(granted.calls.length, 1);
  await service.serve('t1', await service.token('t1'));
  assert.equal(granted.calls.length, 1, 'the request uses the warmed credentials');
});

test('a failure is repeated without running Granted again, with colour codes removed', async () => {
  const { service, granted } = setup(new Set(['dev']));
  const token = await service.token('t1');
  await service.setChoice('t1', { profile: 'dev', region: null });
  await service.serve('t1', token);
  await service.serve('t1', token);
  assert.equal(granted.calls.length, 1);
  assert.ok(!(service.signInNeeded.get('dev') ?? '').includes('\u001b'));
});

test('refuses long-lived IAM user keys', async () => {
  let changes = 0;
  const { service } = setup(undefined, () => NOW, () => { changes++; });
  const token = await service.token('t1');
  const outcome = await service.setChoice('t1', { profile: 'static', region: null });
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.status === 'failed' ? outcome.message : '', /long-lived IAM user keys/);
  assert.match(service.lastError.get('static') ?? '', /long-lived IAM user keys/);
  assert.equal(service.isVerified('static'), false);
  assert.ok(changes >= 2, 'notifies for the saved choice and the recorded error');
  const served = await service.serve('t1', token);
  assert.equal(served.status, 502);
  assert.match(served.status === 502 ? served.body.message : '', /long-lived IAM user keys/);
  assert.doesNotMatch(JSON.stringify(served.body), /AKIA/);
});

test('tracks verified credentials and notifies once when a profile becomes verified', async () => {
  let changes = 0;
  const { service } = setup(undefined, () => NOW, () => { changes++; });
  assert.equal(service.isVerified('dev'), false);
  const res = await service.check('dev');
  assert.equal(res.ok, true);
  assert.equal(service.isVerified('dev'), true);
  assert.equal(changes, 1);
  // Repeating a verified check does not emit redundant change notifications.
  await service.check('dev');
  assert.equal(changes, 1);
});

test('choosing an expired profile reports sign-in immediately and notifies listeners', async () => {
  let changes = 0;
  const { service } = setup(new Set(['dev']), () => NOW, () => { changes++; });
  const outcome = await service.setChoice('t1', { profile: 'dev', region: null });
  assert.equal(outcome.status, 'sign-in');
  assert.ok(service.signInNeeded.has('dev'));
  assert.ok(changes >= 2, 'notifies for the saved choice and the discovered sign-in');
  const before = changes;
  await service.check('dev');
  assert.equal(changes, before, 'repeated unchanged check does not emit a redundant change');
});

test('keepWarm marks a profile as needing sign-in when its session expires', async () => {
  let clock = NOW;
  let changes = 0;
  const signedOut = new Set<string>();
  const { service } = setup(signedOut, () => clock, () => { changes++; });
  assert.equal((await service.setChoice('t1', { profile: 'dev', region: null })).status, 'ok');
  signedOut.add('dev');
  clock += 45 * 60_000;
  const before = changes;
  service.keepWarm();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(service.signInNeeded.has('dev'));
  assert.equal(changes, before + 1);
});

test('parses Granted device verification code and URL from ANSI-coloured output', () => {
  assert.deepEqual(
    parseSignInPrompt('\u001b[0;38;5;240m[i] If the browser does not open automatically, please open this link: https://device.sso.eu-west-1.amazonaws.com/?user_code=ABCD-EFGH\u001b[0m'),
    { url: 'https://device.sso.eu-west-1.amazonaws.com/?user_code=ABCD-EFGH', code: 'ABCD-EFGH' },
  );
  assert.deepEqual(
    parseSignInPrompt('\u001b[0;38;5;240m[i] Code: WXYZ-1234\u001b[0m'),
    { code: 'WXYZ-1234' },
  );
  assert.deepEqual(parseSignInPrompt('[!] Code: AccessDenied'), {});
  assert.deepEqual(parseSignInPrompt('please open this link: javascript:alert(1)'), {});
});

test('signIn streams verification code and URL while waiting, coalesces duplicates, and clears stale sign-in failures', async () => {
  const snapshots: Array<{ code: string | null; url: string | null } | undefined> = [];
  let finishSignIn!: () => void;
  const signedOut = new Set(['dev', 'prod/ReadOnly']);
  let calls = 0;
  const run: RunGranted = async (args, _timeoutMs, options) => {
    calls++;
    const profile = args[args.indexOf('--profile') + 1]!;
    if (!args.includes('--auto-login')) {
      if (signedOut.has(profile)) {
        return { code: 1, stdout: '', stderr: 'please login using \'granted sso login\' or set --auto-login' };
      }
      return {
        code: 0, stderr: '',
        stdout: JSON.stringify({
          Version: 1, AccessKeyId: `ASIA${profile.toUpperCase()}`, SecretAccessKey: 'secret', SessionToken: 'session',
          Expiration: new Date(NOW + 60 * 60_000).toISOString(),
        }),
      };
    }
    // Split a code line across two stderr chunks to verify partial lines never emit truncated codes.
    options?.onStderr?.('\u001b[0;38;5;240m[i] If the browser does not open automatically, please open this link: https://device.sso.eu-west-1.amazonaws.com/?user_code=QWER-TYUI\u001b[0m\n');
    options?.onStderr?.('[i] Code: QW');
    await new Promise<void>(resolve => { finishSignIn = resolve; });
    options?.onStderr?.('ER-TYUI\n');
    signedOut.clear();
    return {
      code: 0, stderr: '',
      stdout: JSON.stringify({
        Version: 1, AccessKeyId: `ASIA${profile.toUpperCase()}`, SecretAccessKey: 'secret', SessionToken: 'session',
        Expiration: new Date(NOW + 60 * 60_000).toISOString(),
      }),
    };
  };
  const service = new AwsService({
    kv: memoryKv(),
    broker: new Broker(run, () => NOW),
    profiles: async () => [{ name: 'dev', region: 'eu-west-1' }, { name: 'prod/ReadOnly', region: null }],
    writeRegion: async () => {},
    now: () => NOW,
    onChange: () => { snapshots.push(service.signingIn.get('dev')); },
  });

  // Fail sibling profile first so it enters the failure cache.
  assert.equal((await service.setChoice('t2', { profile: 'prod/ReadOnly', region: null })).status, 'sign-in');
  const first = service.signIn('dev');
  const duplicate = service.signIn('dev');
  assert.deepEqual(service.signingIn.get('dev'), {
    code: 'QWER-TYUI',
    url: 'https://device.sso.eu-west-1.amazonaws.com/?user_code=QWER-TYUI',
  });
  assert.equal((await service.setChoice('t1', { profile: 'dev', region: null })).status, 'signing-in');
  finishSignIn();
  assert.deepEqual(await Promise.all([first, duplicate]), [{ ok: true }, { ok: true }]);
  assert.equal(service.signingIn.has('dev'), false);
  assert.ok(snapshots.some(s => s?.code === 'QWER-TYUI' && s.url?.includes('user_code=QWER-TYUI')));
  assert.equal(calls, 2, 'one failed check for sibling plus one coalesced sign-in');
  // Sibling profile should no longer be stuck in the 30s sign-in failure cache.
  assert.equal((await service.check('prod/ReadOnly')).ok, true);
});
