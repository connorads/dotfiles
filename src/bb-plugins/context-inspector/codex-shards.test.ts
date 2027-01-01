import { beforeEach, expect, test } from 'vitest';
import { execFile } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { constants, createZstdCompress, zstdCompressSync } from 'node:zlib';
import { prepareTraceRoot, readCodex, readRawIndex, readRawPart, readTraceStatus } from './codex-native';

const threadId = 'thread-synthetic';
const sessionId = 'native-session';
const message = (text: string, role = 'user') => ({ type: 'message', role, content: [{ type: 'input_text', text }] });
const call = { type: 'function_call', name: 'synthetic_lookup', arguments: '{"query":"fixture"}', call_id: 'call-synthetic' };
const result = { type: 'function_call_output', call_id: 'call-synthetic', output: 'Synthetic retained result.' };
type Ref = { raw_payload_id: string; kind: { type: string }; shard: number | null; capture?: object; parts?: Ref[] };
const ref = (id: number, type: string, shard: number | null = 1, extra: Partial<Ref> = {}): Ref => ({ raw_payload_id: `raw_payload:${id}`, kind: { type }, shard, ...extra });
const started = (id: string, request: Ref, extra: object = {}) => ({ type: 'inference_started', inference_call_id: id, thread_id: sessionId, codex_turn_id: 'turn-synthetic', model: 'synthetic', provider_name: 'synthetic',
  request_payload: request, prepared_prompt_payload: ref(90, 'prepared_prompt'), ...extra });
const completed = (id: string, responseId: string, response: Ref) => ({ type: 'inference_completed', inference_call_id: id, response_id: responseId, upstream_request_id: null, response_payload: response });

/** One record as Codex writes it: ID length, body length, ID, body. */
function record(id: number, body: string) {
  const name = Buffer.from(`raw_payload:${id}`);
  const bytes = Buffer.from(body);
  const header = Buffer.alloc(10);
  header.writeUInt16LE(name.length, 0);
  header.writeBigUInt64LE(BigInt(bytes.length), 2);
  return Buffer.concat([header, name, bytes]);
}
/** A frame that Codex has flushed and still holds open. */
async function liveFrame(content: Buffer) {
  const encoder = createZstdCompress();
  const chunks: Buffer[] = [];
  encoder.on('data', (chunk: Buffer) => chunks.push(chunk));
  encoder.write(content);
  await new Promise<void>(done => { encoder.flush(constants.ZSTD_e_flush, () => { done(); }); });
  return Buffer.concat(chunks);
}

let home: string;
let path: string;
beforeEach(async () => {
  home = await mkdtemp(join(await realpath(tmpdir()), 'codex-shards-'));
  path = join((await prepareTraceRoot(threadId, home)).path, 'trace-synthetic');
  await mkdir(join(path, 'payloads'), { recursive: true });
  await writeFile(join(path, 'manifest.json'), JSON.stringify({ schema_version: 3, trace_id: 'trace-synthetic', rollout_id: 'rollout-synthetic', root_thread_id: sessionId, started_at_unix_ms: 1000, raw_event_log: 'trace.jsonl', payloads_dir: 'payloads' }));
});
const shard = (number: number, content: Uint8Array) => writeFile(join(path, 'payloads', `${String(number).padStart(6, '0')}.zst`), content);
const sealed = (bodies: Record<number, unknown>) => zstdCompressSync(Buffer.concat(Object.entries(bodies).map(([id, body]) => record(Number(id), JSON.stringify(body)))));
async function log(payloads: object[]) {
  const all = [
    { type: 'rollout_started', trace_id: 'trace-synthetic', root_thread_id: sessionId },
    { type: 'thread_started', thread_id: sessionId, agent_path: '/root', metadata_payload: null },
    { type: 'codex_turn_started', codex_turn_id: 'turn-synthetic', thread_id: sessionId }, ...payloads];
  await writeFile(join(path, 'trace.jsonl'), all.map((payload, index) => `${JSON.stringify({ schema_version: 3, seq: index + 1, wall_time_unix_ms: 1000 + index, rollout_id: 'rollout-synthetic', thread_id: sessionId, codex_turn_id: 'turn-synthetic', payload })}\n`).join(''));
}
const prompt = { input: [], instructions: '' };
async function titles() {
  const index = await readRawIndex(threadId, sessionId, home);
  if (index.kind !== 'available') throw new Error(index.reason);
  return index.parts.map(part => part.title);
}
async function sections(index: number) {
  const open = await readRawIndex(threadId, sessionId, home);
  if (open.kind !== 'available') throw new Error(open.reason);
  const part = await readRawPart({ threadId, sessionId, requestId: open.requestId, index }, home);
  if (part.kind !== 'available') throw new Error(part.reason);
  return JSON.stringify(part.sections);
}

