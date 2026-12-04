import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanCommands, commandsFrom } from './commands.ts';

const message = [
  'Run this:', '```bash', 'cd ~/git/ch-mirror', 'pnpm install', '```',
  'Config:', '```json', '{"a":1}', '```',
  'Then:', '```sh', '$ pnpm exec alchemy destroy --dry-run', '```',
  'Fish:', '```fish', 'set -x AWS_REGION eu-west-2', '```',
].join('\n');

test('a selection wins over the message fences', () => {
  assert.equal(commandsFrom('pnpm install\n', message), 'pnpm install');
});

test('without a selection, joins every shell fence and skips other languages', () => {
  assert.equal(
    commandsFrom(undefined, message),
    'cd ~/git/ch-mirror\npnpm install\npnpm exec alchemy destroy --dry-run\nset -x AWS_REGION eu-west-2',
  );
});

test('strips copied prompts from a selection', () => {
  assert.equal(commandsFrom('$ ls\n  $ pwd', ''), 'ls\npwd');
});

test('cleanCommands strips leading $ prompts and trailing blank lines', () => {
  assert.equal(cleanCommands('$ echo hi\n  $ pwd\n\n'), 'echo hi\npwd');
});

test('a message with no shell fence yields nothing to paste', () => {
  assert.equal(commandsFrom('  ', 'just prose'), '');
});
