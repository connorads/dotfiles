import { appendFile, mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseTranscript, readTranscript } from './claude-transcript';
import { startOfTranscript } from './transcript-checkpoint';

const at = '2026-01-01T12:00:00.000Z';
const assistant = (id: string, input: number, content: unknown[] = [], extra: object = {}) => ({ type: 'assistant', timestamp: at, ...extra,
  message: { id, model: 'claude-demo', content, usage: { input_tokens: input, cache_read_input_tokens: 50, cache_creation_input_tokens: 5 } } });
const user = (content: unknown) => ({ type: 'user', timestamp: at, message: { content } });
const lines = (...values: unknown[]) => Buffer.from(values.map(value => `${JSON.stringify(value)}\n`).join(''));

const parse = (chunk: Buffer, checkpoint = startOfTranscript) => parseTranscript(chunk, checkpoint);

describe('parseTranscript', () => {
  it('counts one request per message id and reads its whole prompt', () => {
    expect(parse(lines(assistant('a', 10), assistant('a', 10), assistant('b', 20))).observations)
      .toEqual([{ kind: 'request', at: Date.parse(at), prompt: 65, cacheRead: 50, model: 'claude-demo' }, { kind: 'request', at: Date.parse(at), prompt: 75, cacheRead: 50, model: 'claude-demo' }]);
  });
  it('names the material a tool added, also when its result arrives in a later read', () => {
    const { checkpoint } = parse(lines(assistant('a', 10, [{ type: 'tool_use', id: 'call-1', name: 'Read', input: {} }])));
    expect(parse(lines(user([{ type: 'tool_result', tool_use_id: 'call-1', content: [{ type: 'text', text: 'synthetic' }] }])), checkpoint).observations)
      .toEqual([{ kind: 'material', bucket: 'files', chars: 9 }]);
  });
  it('returns sizes only, never transcript text', () => {
    const { observations } = parse(lines(user('synthetic private text'), assistant('a', 1, [{ type: 'thinking', thinking: 'hidden thought' }, { type: 'text', text: 'reply' }])));
    expect(observations.filter(value => value.kind === 'material')).toEqual([{ kind: 'material', bucket: 'chat', chars: 22 }, { kind: 'material', bucket: 'reasoning', chars: 14 }, { kind: 'material', bucket: 'chat', chars: 5 }]);
    expect(JSON.stringify(observations)).not.toMatch(/private|thought|reply/);
  });
  it('skips subagent, synthetic and broken lines, and marks compaction', () => {
    const synthetic = { type: 'assistant', timestamp: at, message: { id: 'x', model: '<synthetic>', content: [], usage: { input_tokens: 0 } } };
    const chunk = Buffer.concat([lines(assistant('side', 9, [], { isSidechain: true }), synthetic), Buffer.from('not json\n'), lines({ type: 'system', subtype: 'compact_boundary' })]);
    expect(parse(chunk).observations).toEqual([{ kind: 'boundary', reason: 'compaction' }]);
  });
  it('reads the same however the lines are split, with nothing but the checkpoint carried over', () => {
    const all = [assistant('a', 10, [{ type: 'text', text: 'one' }]), assistant('a', 10, [{ type: 'tool_use', id: 'call-1', name: 'Bash', input: {} }]), user([{ type: 'tool_result', tool_use_id: 'call-1', content: 'done' }]), assistant('b', 20)];
    let checkpoint = startOfTranscript;
    const split = all.flatMap(value => { const page = parse(lines(value), JSON.parse(JSON.stringify(checkpoint))); ({ checkpoint } = page); return page.observations; });
    expect(split).toEqual(parse(lines(...all)).observations);
    expect(split.filter(value => value.kind === 'request')).toHaveLength(2);
    expect(split).toContainEqual({ kind: 'material', bucket: 'shell', chars: 4 });
  });
  it('keeps a bounded number of calls that never got a result', () => {
    const { checkpoint } = parse(lines(...Array.from({ length: 300 }, (_, index) => assistant(`m${index}`, 1, [{ type: 'tool_use', id: `call-${index}`, name: 'Read', input: {} }]))));
    expect([checkpoint.calls.length, checkpoint.calls.at(-1)?.[0]]).toEqual([200, 'call-299']);
  });
  it('leaves a partly written last line for the next read', () => {
    const whole = lines(assistant('a', 1));
    expect(parse(Buffer.concat([whole, Buffer.from('{"type":')])).consumed).toBe(whole.length);
  });
});

describe('readTranscript', () => {
  const sessionId = '00000000-0000-4000-8000-000000000001';
  async function session() {
    const configDir = await mkdtemp(join(await realpath(tmpdir()), 'context-transcript-'));
    const path = join(configDir, 'projects', '-synthetic-workspace', `${sessionId}.jsonl`);
    await mkdir(join(path, '..'), { recursive: true });
    return { configDir, path };
  }
  it('resumes at the offset and reports when it has caught up', async () => {
    const { configDir, path } = await session();
    await writeFile(path, lines(assistant('a', 10)));
    const first = await readTranscript({ configDir, sessionId, offset: 0, checkpoint: startOfTranscript });
    expect(first).toMatchObject({ more: false, observations: [{ prompt: 65 }] });
    await appendFile(path, lines(assistant('a', 10), assistant('b', 20)));
    expect((await readTranscript({ configDir, sessionId, offset: first.offset, checkpoint: first.checkpoint })).observations).toMatchObject([{ prompt: 75 }]);
  });
  it('reads a long transcript in bounded chunks', async () => {
    const { configDir, path } = await session();
    await writeFile(path, lines(...Array.from({ length: 20 }, (_, index) => assistant(`m${index}`, index + 1))));
    let page = await readTranscript({ configDir, sessionId, offset: 0, checkpoint: startOfTranscript }, 1000);
    let requests = page.observations.length;
    for (let calls = 0; page.more && calls < 50; calls++) { page = await readTranscript({ configDir, sessionId, ...page }, 1000); requests += page.observations.length; }
    expect({ requests, more: page.more }).toEqual({ requests: 20, more: false });
  });
  it('steps over a single line longer than a chunk', async () => {
    const { configDir, path } = await session();
    await writeFile(path, lines(user('x'.repeat(5000)), assistant('a', 10)));
    let page = await readTranscript({ configDir, sessionId, offset: 0, checkpoint: startOfTranscript }, 1000);
    for (let calls = 0; page.more && calls < 20; calls++) page = await readTranscript({ configDir, sessionId, ...page }, 1000);
    expect(page.observations).toMatchObject([{ kind: 'request', prompt: 65 }]);
  });
  it('fails for a session without a transcript', async () => {
    const { configDir } = await session();
    await expect(readTranscript({ configDir, sessionId, offset: 0, checkpoint: startOfTranscript })).rejects.toThrow('No Claude Code transcript');
  });
});
