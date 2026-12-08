import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inScope, ownerOf, resolveChoice } from './choice.ts';
import { parseRpcBody } from './mcp.ts';
import { decide } from './policy.ts';
import { resolveProfileLocation } from './profile.ts';
import { ConnectorService, UserFacingError, type Run } from './service.ts';
import { CONNECTOR_SCOPE, credentialsFilePath, keychainService, parseToken } from './token.ts';

test('a chat pick beats the project default, which beats the global default', () => {
  assert.deepEqual(resolveChoice('work', 'client', 'home'), { profile: 'work', source: 'thread', readOnly: false, only: null, skills: true });
  assert.deepEqual(resolveChoice(undefined, 'client', 'home'), { profile: 'client', source: 'project', readOnly: false, only: null, skills: true });
  assert.deepEqual(resolveChoice(undefined, undefined, 'home'), { profile: 'home', source: 'default', readOnly: false, only: null, skills: true });
  assert.deepEqual(resolveChoice('off', 'client', 'home'), { profile: null, source: 'thread', readOnly: false, only: null, skills: false });
  assert.deepEqual(resolveChoice(undefined, undefined, undefined), { profile: null, source: 'default', readOnly: false, only: null, skills: false });
});

test('a started thread gets its owner\'s access read-only, ahead of the project default', () => {
  const owner = { resolved: resolveChoice('work', undefined, undefined), share: true };
  assert.deepEqual(resolveChoice(undefined, 'client', 'home', { owner }), { profile: 'work', source: 'owner', readOnly: true, only: null, skills: true });
  const ownerOff = { resolved: resolveChoice('off', undefined, undefined), share: true };
  assert.deepEqual(resolveChoice(undefined, 'client', 'home', { owner: ownerOff }), { profile: null, source: 'owner', readOnly: true, only: null, skills: false });
  assert.deepEqual(resolveChoice('client', undefined, undefined, { owner }), { profile: 'client', source: 'thread', readOnly: false, only: null, skills: true });
});

test('a started thread gets its owner\'s connector list, and nothing from an owner that does not share', () => {
  const resolved = resolveChoice('work', undefined, undefined, { only: ['Slack'] });
  assert.deepEqual(resolved.only, ['Slack']);
  assert.deepEqual(resolveChoice(undefined, undefined, undefined, { only: ['HubSpot'], owner: { resolved, share: true } }),
    { profile: 'work', source: 'owner', readOnly: true, only: ['Slack'], skills: true });
  assert.equal(resolveChoice(undefined, 'client', 'home', { owner: { resolved, share: false } }).profile, null);
  assert.equal(inScope(null, 'Slack'), true);
  assert.equal(inScope(['slack'], 'Slack'), true);
  assert.equal(inScope(['Slack'], 'HubSpot'), false);
  assert.equal(inScope([], 'Slack'), false);
});

test('profile skills follow the global default, respect thread overrides, inherit from owners, and stay off without a profile', () => {
  assert.equal(resolveChoice('work', undefined, undefined, { skillsDefault: false }).skills, false);
  assert.equal(resolveChoice('work', undefined, undefined, { skillsDefault: false, skills: true }).skills, true);
  assert.equal(resolveChoice('work', undefined, undefined, { skillsDefault: true, skills: false }).skills, false);
  assert.equal(resolveChoice('off', undefined, undefined, { skillsDefault: true, skills: true }).skills, false);

  const ownerNoSkills = { resolved: resolveChoice('work', undefined, undefined, { skills: false }), share: true };
  assert.equal(resolveChoice(undefined, undefined, undefined, { owner: ownerNoSkills, skillsDefault: true }).skills, false);
  const ownerWithSkills = { resolved: resolveChoice('work', undefined, undefined, { skills: true }), share: true };
  assert.equal(resolveChoice(undefined, undefined, undefined, { owner: ownerWithSkills, skillsDefault: false }).skills, true);
  assert.equal(resolveChoice(undefined, undefined, undefined, { owner: { ...ownerWithSkills, share: false } }).skills, false);
});

test('the owner is the parent, else the origin of a BB workflow run', () => {
  const none = { parentThreadId: null, originPluginId: null, lifecycleOwnerThreadId: null };
  assert.equal(ownerOf(none), null);
  assert.equal(ownerOf({ ...none, parentThreadId: 'thr_parent' }), 'thr_parent');
  assert.equal(ownerOf({ ...none, originPluginId: 'workflows', lifecycleOwnerThreadId: 'thr_origin' }), 'thr_origin');
  assert.equal(ownerOf({ ...none, originPluginId: 'other', lifecycleOwnerThreadId: 'thr_origin' }), null);
});