test('reads a full request from a sealed shard', async () => {
  await shard(1, sealed({ 1: { input: [message('hello')], tools: [] }, 90: prompt }));
  await log([started('inference-1', ref(1, 'inference_request'))]);
  expect(await readCodex(threadId, sessionId, home)).toMatchObject({ kind: 'available', requestId: 'inference-1', totalTokens: 2 });
});
test('reads a request from a shard Codex is still writing', async () => {
  await shard(1, await liveFrame(Buffer.concat([record(1, JSON.stringify({ input: [message('hello')] })), record(2, '{"input":[]}').subarray(0, 20)])));
  await log([started('inference-1', ref(1, 'inference_request'))]);
  await appendFile(join(path, 'trace.jsonl'), '{"schema_version":3,"payload":{"type":"inference_started"');
  expect(await readCodex(threadId, sessionId, home)).toMatchObject({ kind: 'available', totalTokens: 2 });
  expect(await readTraceStatus(threadId, home)).toEqual({ writer: 'writing' });
});
test('rejoins a body Codex split into shared parts, byte for byte', async () => {
  const body = JSON.stringify({ input: [message('SPLIT'), message('raw_payload:7')] });
  const [before = '', after = ''] = body.split('"SPLIT"');
  await shard(1, zstdCompressSync(record(1, JSON.stringify([before, after]))));
  await shard(2, zstdCompressSync(record(7, JSON.stringify('shared "value"'))));
  await log([started('inference-1', ref(1, 'inference_request', 1, { parts: [ref(7, 'content_value', 2)] }))]);
  expect(await sections(0)).toContain('shared \\\\\\"value\\\\\\"'.replaceAll('\\\\\\', '\\'));
  expect(await sections(1)).toContain('raw_payload:7');
});

const chain = { 1: { input: [message('Synthetic initial input.')], tools: [] }, 2: { output_items: [call] }, 3: { previous_response_id: 'response-1', input: [result], tools: [] },
  4: { output_items: [message('Synthetic answer.', 'assistant')] }, 5: { previous_response_id: 'response-2', input: [message('Synthetic follow-up.')], tools: [] }, 90: prompt };
const chainEvents = [started('inference-1', ref(1, 'inference_request')), completed('inference-1', 'response-1', ref(2, 'inference_response')),
  started('inference-2', ref(3, 'inference_request')), completed('inference-2', 'response-2', ref(4, 'inference_response')), started('inference-3', ref(5, 'inference_request'))];
