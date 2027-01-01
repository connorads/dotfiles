import { test } from 'node:test';
import assert from 'node:assert/strict';
import { repairInput, repairToolInput, coaching } from './repair.ts';

test('repairs only unambiguous schema mismatches without mutating input', () => {
  const shape = {
    type: 'object',
    properties: {
      filter: { type: 'object', properties: { active: { type: 'boolean' } } },
      limit: { type: 'integer' },
      workdir: { type: 'string' },
      tags: { type: 'array', items: { type: 'string' } },
      codes: { type: 'array', items: { type: 'integer' } },
      extra: { type: 'string' },
      skip: { type: 'boolean' },
      nullable: { type: ['string', 'null'] },
      options: { type: 'object' },
    },
  };
  const raw = {
    filter: '{"active":"false"}',
    limit: ['12'],
    cwd: 'src',
    tags: 'blue',
    codes: '["3"]',
    extra: null,
    skip: {},
    nullable: null,
    options: {},
  };
  const fixed = repairToolInput(shape, raw);
  assert.deepEqual(fixed.after, {
    filter: { active: false },
    limit: 12,
    workdir: 'src',
    tags: ['blue'],
    codes: [3],
    nullable: null,
    options: {},
  });
  assert.equal(fixed.before, raw);
  assert.deepEqual(raw.limit, ['12']);
  assert.match(coaching(fixed), /^<tool-repair>.*limit.*<\/tool-repair>/);
  assert.deepEqual(repairInput(shape, fixed.after).rulesApplied, []);
});

test('preserves conflicting aliases, required nulls, ambiguous unions and unsafe numbers', () => {
  const shape = {
    type: 'object',
    required: ['limit'],
    properties: {
      workdir: { type: 'string' },
      limit: { type: 'integer' },
      id: { type: 'integer' },
      tag: { oneOf: [{ type: 'string' }, { type: 'number' }] },
    },
  };
  const input = { cwd: 'a', workdir: 'b', limit: null, id: '9007199254740993', tag: '1' };
  assert.deepEqual(repairToolInput(shape, input).after, input);
  assert.deepEqual(repairInput(shape, { cwd: 'a' }).after, { cwd: 'a' });
  assert.equal(coaching(repairInput(shape, input)), '');
});
