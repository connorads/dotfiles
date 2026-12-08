import { z } from 'zod';
import { mkdir, mkdtemp, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NativeArtifacts } from './artifacts.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveProfileLocation } from './profile.ts';
import { ConnectorService } from './service.ts';

function harness() {
  const calls: string[] = [];
  const rawToken = JSON.stringify({ claudeAiOauth: { accessToken: 'synthetic', expiresAt: Date.now() + 3_600_000, scopes: ['user:mcp_servers'] } });
  const service = new ConnectorService({
    run: async () => rawToken,
    readFile: async () => rawToken,
    fetch: async () => Response.json({ data: [] }),
    listDir: async () => ['work'], now: Date.now, user: 'user', profilesRoot: '/profiles', homeDir: '/home/user', claudePath: () => 'claude',
    artifacts: {
      tools: async (profile) => {
        calls.push(`tools:${profile}`);
        return [{ name: 'Artifact', inputSchema: { type: 'object' } }];
      },
      call: async ({ profile, tool, args, cwd }) => {
        calls.push(`call:${profile}:${tool}:${String(args.action)}:${cwd ?? ''}`);
        return { content: [{ type: 'text', text: 'listed' }] };
      },
    },
  });
  return { service, calls };
}

test('artefacts appear alongside account connectors and expose native schemas', async () => {
  const { service } = harness();
  assert.deepEqual(await service.connectors('work'), [{ id: 'native-artifacts', name: 'Claude Code Artifacts' }]);
  const connector = await service.connector('work', 'Claude Code Artifacts');
  const tools = await service.toolViews({ profile: 'work', connector, overrides: {}, readOnly: false, withSchema: true });
  assert.equal(tools[0]?.name, 'Artifact');
  assert.equal(tools[0]?.access, 'ask');
  assert.deepEqual(tools[0]?.inputSchema, { type: 'object' });
});

test('artefact calls require permission and stay within the chosen profile', async () => {
  const { service, calls } = harness();
  const request = { profile: 'work', connector: 'Claude Code Artifacts', tool: 'Artifact', args: { action: 'list' }, readOnly: false };
  await assert.rejects(service.call({ ...request, overrides: {} }), /approval/);
  assert.ok(!calls.some(c => c.startsWith('call:')));
  assert.deepEqual(await service.call({ ...request, overrides: { 'claude code artifacts/Artifact': 'allow' } }),
    { content: [{ type: 'text', text: 'listed' }] });
  assert.ok(calls.includes('call:work:Artifact:list:'));
  const connector = await service.connector('work', 'Claude Code Artifacts');
  await service.executeTool({ profile: 'work', connector, tool: { name: 'Artifact' }, args: { action: 'list' }, readOnly: false, cwd: '/workspace/demo' });
  assert.ok(calls.includes('call:work:Artifact:list:/workspace/demo'));
  await assert.rejects(service.call({ ...request, tool: 'Bash', overrides: { 'claude code artifacts/Bash': 'allow' } }), /no tool/);
});


async function nativeFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'artifact-test-'));
  const executable = join(dir, 'native');
  await writeFile(executable, `#!${process.execPath}
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', line => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {} }));
  if (request.method === 'tools/list') console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { tools: [
    { name: 'Artifact', annotations: { readOnlyHint: true } }, { name: 'Bash' }
  ] } }));
  if (request.method === 'tools/call' && request.params.arguments.action !== 'hang')
    console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { content: [{ type: 'text', text: JSON.stringify({
      pid: process.pid,
      cwd: process.cwd(),
      args: request.params.arguments,
      hasConfigDir: 'CLAUDE_CONFIG_DIR' in process.env,
      configDir: process.env.CLAUDE_CONFIG_DIR ?? null,
    }) }] } }));
});
`, { mode: 0o700 });
  return {
    dir,
    client: new NativeArtifacts({
      executable: () => executable,
      profileLocation: profile => resolveProfileLocation(profile, { profilesRoot: dir, homeDir: '/home/user' }),
    }),
  };
}