test('restores an incremental request from the exchanges before it, in order', async () => {
  await shard(1, sealed(chain));
  await log(chainEvents);
  expect(await titles()).toHaveLength(5);
  const bodies = await Promise.all([0, 1, 2, 3, 4].map(sections));
  for (const [index, text] of ['Synthetic initial input.', 'fixture', 'Synthetic retained result.', 'Synthetic answer.', 'Synthetic follow-up.'].entries()) expect(bodies[index]).toContain(text);
  const report = await readCodex(threadId, sessionId, home);
  if (report.kind !== 'available') throw new Error(report.reason);
  expect(report.notes.join(' ')).toContain('earlier requests and responses');
  expect(JSON.stringify(report)).not.toContain('Synthetic retained result.');
});
test('uses the full context Codex records after an unrecorded warm-up', async () => {
  await shard(1, sealed({ 1: { previous_response_id: 'warm-up', input: [] }, 2: { input: [message('Synthetic initial input.')] }, 90: prompt }));
  await log([started('inference-1', ref(1, 'inference_request'), { warmup_context_payload: ref(2, 'warmup_context') })]);
  expect(await sections(0)).toContain('Synthetic initial input.');
});
test('a missing earlier exchange shows a gap, never a partial count', async () => {
  await shard(1, sealed(chain));
  await log(chainEvents.slice(2));
  expect(await readCodex(threadId, sessionId, home)).toMatchObject({ kind: 'unavailable', reason: expect.stringContaining('earlier') });
});
test('a chain that refers to itself is refused', async () => {
  await shard(1, sealed({ 1: { previous_response_id: 'response-1', input: [] }, 2: { output_items: [] } }));
  await log([started('inference-1', ref(1, 'inference_request')), completed('inference-1', 'response-1', ref(2, 'inference_response'))]);
  expect(await readCodex(threadId, sessionId, home)).toMatchObject({ kind: 'unavailable', reason: expect.stringContaining('earlier') });
});
test.each([
  ['omitted', ref(1, 'inference_request', null, { capture: { status: 'omitted', original_bytes: 99 } })],
  ['truncated', ref(1, 'inference_request', 1, { capture: { status: 'truncated', original_bytes: 99, retained_bytes: 9 } })],
  ['omitted in part', ref(1, 'inference_request', 1, { parts: [ref(7, 'content_value', null, { capture: { status: 'omitted', original_bytes: 99 } })] })],
])('says so when Codex recorded a request %s', async (_name, request) => {
  await shard(1, zstdCompressSync(record(1, '["{\\"input\\":[","]}"]')));
  await log([started('inference-1', request)]);
  expect(await readCodex(threadId, sessionId, home)).toMatchObject({ kind: 'unavailable', reason: expect.stringContaining('capture limit') });
});
test('refuses a corrupt, missing or linked shard', async () => {
  await log([started('inference-1', ref(1, 'inference_request'))]);
  expect(await readCodex(threadId, sessionId, home)).toMatchObject({ kind: 'unavailable' });
  await shard(1, Buffer.from('not a frame'));
  expect(await readCodex(threadId, sessionId, home)).toMatchObject({ kind: 'unavailable' });
  await writeFile(join(path, 'outside.zst'), sealed({ 1: { input: [message('hello')] } }));
  await symlink(join(path, 'outside.zst'), join(path, 'payloads', '000002.zst'));
  await log([started('inference-1', ref(1, 'inference_request', 2))]);
  expect(await readCodex(threadId, sessionId, home)).toMatchObject({ kind: 'unavailable', reason: expect.stringContaining('symlink') });
});
test('refuses an event format newer than the manifest it knows', async () => {
  await shard(1, sealed({ 1: { input: [message('hello')] } }));
  await log([started('inference-1', ref(1, 'inference_request'))]);
  await writeFile(join(path, 'trace.jsonl'), (await readFile(join(path, 'trace.jsonl'), 'utf8')).replaceAll('"schema_version":3', '"schema_version":4'));
  expect(await readCodex(threadId, sessionId, home)).toMatchObject({ kind: 'unavailable' });
});
// Opt-in because it needs the Codex release that writes this format.
test.skipIf(process.env.CONTEXT_NATIVE_TESTS !== '1')('the installed Codex reducer agrees on the restored order', async () => {
  await shard(1, sealed(chain));
  await log(chainEvents);
  const output = join(home, 'state.json');
  await promisify(execFile)('codex', ['debug', 'trace-reduce', path, '--output', output]);
  const state = JSON.parse(await readFile(output, 'utf8'));
  const bodies = state.inference_calls['inference-3'].request_item_ids.map((id: string) => JSON.stringify(state.conversation_items[id].body));
  expect(bodies).toHaveLength((await titles()).length);
  for (const [index, text] of ['Synthetic initial input.', 'fixture', 'Synthetic retained result.', 'Synthetic answer.', 'Synthetic follow-up.'].entries()) {
    expect(bodies[index]).toContain(text);
    expect(await sections(index)).toContain(text);
  }
});
