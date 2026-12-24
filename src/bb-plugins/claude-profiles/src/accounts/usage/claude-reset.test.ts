import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../../bin/claude-reset', import.meta.url));
const python = execFileSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim();
const minutes = (value: number) => new Date(Date.now() + value * 60_000).toISOString();
const accountUuid = '11111111-1111-4111-8111-111111111111';
const organizationUuid = '22222222-2222-4222-8222-222222222222';
const otherUuid = '33333333-3333-4333-8333-333333333333';
type Result = { enabled: boolean; message: string; unconfirmed: boolean; notices: { title: string; body: string }[] };
const nothing: Result = { enabled: false, message: '', unconfirmed: false, notices: [] };
type Outcome = { status: number; body: unknown; drop: boolean; location: string };
type Claim = { url: string; authorization: string | undefined; body: { program: string; grant_id: string; request_id: string } };

async function fixture(context: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'claude-reset-'));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  mkdirSync(join(home, '.claude'));
  symlinkSync(python, join(bin, 'python3'));
  // The fake Keychain is always empty, so a test can never read a real login.
  writeFileSync(join(bin, 'security'), '#!/bin/sh\nexit 44\n');
  const credentials = join(home, '.claude/.credentials.json');
  const signIn = (token: string, expiresInMinutes: number) => writeFileSync(credentials,
    JSON.stringify({ claudeAiOauth: { accessToken: token, expiresAt: Date.now() + expiresInMinutes * 60_000 } }));
  writeFileSync(join(bin, 'claude'), `#!${process.execPath}
const fs = require('node:fs');
if (process.argv[2] === '--version') { console.log('9.9.9 (Claude Code)'); process.exit(0); }
fs.appendFileSync(process.env.HOME + '/renewals', JSON.stringify({ args: process.argv.slice(2), inherited: Object.keys(process.env).filter(name => /^(ANTHROPIC|CLAUDE)/.test(name)) }) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { request_id, request } = JSON.parse(line);
  if (request.subtype === 'get_usage' && process.env.RENEW === 'yes') fs.writeFileSync(${JSON.stringify(credentials)},
    JSON.stringify({ claudeAiOauth: { accessToken: 'renewed', expiresAt: Date.now() + 8 * 3600_000 } }));
  console.log(JSON.stringify({ type: 'control_response', response: { request_id, subtype: 'success', response: {} } }));
});
`);
  for (const name of ['security', 'claude']) chmodSync(join(bin, name), 0o700);
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid, organizationUuid } }));
  signIn('token-one', 480);

  const grant = { id: 'full-reset', label: 'One full limit reset', resets_left: 1, ends_at: minutes(20), clears: ['five_hour', 'seven_day'],
    paused: false, usable_now: true, percent_used: { five_hour: 0, seven_day: 58 } as Record<string, number> };
  const api = { claims: [] as Claim[], reads: 0, grants: [grant], owner: accountUuid, usageStatus: 200,
    claim: { status: 200, body: { result: 'reset', cleared: ['five_hour', 'seven_day'] }, drop: false, location: '' } as Outcome };
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      const reply = (status: number, body: unknown) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };
      if (request.method === 'POST') {
        api.claims.push({ url: request.url ?? '', authorization: request.headers.authorization, body: JSON.parse(raw) });
        if (api.claim.drop) { request.socket.destroy(); return; }
        if (api.claim.location) { response.writeHead(307, { location: api.claim.location }); response.end(); return; }
        reply(api.claim.status, api.claim.body);
      } else if (request.url === '/api/oauth/profile') reply(200, { account: { uuid: api.owner }, organization: { uuid: organizationUuid } });
      else if (request.url === '/api/oauth/usage?cedar_ember=1&skip_spend=1') {
        api.reads++;
        assert.equal(request.headers['user-agent'], 'claude-cli/9.9.9 (external, cli)');
        reply(api.usageStatus, { cedar_ember: { eligible: true, grants: api.grants } });
      } else reply(404, {});
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  context.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const run = (args: string[], env: Record<string, string> = {}) => new Promise<{ code: number; list: Result[]; out: Result; error: string }>(resolve => {
    execFile(cli, args, { encoding: 'utf8', env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`,
      CLAUDE_RESET_TEST_API: `http://127.0.0.1:${address.port}`, ...env } }, (error, stdout, stderr) => {
      const list: Result[] = stdout ? [JSON.parse(stdout)].flat() : [];
      resolve({ code: error ? Number(error.code) : 0, list, out: list[0] ?? nothing, error: stderr.trim() });
    });
  });
  const stateFile = join(home, '.local/state/claude-reset/default.json');
  const wake = () => writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(readFileSync(stateFile, 'utf8')), nextCheck: 0 }));
  const renewals = () => readFileSync(join(home, 'renewals'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return { home, api, grant, run, signIn, wake, renewals };
}

test('off by default: a scheduled check contacts nothing and redeems nothing', async context => {
  const { run, api } = await fixture(context);
  assert.equal((await run(['status'])).out.enabled, false);
  assert.deepEqual((await run(['check'])).list, []);
  assert.deepEqual((await run(['check', '--profile', 'default'])).out.notices, []);
  assert.equal(api.reads, 0);
  assert.equal(api.claims.length, 0);
});

test('redeems one expiring reset exactly once, for the login that owns it', async context => {
  const { run, api, grant } = await fixture(context);
  assert.equal((await run(['on'])).out.enabled, true);
  assert.equal(api.claims.length, 0);
  assert.match((await run(['check', '--profile', 'default', '--dry-run'])).out.message, /Would use/);
  assert.equal(api.claims.length, 0);
  const result = (await run(['check'])).out;
  assert.match(result.message, /Used "One full limit reset".*Cleared 5-hour, weekly\./);
  assert.equal(result.notices.length, 1);
  assert.equal(api.claims.length, 1);
  assert.equal(api.claims[0]?.url, `/api/organizations/${organizationUuid}/reset_rate_limits`);
  assert.equal(api.claims[0]?.authorization, 'Bearer token-one');
  assert.equal(api.claims[0]?.body.program, 'cedar_ember');
  assert.equal(api.claims[0]?.body.grant_id, 'full-reset');
  api.grants = [{ ...grant, resets_left: 0 }];
  await run(['check']);
  assert.equal(api.claims.length, 1);
});

test('waits until 30 minutes before expiry, and announces the plan once', async context => {
  const { run, api, grant, wake } = await fixture(context);
  api.grants = [{ ...grant, ends_at: minutes(45) }];
  await run(['on']);
  const first = (await run(['check'])).out;
  assert.equal(first.notices.length, 1);
  assert.match(first.notices[0]?.body ?? '', /weekly 58%/);
  wake();
  assert.deepEqual((await run(['check'])).out.notices, []);
  assert.equal(api.claims.length, 0);
});

test('a distant expiry is read at most hourly and not announced', async context => {
  const { run, api, grant } = await fixture(context);
  api.grants = [{ ...grant, ends_at: minutes(60 * 24 * 30) }];
  await run(['on']);
  assert.deepEqual((await run(['check'])).out.notices, []);
  await run(['check']);
  assert.equal(api.reads, 1);
});

test('skips a reset with nothing to clear, a paused one and one Claude will not accept yet', async context => {
  const { run, api, grant } = await fixture(context);
  await run(['on']);
  api.grants = [{ ...grant, percent_used: { five_hour: 0, seven_day: 0 } }];
  assert.match((await run(['check'])).out.message, /Nothing to clear/);
  api.grants = [{ ...grant, paused: true }];
  assert.match((await run(['check'])).out.message, /will not accept/);
  api.grants = [{ ...grant, usable_now: false }];
  await run(['check']);
  assert.equal(api.claims.length, 0);
  // Unknown use is not proof that there is nothing to clear.
  api.grants = [{ ...grant, percent_used: {} }];
  await run(['check']);
  assert.equal(api.claims.length, 1);
});

for (const [name, lose] of [
  ['dropped connection', (claim: Outcome) => { claim.drop = true; }],
  ['server error', (claim: Outcome) => { claim.status = 502; claim.body = {}; }],
  ['unconfirmed verdict', (claim: Outcome) => { claim.body = { result: 'reset', reason: 'reset_unconfirmed' }; }],
  ['unavailable verdict', (claim: Outcome) => { claim.body = { result: 'unavailable' }; }],
] as const) test(`a ${name} is retried with the same request ID, even after off and on`, async context => {
  const { run, api, grant } = await fixture(context);
  await run(['on']);
  const settled = { ...api.claim };
  lose(api.claim);
  const lost = (await run(['check'])).out;
  assert.equal(lost.unconfirmed, true);
  assert.equal(lost.notices.length, 1);
  await run(['off']);
  await run(['check']);
  assert.equal(api.claims.length, 1);
  await run(['on']);
  api.claim = { ...settled, body: { result: 'already_used' } };
  assert.equal((await run(['check'])).out.unconfirmed, false);
  assert.equal(api.claims.length, 2);
  assert.equal(api.claims[0]?.body.request_id, api.claims[1]?.body.request_id);
  api.grants = [{ ...grant, resets_left: 0 }];
  await run(['check']);
  assert.equal(api.claims.length, 2);
});

test('a lost answer needs no second request once Claude lists the reset as spent', async context => {
  const { run, api, grant } = await fixture(context);
  await run(['on']);
  api.claim.drop = true;
  await run(['check']);
  api.grants = [{ ...grant, resets_left: 0 }];
  const result = (await run(['check'])).out;
  assert.equal(result.unconfirmed, false);
  assert.match(result.message, /Used/);
  assert.equal(api.claims.length, 1);
});

test('a refusal spends nothing and the next attempt is a new request', async context => {
  const { run, api } = await fixture(context);
  await run(['on']);
  api.claim.body = { result: 'cooldown' };
  assert.equal((await run(['check'])).out.unconfirmed, false);
  await run(['check']);
  assert.equal(api.claims.length, 2);
  assert.notEqual(api.claims[0]?.body.request_id, api.claims[1]?.body.request_id);
});

test('never redeems for a login that does not match its profile, or for a changed account', async context => {
  const { run, api, home, wake } = await fixture(context);
  api.owner = otherUuid;
  const refused = await run(['on']);
  assert.equal(refused.code, 1);
  assert.match(refused.error, /different Claude accounts/);
  api.owner = accountUuid;
  await run(['on']);
  api.owner = otherUuid;
  assert.match((await run(['check'])).out.message, /different Claude accounts/);
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: otherUuid, organizationUuid } }));
  wake();
  assert.match((await run(['check'])).out.message, /account changed/);
  assert.equal((await run(['status'])).out.enabled, false);
  assert.equal(api.claims.length, 0);
});

