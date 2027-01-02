import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import test, { type TestContext } from 'node:test';

const wrapper = join(import.meta.dirname, '../../bin/agy-bb');

// Answers like `agy acp`, which returns no sessionId from session/resume, and logs every line it receives.
const fakeAgy = `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const args = process.argv.slice(2);
if (args[0] !== 'acp') { console.log('ran ' + args.join(' ')); process.exit(7); }
process.on('SIGTERM', () => process.exit(43));
createInterface({ input: process.stdin }).on('line', line => {
  appendFileSync(process.env.FAKE_LOG, line + '\\n');
  const { id, method, params } = JSON.parse(line);
  const answer = body => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\\n');
  if (method === 'die') process.exit(9);
  if (method === 'session/resume' && params.sessionId === 'missing') return answer({ error: { code: -32603, message: 'Failed to read session' } });
  if (method === 'session/new') return answer({ result: { sessionId: 'fresh', configOptions: [] } });
  if (method === 'session/resume' || method === 'session/load') return answer({ result: { configOptions: ['kept'] } });
  answer({ result: { echo: params ?? null } });
});
`;

interface Message {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

async function startWrapper(t: TestContext, args = ['acp', '--process-per-session']) {
  const dir = await mkdtemp(join(tmpdir(), 'agy-bb-'));
  const log = join(dir, 'received.jsonl');
  await writeFile(join(dir, 'agy'), fakeAgy);
  await chmod(join(dir, 'agy'), 0o755);
  await writeFile(log, '');
  const child = spawn(wrapper, args, {
    env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, FAKE_LOG: log },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  t.after(() => child.kill('SIGKILL'));
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  return {
    child,
    closed: once(child, 'close'),
    nextLine: async () => String((await lines.next()).value),
    async call(method: string, params: Record<string, unknown> = {}): Promise<Message> {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params })}\n`);
      const reply = JSON.parse(String((await lines.next()).value));
      assert.equal(reply.id, id);
      return reply;
    },
    received: async (): Promise<Message[]> =>
      (await readFile(log, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line)),
  };
}

const instructions = (text: string) => ({ _meta: { antigravity: { systemPrompt: { append: text } } } });
const workspace = { cwd: '/work', mcpServers: [{ name: 'bb-bridge' }], additionalDirectories: ['/other'] };

for (const method of ['session/resume', 'session/load']) {
  test(`${method} without instructions becomes one resume that carries the current ones`, async t => {
    const bb = await startWrapper(t);
    await bb.call('initialize');
    const refused = await bb.call(method, { ...workspace, sessionId: 'old' });
    assert.ok(refused.error);
    const restored = await bb.call('session/new', { ...workspace, ...instructions('current rules') });
    assert.deepEqual(restored.result, { configOptions: ['kept'], sessionId: 'old' });
    await bb.call('session/prompt', { sessionId: 'old' });

    const received = await bb.received();
    assert.deepEqual(received.map(message => message.method), ['initialize', 'session/resume', 'session/prompt']);
    assert.deepEqual(received[1]?.params, { ...workspace, ...instructions('current rules'), sessionId: 'old' });
  });
}

test('a new session passes through unchanged', async t => {
  const bb = await startWrapper(t);
  const params = { ...workspace, ...instructions('rules') };
  assert.equal((await bb.call('session/new', params)).result?.sessionId, 'fresh');
  assert.deepEqual((await bb.received()).map(({ method, params }) => ({ method, params })), [{ method: 'session/new', params }]);
});

test('a resume that already carries instructions passes through unchanged', async t => {
  const bb = await startWrapper(t);
  const params = { ...workspace, ...instructions('rules'), sessionId: 'old' };
  assert.deepEqual((await bb.call('session/resume', params)).result, { configOptions: ['kept'] });
  assert.deepEqual((await bb.received()).map(({ method, params }) => ({ method, params })), [{ method: 'session/resume', params }]);
});

test('a resume fails visibly when BB supplies no instructions at all', async t => {
  const bb = await startWrapper(t);
  await bb.call('session/resume', { ...workspace, sessionId: 'old' });
  assert.match((await bb.call('session/new', workspace)).error?.message ?? '', /no instructions/);
  assert.deepEqual(await bb.received(), []);
});

test('a session agy cannot restore reports the error instead of starting a blank one', async t => {
  const bb = await startWrapper(t);
  await bb.call('session/resume', { ...workspace, sessionId: 'missing' });
  const restored = await bb.call('session/new', { ...workspace, ...instructions('rules') });
  assert.equal(restored.error?.message, 'Failed to read session');
  assert.deepEqual((await bb.received()).map(message => message.method), ['session/resume']);
});

test('traffic after setup keeps its bytes when writes split lines and characters', async t => {
  const bb = await startWrapper(t);
  await bb.call('session/resume', { ...workspace, sessionId: 'old' });
  await bb.call('session/new', { ...workspace, ...instructions('rules') });
  const params = { text: 'naïve 🦊 '.repeat(40_000) };
  const bytes = Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'session/prompt', params })}\n`);
  for (let at = 0; at < bytes.length; at += 65_537) bb.child.stdin.write(bytes.subarray(at, at + 65_537));
  assert.deepEqual(JSON.parse(await bb.nextLine()), { jsonrpc: '2.0', id: 99, result: { echo: params } });
});

test('the wrapper exits with agy while BB still holds its input open', async t => {
  const bb = await startWrapper(t);
  await bb.call('initialize');
  bb.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 50, method: 'die' })}\n`);
  assert.deepEqual(await bb.closed, [9, null]);
});

test('a stop signal reaches agy', async t => {
  const bb = await startWrapper(t);
  await bb.call('initialize');
  bb.child.kill('SIGTERM');
  assert.deepEqual(await bb.closed, [43, null]);
});

test('other agy commands run as they are', async t => {
  const bb = await startWrapper(t, ['--print', '/usage']);
  assert.equal(await bb.nextLine(), 'ran --print /usage');
  assert.deepEqual(await bb.closed, [7, null]);
});
