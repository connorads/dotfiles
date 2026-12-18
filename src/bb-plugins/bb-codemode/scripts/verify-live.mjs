import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

function bb(args, expectedExit = 0) {
  const result = spawnSync('bb', args, { encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
  if (result.error?.code === 'ENOENT') {
    throw new Error('Install the bb CLI on PATH and start BB before running verify:live.');
  }
  if (result.error) throw result.error;
  const command = ['bb', ...args.slice(0, 2)].join(' ');
  assert.equal(result.status, expectedExit, `${command} exited with ${result.status}. ${result.stderr.trim()}`);
  return JSON.parse(result.stdout);
}

function verify() {
  const { plugins } = bb(['plugin', 'list', '--json']);
  const plugin = plugins.find(({ id }) => id === 'bb-codemode');
  assert.ok(plugin?.enabled && plugin.status === 'running', 'Enable bb-codemode in a running BB instance.');

  const threadId = 'thr_codemode_smoke';
  const list = bb(['codemode', 'list', '--thread', threadId]);
  assert.equal(list.threadId, threadId);
  assert.ok(Array.isArray(list.runs), 'Expected a list of runs.');

  const validate = ['codemode', 'validate', '--script'];
  const valid = bb([...validate, 'return 42;']);
  assert.equal(valid.valid, true);
  assert.deepEqual(valid.errors, []);

  const invalid = bb([...validate, 'return (;'], 1);
  assert.equal(invalid.valid, false);
  assert.match(invalid.errors.join(' '), /syntax/i);
  console.log('4 checks passed - plugin running, run list, valid script accepted, syntax error rejected.');
}

try {
  verify();
} catch (error) {
  console.error('Live verification failed.', error.message);
  process.exitCode = 1;
}