test('the native transport hides unrelated tools, scopes CLAUDE_CONFIG_DIR by profile, and closes the process after a call', async () => {
  const { dir, client } = await nativeFixture();
  const tools = await client.tools('work');
  assert.deepEqual(tools.map(t => t.name), ['Artifact']);
  assert.equal(tools[0]?.annotations?.readOnlyHint, false);

  const prevConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = '/leaked/from/parent';
  try {
    const namedResult = await client.call({ profile: 'work', tool: 'Artifact', args: { action: 'list' } });
    const named = JSON.parse(z.object({ content: z.array(z.object({ text: z.string() })) }).parse(namedResult).content[0]!.text) as {
      pid: number; hasConfigDir: boolean; configDir: string | null;
    };
    assert.throws(() => process.kill(named.pid, 0), /ESRCH/);
    assert.equal(named.hasConfigDir, true);
    assert.equal(named.configDir, join(dir, 'work'));

    const defaultResult = await client.call({ profile: 'default', tool: 'Artifact', args: { action: 'list' } });
    const def = JSON.parse(z.object({ content: z.array(z.object({ text: z.string() })) }).parse(defaultResult).content[0]!.text) as {
      pid: number; hasConfigDir: boolean; configDir: string | null;
    };
    assert.throws(() => process.kill(def.pid, 0), /ESRCH/);
    assert.equal(def.hasConfigDir, false);
    assert.equal(def.configDir, null);
  } finally {
    if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
  }

  await assert.rejects(client.call({ profile: 'work', tool: 'Bash', args: {} }), /Only Claude Code/);
});

test('cancelling an artefact call stops a native process that does not reply', async () => {
  const { client } = await nativeFixture();
  await assert.rejects(client.call({ profile: 'work', tool: 'Artifact', args: { action: 'hang' }, signal: AbortSignal.timeout(200) }), /cancelled/);
});

test('NativeArtifacts runs in the workspace cwd, folds in-workspace root into cwd without forwarding root, and blocks root escapes', async () => {
  const { client } = await nativeFixture();
  const base = await mkdtemp(join(tmpdir(), 'artifact-ws-'));
  const workspace = join(base, 'repo');
  const dist = join(workspace, 'dist');
  const outside = join(base, 'outside');
  await mkdir(dist, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(dist, 'index.html'), '<html></html>');
  await symlink(outside, join(workspace, 'escape-link'));

  const parseMeta = (res: unknown) => JSON.parse(
    z.object({ content: z.array(z.object({ text: z.string() })) }).parse(res).content[0]!.text,
  ) as { cwd: string; args: Record<string, unknown> };

  const realWorkspace = await realpath(workspace);
  const realDist = await realpath(dist);

  // Without root, cwd is the workspace itself.
  const plain = parseMeta(await client.call({
    profile: 'work',
    tool: 'Artifact',
    cwd: workspace,
    args: { file_path: join(dist, 'index.html'), files: [{ path: 'dist/index.html' }] },
  }));
  assert.equal(plain.cwd, realWorkspace);

  // With in-workspace root and relative file_path, cwd becomes realDist, root is stripped, and relative file_path resolves against workspace.
  const withRoot = parseMeta(await client.call({
    profile: 'work',
    tool: 'Artifact',
    cwd: workspace,
    args: { root: 'dist', file_path: 'dist/index.html', files: [{ path: 'app.js' }] },
  }));
  assert.equal(withRoot.cwd, realDist);
  assert.equal('root' in withRoot.args, false);
  assert.equal(withRoot.args.file_path, join(realDist, 'index.html'));

  // Absolute root inside workspace works identically.
  const withAbsRoot = parseMeta(await client.call({
    profile: 'work',
    tool: 'Artifact',
    cwd: workspace,
    args: { root: dist, file_path: join(dist, 'index.html'), files: [{ path: 'app.js' }] },
  }));
  assert.equal(withAbsRoot.cwd, realDist);
  assert.equal('root' in withAbsRoot.args, false);

  // Root outside workspace (via .. or symlink) or missing directory is rejected cleanly.
  await assert.rejects(
    client.call({ profile: 'work', tool: 'Artifact', cwd: workspace, args: { root: '../outside', file_path: join(dist, 'index.html'), files: [] } }),
    /inside the thread's workspace/,
  );
  await assert.rejects(
    client.call({ profile: 'work', tool: 'Artifact', cwd: workspace, args: { root: 'escape-link', file_path: join(dist, 'index.html'), files: [] } }),
    /inside the thread's workspace/,
  );
  await assert.rejects(
    client.call({ profile: 'work', tool: 'Artifact', cwd: workspace, args: { root: 'does-not-exist', file_path: join(dist, 'index.html'), files: [] } }),
    /existing directory/,
  );
});
