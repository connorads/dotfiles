import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractSlotExperiments, parseTranscript } from './transcript.ts';

test('parses atis-latch, api-request and assistant rows from real Claude Code JSONL shape', () => {
  const lines = [
    JSON.stringify({ type: 'atis-latch', atis: '604969e91dab83cd', sessionId: 'sess-1' }),
    JSON.stringify({
      type: 'api-request',
      timestamp: '2026-11-06T13:14:46.912Z',
      params: { model: 'claude-opus-5-5', output_config: { effort: 'xhigh' } },
    }),
    JSON.stringify({
      type: 'assistant',
      isSidechain: false,
      timestamp: '2026-11-06T13:14:50.372Z',
      message: { id: 'msg_1', model: 'claude-opus-5-5' },
    }),
    JSON.stringify({
      type: 'assistant',
      isSidechain: true,
      timestamp: '2026-11-06T13:14:51.000Z',
      message: { id: 'msg_side', model: 'claude-sonnet-5-5' },
    }),
  ];
  const { items } = parseTranscript(Buffer.from(lines.join('\n') + '\n'));
  assert.deepEqual(items, [
    { kind: 'latch', atis: '604969e91dab83cd', at: null },
    { kind: 'request', at: Date.parse('2026-11-06T13:14:46.912Z'), model: 'claude-opus-5-5', effort: 'xhigh' },
    { kind: 'assistant', id: 'msg_1', at: Date.parse('2026-11-06T13:14:50.372Z'), model: 'claude-opus-5-5' },
  ]);
});

test('treats empty atis-latch as baseline and leaves partial trailing lines unconsumed', () => {
  const complete = JSON.stringify({ type: 'atis-latch', atis: '', sessionId: 'sess-1' }) + '\n';
  const { consumed, items } = parseTranscript(Buffer.from(complete + '{"type":"atis-lat'));
  assert.equal(consumed, Buffer.byteLength(complete));
  assert.deepEqual(items, [{ kind: 'latch', atis: '', at: null }]);
});

test('ignores synthetic assistant models and malformed JSON lines', () => {
  const lines = [
    'not-json',
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-11-06T13:15:00.000Z',
      message: { id: 'msg_syn', model: '<synthetic>' },
    }),
  ];
  const { items } = parseTranscript(Buffer.from(lines.join('\n') + '\n'));
  assert.deepEqual(items, [
    { kind: 'assistant', id: 'msg_syn', at: Date.parse('2026-11-06T13:15:00.000Z'), model: null },
  ]);
});

test('extractSlotExperiments extracts only non-empty atis and experimentKey pairs', () => {
  const raw = JSON.stringify({
    unrelatedSecret: 'ignored',
    clientDataCacheSlots: {
      'bi1-empty': { model: 'claude-sonnet-5-5', data: { atis: '' } },
      'bi1-exp': {
        model: 'claude-opus-4-8',
        data: { atis: 'attic-parcel-meridian', experimentKey: 'claude_code_attic_parcel_experiment' },
      },
      'bi1-hex': { model: 'claude-opus-5-5', data: { atis: '604969e91dab83cd' } },
    },
  });
  assert.deepEqual(extractSlotExperiments(raw), [
    { atis: 'attic-parcel-meridian', experimentKey: 'claude_code_attic_parcel_experiment', model: 'claude-opus-4-8' },
    { atis: '604969e91dab83cd', experimentKey: null, model: 'claude-opus-5-5' },
  ]);
  assert.deepEqual(extractSlotExperiments('{bad json'), []);
});