test('renews an expired login through the native CLI without a prompt or inherited settings', async context => {
  const { run, api, signIn, renewals } = await fixture(context);
  await run(['on']);
  signIn('stale', -60);
  await run(['check'], { RENEW: 'yes', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1', CLAUDECODE: '1' });
  assert.equal(api.claims[0]?.authorization, 'Bearer renewed');
  assert.equal(renewals().length, 1);
  assert.deepEqual(renewals()[0].inherited, []);
});

test('warns once when a login or reading keeps failing before a deadline', async context => {
  const { run, api, signIn, wake, grant } = await fixture(context);
  api.grants = [{ ...grant, ends_at: minutes(300) }];
  await run(['on']);
  await run(['check']);
  signIn('stale', -60);
  const seen: { body: string }[] = [];
  for (let attempt = 0; attempt < 4; attempt++) { wake(); seen.push(...(await run(['check'])).out.notices); }
  assert.equal(seen.length, 1);
  assert.match(seen[0]?.body ?? '', /Sign in again.*Use the reset yourself/);
  assert.equal(api.claims.length, 0);
});

test('does not follow a redirect with the login token', async context => {
  const { run, api } = await fixture(context);
  await run(['on']);
  api.claim.location = '/elsewhere';
  await run(['check']);
  assert.equal(api.claims.length, 1);
  assert.equal(api.claims[0]?.url, `/api/organizations/${organizationUuid}/reset_rate_limits`);
});

test('manual redeem needs an exact held reset and --confirm', async context => {
  const { run, api, grant } = await fixture(context);
  api.grants = [{ ...grant, percent_used: { five_hour: 0, seven_day: 0 } }];
  assert.equal((await run(['redeem', '--profile', 'default', '--grant', 'other-reset', '--confirm'])).code, 1);
  assert.match((await run(['redeem', '--profile', 'default', '--grant', 'full-reset'])).out.message, /Would use/);
  assert.equal(api.claims.length, 0);
  assert.match((await run(['redeem', '--profile', 'default', '--grant', 'full-reset', '--confirm'])).out.message, /Used/);
  assert.equal(api.claims.length, 1);
  assert.equal((await run(['status'])).out.enabled, false);
});

test('refuses a test address that is not this machine', async context => {
  const { run } = await fixture(context);
  assert.match((await run(['on'], { CLAUDE_RESET_TEST_API: 'https://example.com' })).error, /loopback/);
});
