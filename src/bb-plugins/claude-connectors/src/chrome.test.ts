import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import { NativeChrome } from './chrome.ts';
import { resolveProfileLocation } from './profile.ts';
import { formatToolResult } from './result.ts';
import { ConnectorService, UserFacingError } from './service.ts';

function harness() {
  const calls: string[] = [];
  const rawToken = JSON.stringify({ claudeAiOauth: { accessToken: 'synthetic', expiresAt: Date.now() + 3_600_000, scopes: ['user:mcp_servers'] } });
  const service = new ConnectorService({
    run: async () => rawToken,
    readFile: async () => rawToken,
    fetch: async () => Response.json({ data: [] }),
    listDir: async () => ['work'], now: Date.now, user: 'user', profilesRoot: '/profiles', homeDir: '/home/user', claudePath: () => 'claude',
    chrome: {
      tools: async profile => {
        calls.push(`tools:${profile}`);
        return [
          { name: 'tabs_context_mcp', annotations: { readOnlyHint: true }, inputSchema: { type: 'object' } },
          { name: 'read_console_messages', annotations: { readOnlyHint: true }, inputSchema: { type: 'object' } },
          { name: 'read_network_requests', annotations: { readOnlyHint: true }, inputSchema: { type: 'object' } },
          { name: 'navigate', annotations: { readOnlyHint: false }, inputSchema: { type: 'object' } },
        ];
      },
      call: async ({ profile, tool, args }) => {
        calls.push(`call:${profile}:${tool}:${JSON.stringify(args)}`);
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    },
  });
  return { service, calls };
}

test('Chrome appears alongside account connectors with read-only tools allowed and writes asking', async () => {
  const { service } = harness();
  assert.deepEqual(await service.connectors('work'), [{ id: 'native-chrome', name: 'Claude in Chrome' }]);
  const connector = await service.connector('work', 'Claude in Chrome');
  const tools = await service.toolViews({ profile: 'work', connector, overrides: {}, readOnly: false, withSchema: true });
  assert.equal(tools.find(t => t.name === 'tabs_context_mcp')?.access, 'allow');
  assert.equal(tools.find(t => t.name === 'navigate')?.access, 'ask');
});

test('Chrome write tools require approval or allow and read-only threads block mutating flags on read tools', async () => {
  const { service, calls } = harness();
  await assert.rejects(
    service.call({ profile: 'work', connector: 'Claude in Chrome', tool: 'navigate', args: { url: 'https://example.com' }, overrides: {}, readOnly: false }),
    /approval/,
  );
  assert.deepEqual(
    await service.call({
      profile: 'work', connector: 'Claude in Chrome', tool: 'navigate', args: { url: 'https://example.com' },
      overrides: { 'claude in chrome/navigate': 'allow' }, readOnly: false,
    }),
    { content: [{ type: 'text', text: 'ok' }] },
  );
  await assert.rejects(
    service.call({
      profile: 'work', connector: 'Claude in Chrome', tool: 'navigate', args: { url: 'https://example.com' },
      overrides: { 'claude in chrome/navigate': 'allow' }, readOnly: true,
    }),
    (e: Error) => e instanceof UserFacingError && /read-only access/.test(e.message),
  );
  await assert.rejects(
    service.call({ profile: 'work', connector: 'Claude in Chrome', tool: 'tabs_context_mcp', args: { createIfEmpty: true }, overrides: {}, readOnly: true }),
    (e: Error) => e instanceof UserFacingError && /createIfEmpty/.test(e.message),
  );
  await assert.rejects(
    service.call({ profile: 'work', connector: 'Claude in Chrome', tool: 'read_console_messages', args: { clear: true }, overrides: {}, readOnly: true }),
    (e: Error) => e instanceof UserFacingError && /clear: true/.test(e.message),
  );
  assert.deepEqual(
    await service.call({ profile: 'work', connector: 'Claude in Chrome', tool: 'tabs_context_mcp', args: { createIfEmpty: false }, overrides: {}, readOnly: true }),
    { content: [{ type: 'text', text: 'ok' }] },
  );
  assert.ok(calls.includes('call:work:tabs_context_mcp:{"createIfEmpty":false}'));
});

async function chromeFixture(opts: { idleMs?: number; timeoutMs?: number } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'chrome-test-'));
  const executable = join(dir, 'claude-fake');
  await writeFile(executable, `#!${process.execPath}
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', line => {
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2024-11-05', capabilities: {} } }));
    return;
  }
  if (req.method === 'tools/list') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { tools: [
      { name: 'read_page', inputSchema: { type: 'object' } },
      { name: 'computer', inputSchema: { type: 'object' } },
    ] } }));
    return;
  }
  if (req.method === 'tools/call') {
    const mode = req.params.arguments?.mode;
    if (mode === 'hang') return;
    if (mode === 'crash') process.exit(1);
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        content: [{ type: 'text', text: JSON.stringify({
          pid: process.pid,
          hasConfigDir: 'CLAUDE_CONFIG_DIR' in process.env,
          configDir: process.env.CLAUDE_CONFIG_DIR ?? null,
          args: process.argv.slice(2),
        }) }],
      },
    }));
  }
});
`, { mode: 0o700 });
  return new NativeChrome({
    executable: () => executable,
    profileLocation: profile => resolveProfileLocation(profile, { profilesRoot: dir, homeDir: '/home/user' }),
    idleMs: opts.idleMs ?? 60_000,
    timeoutMs: opts.timeoutMs ?? 5_000,
  });
}

