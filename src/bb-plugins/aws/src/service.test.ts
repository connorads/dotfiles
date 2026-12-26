import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { Broker, MAX_REPORTED_LIFETIME_MS, parseSignInPrompt, parseSsoExpiries, type RunGranted } from './broker.ts';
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

test('parses granted sso-tokens expiry --json output including empty keyring null', () => {
  assert.deepEqual(parseSsoExpiries('null', NOW), []);
  assert.deepEqual(parseSsoExpiries('', NOW), []);
  assert.equal(parseSsoExpiries('{bad', NOW), null);
  const future = new Date(NOW + 4 * 60 * 60_000).toISOString();
  const past = new Date(NOW - 60_000).toISOString();
  assert.deepEqual(parseSsoExpiries(JSON.stringify([
    { start_urls: 'https://acme.awsapps.com/start', expires_at: future, is_expired: false },
    { start_urls: 'https://old.awsapps.com/start', expires_at: 'EXPIRED', is_expired: true },
    { start_urls: 'https://stale.awsapps.com/start', expires_at: past, is_expired: false },
  ]), NOW), [
    { startUrl: 'https://acme.awsapps.com/start', expiresAt: Date.parse(future), expired: false },
    { startUrl: 'https://old.awsapps.com/start', expiresAt: null, expired: true },
    { startUrl: 'https://stale.awsapps.com/start', expiresAt: Date.parse(past), expired: true },
  ]);
});

test('detects SSO expiry across sibling profiles and renews via granted sso login', async () => {
  let clock = NOW;
  let changes = 0;
  const startUrl = 'https://acme.awsapps.com/start';
  const calls: string[][] = [];
  let ssoExpiresAt: number | null = null;
  let finishLogin!: () => void;

  const profiles = [
    { name: 'acme-prod/Operations', region: 'eu-west-1', ssoStartUrl: startUrl, ssoRegion: 'eu-west-1', ssoScopes: ['sso:account:access'] },
    { name: 'acme-prod/ReadOnly', region: 'eu-west-1', ssoStartUrl: startUrl, ssoRegion: 'eu-west-1', ssoScopes: ['sso:account:access'] },
    { name: 'local-role', region: 'eu-west-2', ssoStartUrl: null, ssoRegion: null, ssoScopes: [] },
  ];

  const run: RunGranted = async (args, _timeoutMs, options) => {
    calls.push(args);
    if (args[0] === 'sso-tokens' && args[1] === 'expiry') {
      if (ssoExpiresAt === null) return { code: 0, stdout: 'null\n', stderr: '' };
      const expired = ssoExpiresAt <= clock;
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify([{
          start_urls: startUrl,
          expires_at: expired ? 'EXPIRED' : new Date(ssoExpiresAt).toISOString(),
          is_expired: expired,
        }]),
      };
    }
    if (args[0] === 'sso' && args[1] === 'login') {
      options?.onStderr?.('[i] If the browser does not open automatically, please open this link: https://device.sso.eu-west-1.amazonaws.com/?user_code=ABCD-EFGH\n');
      await new Promise<void>(resolve => { finishLogin = resolve; });
      ssoExpiresAt = clock + 8 * 60 * 60_000;
      return { code: 0, stdout: '', stderr: '' };
    }
    const profile = args[args.indexOf('--profile') + 1]!;
    if (ssoExpiresAt === null || ssoExpiresAt <= clock) {
      return { code: 1, stdout: '', stderr: 'please login using granted sso login' };
    }
    return {
      code: 0, stderr: '',
      stdout: JSON.stringify({
        Version: 1, AccessKeyId: `ASIA${profile.toUpperCase()}`, SecretAccessKey: 'secret', SessionToken: 'session',
        Expiration: new Date(clock + 60 * 60_000).toISOString(),
      }),
    };
  };

  const service = new AwsService({
    kv: memoryKv(),
    broker: new Broker(run, () => clock),
    profiles: async () => profiles,
    writeRegion: async () => {},
    now: () => clock,
    onChange: () => { changes++; },
  });

  // Missing keyring entry immediately marks every SSO sibling as needing sign-in, leaving non-SSO untouched.
  assert.equal(await service.refreshSsoExpiry(), true);
  assert.equal(service.profileSnapshot(profiles[0]!).status, 'sign-in');
  assert.equal(service.profileSnapshot(profiles[1]!).status, 'sign-in');
  assert.equal(service.profileSnapshot(profiles[2]!).status, 'ok');
  assert.equal(service.profileSnapshot(profiles[2]!).canSignIn, false);

  // Picking an expired SSO profile immediately reports sign-in so the picker stays open.
  const outcome = await service.setChoice('t1', { profile: 'acme-prod/Operations', region: null });
  assert.equal(outcome.status, 'sign-in');

  // Signing in runs `granted sso login` with configured scopes and shares live code with sibling profiles.
  const loginA = service.signIn('acme-prod/Operations');
  const loginB = service.signIn('acme-prod/ReadOnly');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(service.profileSnapshot(profiles[0]!).status, 'signing-in');
  assert.equal(service.profileSnapshot(profiles[1]!).status, 'signing-in');
  assert.equal(service.profileSnapshot(profiles[1]!).signIn?.code, 'ABCD-EFGH');

  finishLogin();
  assert.deepEqual(await Promise.all([loginA, loginB]), [{ ok: true }, { ok: true }]);

  const ssoLoginCalls = calls.filter(args => args[0] === 'sso' && args[1] === 'login');
  assert.equal(ssoLoginCalls.length, 1);
  assert.deepEqual(ssoLoginCalls[0], [
    'sso', 'login',
    '--sso-start-url', startUrl,
    '--sso-region', 'eu-west-1',
    '--sso-scope', 'sso:account:access',
  ]);
  const mintCalls = calls.filter(args => args[0] === 'credential-process');
  assert.ok(mintCalls.some(args => args.includes('--no-cache') && !args.includes('--auto-login')));

  const ops = service.profileSnapshot(profiles[0]!);
  const ro = service.profileSnapshot(profiles[1]!);
  assert.equal(ops.status, 'ok');
  assert.equal(ops.verified, true);
  assert.equal(ops.ssoExpiresAt, clock + 8 * 60 * 60_000);
  assert.equal(ops.canSignIn, true);
  assert.equal(ro.status, 'ok');
  assert.equal(ro.ssoExpiresAt, clock + 8 * 60 * 60_000);
  assert.ok(changes > 0);
});