test('read-only tools default to allow, writes default to ask, and connector modes/grants/readOnly apply cleanly', () => {
  const read = { name: 'read_channel', annotations: { readOnlyHint: true } };
  const write = { name: 'send_message' };
  assert.deepEqual(decide('Slack', read, {}), { access: 'allow' });
  assert.deepEqual(decide('Slack', write, {}), { access: 'ask', reason: 'policy' });
  assert.deepEqual(decide('Slack', write, { 'slack/send_message': 'allow' }), { access: 'allow' });
  assert.deepEqual(decide('Slack', write, { 'slack/send_message': 'off' }), { access: 'off', reason: 'policy' });
  assert.deepEqual(decide('Slack', read, { 'slack/read_channel': 'off' }), { access: 'off', reason: 'policy' });
  assert.deepEqual(decide('Slack', write, { 'slack/send_message': 'allow' }, { readOnly: true }), { access: 'off', reason: 'read-only-thread' });
  assert.deepEqual(decide('Slack', read, {}, { readOnly: true }), { access: 'allow' });
  assert.deepEqual(decide('Slack', write, {}, { mode: 'allow-all' }), { access: 'allow' });
  assert.deepEqual(decide('Slack', write, {}, { mode: 'read-only' }), { access: 'off', reason: 'policy' });
  assert.deepEqual(decide('Slack', read, {}, { mode: 'off' }), { access: 'off', reason: 'connector-off' });
  assert.deepEqual(decide('Slack', write, {}, { threadGrants: new Set(['slack/send_message']) }), { access: 'allow' });
  assert.deepEqual(decide('Slack', write, {}, { threadGrants: new Set(['slack/*']) }), { access: 'allow' });
  assert.deepEqual(decide('Slack', write, {}, { readOnly: true, mode: 'allow-all', threadGrants: new Set(['slack/*']) }), { access: 'off', reason: 'read-only-thread' });
});

test('a call goes through without prompting exactly when the tool list shows it allowed', async () => {
  const tools = [{ name: 'read_channel', annotations: { readOnlyHint: true } }, { name: 'send_message' }];
  const { service, calls } = harness([item(9_000_000)], { 'tools/list': { tools }, 'tools/call': { content: [] } });
  const connector = await service.connector('work', 'Slack');
  for (const readOnly of [false, true])
    for (const tool of tools)
      for (const override of [undefined, 'allow', 'ask', 'off'] as const) {
        const overrides = override ? { [`slack/${tool.name}`]: override } : {};
        const shown = (await service.toolViews({ profile: 'work', connector, overrides, readOnly, withSchema: false }))
          .find(v => v.name === tool.name)!.access;
        const before = calls.length;
        const reached = await service.call({ profile: 'work', connector: 'Slack', tool: tool.name, args: {}, overrides, readOnly })
          .then(() => true, (e: unknown) => { assert.ok(e instanceof UserFacingError); return false; });
        const label = `${tool.name} readOnly=${readOnly} override=${override}`;
        assert.equal(reached, shown === 'allow', label);
        assert.equal(calls.slice(before).includes('fetch /v1/mcp/srv_1 tools/call'), reached, label);
      }
});

test('the Keychain service matches Claude Code for default and named profiles', () => {
  const roots = { profilesRoot: '/home/someone/profiles', homeDir: '/home/someone' };
  assert.equal(keychainService(resolveProfileLocation('default', roots)), 'Claude Code-credentials');
  assert.match(keychainService(resolveProfileLocation('work', roots)), /^Claude Code-credentials-[0-9a-f]{8}$/);
  assert.notEqual(
    keychainService({ kind: 'named', configDir: '/a' }),
    keychainService({ kind: 'named', configDir: '/b' }),
  );
});

test('a malformed Keychain item fails without echoing it', () => {
  assert.throws(() => parseToken('secret-value'), (e: Error) => !e.message.includes('secret-value'));
});

test('SSE and JSON replies both yield the matching message', () => {
  assert.deepEqual(parseRpcBody('{"id":1,"result":{}}', 1), { id: 1, result: {} });
  assert.deepEqual(parseRpcBody('event: message\ndata: {"id":2,"result":{"ok":true}}\n\n', 2), { id: 2, result: { ok: true } });
});