const textPayload = z.object({ content: z.array(z.object({ text: z.string() })) });
const metaOf = (result: unknown) =>
  JSON.parse(textPayload.parse(result).content[0]!.text) as { pid: number; hasConfigDir: boolean; configDir: string | null; args: string[] };

test('NativeChrome annotates tools, reuses one persistent process per profile and closes cleanly', async t => {
  const client = await chromeFixture();
  t.after(() => client.close());

  const tools = await client.tools('work');
  assert.equal(tools.find(tool => tool.name === 'read_page')?.annotations?.readOnlyHint, true);
  assert.equal(tools.find(tool => tool.name === 'computer')?.annotations?.readOnlyHint, false);

  const prevConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = '/leaked/from/parent';
  let first: ReturnType<typeof metaOf>;
  let second: ReturnType<typeof metaOf>;
  let other: ReturnType<typeof metaOf>;
  let def: ReturnType<typeof metaOf>;
  try {
    first = metaOf(await client.call({ profile: 'work', tool: 'read_page', args: {} }));
    second = metaOf(await client.call({ profile: 'work', tool: 'read_page', args: {} }));
    other = metaOf(await client.call({ profile: 'client', tool: 'read_page', args: {} }));
    def = metaOf(await client.call({ profile: 'default', tool: 'read_page', args: {} }));
  } finally {
    if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
  }

  assert.deepEqual(first.args, ['--claude-in-chrome-mcp']);
  assert.equal(first.pid, second.pid);
  assert.notEqual(first.pid, other.pid);
  assert.notEqual(first.pid, def.pid);
  assert.equal(first.hasConfigDir, true);
  assert.ok(first.configDir?.endsWith('/work'));
  assert.ok(other.configDir?.endsWith('/client'));
  assert.equal(def.hasConfigDir, false);
  assert.equal(def.configDir, null);

  await client.close();
  assert.throws(() => process.kill(first.pid, 0), /ESRCH/);
  assert.throws(() => process.kill(other.pid, 0), /ESRCH/);
  assert.throws(() => process.kill(def.pid, 0), /ESRCH/);
});

test('NativeChrome recovers on the next call after a child crash and supports per-call abort', async t => {
  const client = await chromeFixture();
  t.after(() => client.close());

  const before = metaOf(await client.call({ profile: 'work', tool: 'read_page', args: {} }));
  await assert.rejects(
    client.call({ profile: 'work', tool: 'read_page', args: { mode: 'hang' }, signal: AbortSignal.timeout(150) }),
    /cancelled/,
  );
  // Aborting one call keeps the healthy session alive.
  const afterAbort = metaOf(await client.call({ profile: 'work', tool: 'read_page', args: {} }));
  assert.equal(afterAbort.pid, before.pid);

  // A process exit rejects the in-flight call and the next call respawns cleanly.
  await assert.rejects(client.call({ profile: 'work', tool: 'read_page', args: { mode: 'crash' } }), /exited/);
  const recovered = metaOf(await client.call({ profile: 'work', tool: 'read_page', args: {} }));
  assert.notEqual(recovered.pid, before.pid);
});

test('NativeChrome closes an idle session after idleMs', async t => {
  const client = await chromeFixture({ idleMs: 80 });
  t.after(() => client.close());

  const { pid } = metaOf(await client.call({ profile: 'work', tool: 'read_page', args: {} }));
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.throws(() => process.kill(pid, 0), /ESRCH/);
});

test('formatToolResult preserves image parts alongside bounded text', () => {
  const formatted = formatToolResult({
    content: [
      { type: 'text', text: 'Screenshot captured' },
      { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
      { type: 'text', text: '0123456789ABCDEF' },
    ],
    isError: false,
  }, 24);
  assert.deepEqual(formatted, {
    content: [
      { type: 'text', text: 'Screenshot captured' },
      { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
      { type: 'text', text: '01234\n… truncated at 24 characters.' },
    ],
    isError: false,
  });
});