test('external terminal login clears reactive sign-in flags on the next SSO poll', async () => {
  let clock = NOW;
  const startUrl = 'https://acme.awsapps.com/start';
  let ssoExpiresAt: number | null = null;
  const profiles = [
    { name: 'acme-prod/Operations', region: 'eu-west-1', ssoStartUrl: startUrl, ssoRegion: 'eu-west-1', ssoScopes: [] },
  ];
  const run: RunGranted = async args => {
    if (args[0] === 'sso-tokens') {
      if (!ssoExpiresAt) return { code: 0, stdout: '[]', stderr: '' };
      return { code: 0, stderr: '', stdout: JSON.stringify([{ start_urls: startUrl, expires_at: new Date(ssoExpiresAt).toISOString(), is_expired: false }]) };
    }
    if (!ssoExpiresAt) return { code: 1, stdout: '', stderr: 'please login using granted sso login' };
    return {
      code: 0, stderr: '',
      stdout: JSON.stringify({ Version: 1, AccessKeyId: 'ASIAOPS', SecretAccessKey: 's', SessionToken: 't', Expiration: new Date(clock + 60 * 60_000).toISOString() }),
    };
  };
  const service = new AwsService({
    kv: memoryKv(),
    broker: new Broker(run, () => clock),
    profiles: async () => profiles,
    writeRegion: async () => {},
    now: () => clock,
  });

  await service.check('acme-prod/Operations');
  assert.equal(service.signInNeeded.has('acme-prod/Operations'), true);

  // Person signs in via their own terminal outside BB.
  ssoExpiresAt = clock + 4 * 60 * 60_000;
  clock += 20_000;
  assert.equal(await service.refreshSsoExpiry(), true);
  assert.equal(service.signInNeeded.has('acme-prod/Operations'), false);
  assert.equal(service.profileSnapshot(profiles[0]!).status, 'ok');
  assert.equal((await service.check('acme-prod/Operations')).ok, true);
});

test('keepWarm notifies when an idle profile loses valid STS credentials', async () => {
  let clock = NOW;
  let changes = 0;
  const { service } = setup(undefined, () => clock, () => { changes++; });
  assert.equal((await service.setChoice('t1', { profile: 'dev', region: null })).status, 'ok');
  assert.equal(service.isVerified('dev'), true);
  // Advance past WARM_FOR_MS (2h) so the profile drops out of #inUse and its 1h STS creds expire.
  clock += 3 * 60 * 60_000;
  const before = changes;
  service.keepWarm();
  assert.equal(service.isVerified('dev'), false);
  assert.equal(changes, before + 1);
});