test('multi-line SSE data events and interleaved SSE frames parse to the matching message', () => {
  const multiline = [
    'event: message',
    'data: {',
    'data:   "jsonrpc" : "2.0",',
    'data:   "id" : 1,',
    'data:   "result" : {',
    'data:     "protocolVersion" : "2025-06-18"',
    'data:   }',
    'data: }',
    '',
    '',
  ].join('\n');
  assert.deepEqual(parseRpcBody(multiline, 1), {
    jsonrpc: '2.0',
    id: 1,
    result: { protocolVersion: '2025-06-18' },
  });

  const interleaved = [
    ': keepalive',
    'id: 1',
    'data:',
    '',
    'event: ping',
    'data: not-json',
    '',
    'event: message',
    'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}',
    '',
    'data: {',
    'data:   "id": 3,',
    'data:   "result": {"ok": true}',
    'data: }',
  ].join('\r\n');
  assert.deepEqual(parseRpcBody(interleaved, 3), { id: 3, result: { ok: true } });
});

const item = (expiresAt: number, scopes = ['user:mcp_servers']) =>
  JSON.stringify({ claudeAiOauth: { accessToken: `tok-${expiresAt}`, expiresAt, scopes } });

function harness(
  keychain: string[],
  replies: Record<string, unknown> = {},
  opts: { dirs?: string[]; hasDefaultDir?: (path: string) => Promise<boolean> } = {},
) {
  const calls: string[] = [];
  const envs: Array<{ file: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
  const run: Run = async (file, args, options) => {
    calls.push([file, ...args].join(' '));
    envs.push({ file, args, env: options.env });
    if (file === '/usr/bin/security') return keychain.shift() ?? keychain.at(-1)!;
    return '';
  };
  const fetchFn = (async (url: string | URL, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(init.body as string) as { method: string; id?: number } : null;
    calls.push(`fetch ${String(url).replace(/^https:\/\/[^/]+/, '')} ${body?.method ?? 'GET'}`);
    if (String(url).includes('/v1/mcp_servers')) return Response.json({ data: [{ id: 'srv_1', display_name: 'Slack' }] });
    const result = body ? replies[body.method] ?? {} : {};
    return Response.json({ jsonrpc: '2.0', id: body?.id, result }, { headers: { 'mcp-session-id': 's1' } });
  }) as typeof fetch;
  const service = new ConnectorService({
    run, fetch: fetchFn, now: () => 1_000_000, user: 'me', profilesRoot: '/profiles', homeDir: '/home/me',
    platform: 'darwin',
    listDir: async () => opts.dirs ?? ['work', '.hidden'],
    hasDefaultDir: opts.hasDefaultDir,
    claudePath: () => 'claude',
  });
  return { service, calls, envs };
}

test('an expiring login is renewed through the Claude Code binary, then re-read', async () => {
  const { service, calls, envs } = harness([item(1_000_000 + 60_000), item(1_000_000 + 3_600_000)]);
  assert.equal(await service.token('work'), `tok-${1_000_000 + 3_600_000}`);
  assert.ok(calls.includes('claude mcp list'));
  const refresh = envs.find(e => e.file === 'claude');
  assert.equal(refresh?.env?.CLAUDE_CONFIG_DIR, '/profiles/work');
});

test('the default profile is discovered when ~/.claude exists and uses the un-suffixed Keychain login without CLAUDE_CONFIG_DIR', async () => {
  const checkedPaths: string[] = [];
  const withDefault = harness(
    [item(1_000_000 + 60_000), item(1_000_000 + 3_600_000)],
    {},
    {
      dirs: ['zeta', 'default', 'alpha', '.hidden'],
      hasDefaultDir: async path => { checkedPaths.push(path); return path === '/home/me/.claude'; },
    },
  );
  assert.deepEqual(await withDefault.service.profiles(), ['default', 'alpha', 'zeta']);
  assert.deepEqual(checkedPaths, ['/home/me/.claude']);

  const prevConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = '/leaked/from/parent';
  try {
    assert.equal(await withDefault.service.token('default'), `tok-${1_000_000 + 3_600_000}`);
  } finally {
    if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
  }

  const securityCalls = withDefault.envs.filter(e => e.file === '/usr/bin/security');
  assert.equal(securityCalls.length, 2);
  for (const call of securityCalls) {
    assert.equal(call.args[call.args.indexOf('-s') + 1], 'Claude Code-credentials');
  }
  const refresh = withDefault.envs.find(e => e.file === 'claude');
  assert.ok(refresh?.env);
  assert.equal('CLAUDE_CONFIG_DIR' in refresh.env, false);

  const withoutDefault = harness([], {}, {
    dirs: ['work', 'default'],
    hasDefaultDir: async () => false,
  });
  assert.deepEqual(await withoutDefault.service.profiles(), ['work']);
});

test('a login without connector scope is refused with guidance', async () => {
  const { service } = harness([item(9_000_000, ['user:inference'])]);
  await assert.rejects(service.token('work'), (e: Error) => e instanceof UserFacingError && /setup-token/.test(e.message));
});

test('a write tool escalates via onAsk or runs when allowed, and is refused on read-only child threads', async () => {
  const { service, calls } = harness([item(9_000_000)], {
    'tools/list': { tools: [{ name: 'send_message' }] },
    'tools/call': { content: [{ type: 'text', text: 'sent' }] },
  });
  await assert.rejects(service.call({ profile: 'work', connector: 'slack', tool: 'send_message', args: {}, overrides: {}, readOnly: false }), /approval/);
  let prompted = 0;
  assert.deepEqual(await service.call({
    profile: 'work', connector: 'Slack', tool: 'send_message', args: { text: 'hi' }, overrides: {}, readOnly: false,
    onAsk: async () => { prompted++; return true; },
  }), { content: [{ type: 'text', text: 'sent' }] });
  assert.equal(prompted, 1);
  assert.deepEqual(await service.call({ profile: 'work', connector: 'Slack', tool: 'send_message', args: { text: 'hi' }, overrides: { 'slack/send_message': 'allow' }, readOnly: false }),
    { content: [{ type: 'text', text: 'sent' }] });
  assert.ok(calls.includes('fetch /v1/mcp/srv_1 tools/call'));
  const sent = calls.filter(c => c === 'fetch /v1/mcp/srv_1 tools/call').length;
  await assert.rejects(service.call({ profile: 'work', connector: 'Slack', tool: 'send_message', args: { text: 'hi' }, overrides: { 'slack/send_message': 'allow' }, readOnly: true }),
    /read-only access from the thread that started it/);
  assert.equal(calls.filter(c => c === 'fetch /v1/mcp/srv_1 tools/call').length, sent);
  assert.deepEqual(await service.profiles(), ['work']);
});

test('on Linux, credentials are read from .credentials.json for default and named profiles and refreshed via Claude Code', async () => {
  assert.equal(credentialsFilePath(resolveProfileLocation('default', { profilesRoot: '/profiles', homeDir: '/home/me' })), '/home/me/.claude/.credentials.json');
  assert.equal(credentialsFilePath(resolveProfileLocation('work', { profilesRoot: '/profiles', homeDir: '/home/me' })), '/profiles/work/.credentials.json');

  const files = new Map<string, string>([
    ['/home/me/.claude/.credentials.json', item(1_000_000 + 60_000, [CONNECTOR_SCOPE])],
    ['/profiles/work/.credentials.json', item(9_000_000, [CONNECTOR_SCOPE])],
  ]);
  const calls: string[] = [];
  const service = new ConnectorService({
    platform: 'linux',
    run: async (file, args) => {
      calls.push([file, ...args].join(' '));
      if (file === 'claude') {
        files.set('/home/me/.claude/.credentials.json', item(1_000_000 + 3_600_000, [CONNECTOR_SCOPE]));
      }
      return '';
    },
    readFile: async path => {
      const value = files.get(path);
      if (value === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return value;
    },
    fetch: (async () => Response.json({ data: [] })) as typeof fetch,
    now: () => 1_000_000,
    user: 'me',
    profilesRoot: '/profiles',
    homeDir: '/home/me',
    listDir: async () => ['work'],
    hasDefaultDir: async () => true,
    claudePath: () => 'claude',
  });

  assert.equal(await service.token('work'), 'tok-9000000');
  assert.equal(await service.token('default'), `tok-${1_000_000 + 3_600_000}`);
  assert.deepEqual(calls, ['claude mcp list']);
  await assert.rejects(service.token('missing'), (e: Error) => e instanceof UserFacingError && /No Claude Code login found/.test(e.message));
});