test('passes custom AWS config file to Granted for minting, sign-in and SSO expiry', async () => {
  const calls: string[][] = [];
  const startUrl = 'https://acme.awsapps.com/start';
  const profiles = [
    { name: 'sso-dev', region: 'eu-west-1', ssoStartUrl: startUrl, ssoRegion: 'eu-west-1', ssoScopes: [] },
    { name: 'role-dev', region: 'eu-west-2', ssoStartUrl: null, ssoRegion: null, ssoScopes: [] },
  ];
  const run: RunGranted = async args => {
    calls.push(args);
    const subcommandIndex = args[0] === '--aws-config-file' ? 2 : 0;
    const subcommand = args[subcommandIndex];
    if (subcommand === 'sso-tokens') {
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify([{
          start_urls: startUrl,
          expires_at: new Date(NOW + 4 * 60 * 60_000).toISOString(),
          is_expired: false,
        }]),
      };
    }
    if (subcommand === 'sso') {
      return { code: 0, stdout: '', stderr: '' };
    }
    const profile = args[args.indexOf('--profile') + 1]!;
    return {
      code: 0,
      stderr: '',
      stdout: JSON.stringify({
        Version: 1,
        AccessKeyId: `ASIA${profile.toUpperCase()}`,
        SecretAccessKey: 'secret',
        SessionToken: 'session',
        Expiration: new Date(NOW + 60 * 60_000).toISOString(),
      }),
    };
  };
  const service = new AwsService({
    kv: memoryKv(),
    broker: new Broker(run, () => NOW),
    profiles: async () => profiles,
    awsConfigPath: async () => '/custom/aws/config',
    writeRegion: async () => {},
    now: () => NOW,
  });

  await service.setChoice('t1', { profile: 'sso-dev', region: null });
  await service.signIn('sso-dev');
  await service.signIn('role-dev');

  assert.ok(calls.length >= 4);
  for (const args of calls) {
    assert.deepEqual(args.slice(0, 2), ['--aws-config-file', '/custom/aws/config']);
  }
  assert.ok(calls.some(args => args.includes('credential-process') && args.includes('sso-dev')));
  assert.ok(calls.some(args => args.includes('sso') && args.includes('login')));
  assert.ok(calls.some(args => args.includes('--auto-login') && args.includes('role-dev')));
  assert.ok(calls.some(args => args.includes('sso-tokens')));
});

test('does not commit the thread choice when writing the region file fails', async () => {
  const granted = fakeGranted();
  let failWrite = true;
  const service = new AwsService({
    kv: memoryKv(),
    broker: new Broker(granted.run, () => NOW),
    profiles: async () => [{ name: 'dev', region: 'eu-west-1' }],
    writeRegion: async () => {
      if (failWrite) throw new Error('ENOSPC');
    },
    now: () => NOW,
  });

  await assert.rejects(service.setChoice('t1', { profile: 'dev', region: null }), /ENOSPC/);
  assert.deepEqual(await service.choice('t1'), { profile: null, region: null });
  const token = await service.token('t1');
  assert.equal((await service.serve('t1', token)).status, 404);

  failWrite = false;
  assert.equal((await service.setChoice('t1', { profile: 'dev', region: null })).status, 'ok');
  assert.deepEqual(await service.choice('t1'), { profile: 'dev', region: null });
});

test('does not serve credentials to an in-flight mint after the person chooses Off', async () => {
  let finishMint!: () => void;
  const run: RunGranted = async args => {
    const profile = args[args.indexOf('--profile') + 1]!;
    await new Promise<void>(resolve => { finishMint = resolve; });
    return {
      code: 0,
      stderr: '',
      stdout: JSON.stringify({
        Version: 1,
        AccessKeyId: `ASIA${profile.toUpperCase()}`,
        SecretAccessKey: 'secret',
        SessionToken: 'session',
        Expiration: new Date(NOW + 60 * 60_000).toISOString(),
      }),
    };
  };
  const service = new AwsService({
    kv: memoryKv(),
    broker: new Broker(run, () => NOW),
    profiles: async () => [{ name: 'dev', region: 'eu-west-1' }],
    writeRegion: async () => {},
    now: () => NOW,
  });
  const token = await service.token('t1');
  // Put dev in KV and start serving while mint is in flight.
  const picking = service.setChoice('t1', { profile: 'dev', region: null });
  await new Promise(resolve => setImmediate(resolve));
  const serving = service.serve('t1', token);
  await new Promise(resolve => setImmediate(resolve));
  // Person switches to Off before the mint resolves.
  assert.equal((await service.setChoice('t1', { profile: null, region: null })).status, 'ok');
  finishMint();
  await picking;
  const served = await serving;
  assert.equal(served.status, 404);
  assert.equal(service.lastFetch.has('t1'), false);
});

test('retrying an errored profile via setChoice bypasses the 30s failure cache while agent serve keeps caching', async () => {
  let fail = true;
  let calls = 0;
  const run: RunGranted = async () => {
    calls++;
    if (fail) return { code: 1, stdout: '', stderr: 'transient STS error' };
    return {
      code: 0,
      stderr: '',
      stdout: JSON.stringify({
        Version: 1,
        AccessKeyId: 'ASIADEV',
        SecretAccessKey: 'secret',
        SessionToken: 'session',
        Expiration: new Date(NOW + 60 * 60_000).toISOString(),
      }),
    };
  };
  const service = new AwsService({
    kv: memoryKv(),
    broker: new Broker(run, () => NOW),
    profiles: async () => [{ name: 'dev', region: 'eu-west-1' }],
    writeRegion: async () => {},
    now: () => NOW,
  });
  const token = await service.token('t1');

  assert.equal((await service.setChoice('t1', { profile: 'dev', region: null })).status, 'failed');
  assert.equal(calls, 1);
  // Agent serve still hits the 30s failure cache without running Granted again.
  assert.equal((await service.serve('t1', token)).status, 502);
  assert.equal(calls, 1);
  // Explicit human retry via setChoice clears the cached failure and succeeds immediately.
  fail = false;
  assert.equal((await service.setChoice('t1', { profile: 'dev', region: null })).status, 'ok');
  assert.equal(calls, 2);
  assert.equal(service.lastError.has('dev'), false);
});
