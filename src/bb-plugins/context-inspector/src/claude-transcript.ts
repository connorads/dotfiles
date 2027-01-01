import { open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { StepObservation } from './steps';
import { toolBucket, type BucketId } from './taxonomy';
import type { Checkpoint } from './transcript-checkpoint';

const base = z.object({ isSidechain: z.boolean().optional() });
const block = z.object({ type: z.string(), text: z.string().optional(), thinking: z.string().optional(), id: z.string().optional(), name: z.string().optional(),
  input: z.unknown().optional(), tool_use_id: z.string().optional(), content: z.unknown().optional() });
const entrySchema = z.discriminatedUnion('type', [
  base.extend({ type: z.literal('assistant'), timestamp: z.string(), message: z.object({ id: z.string(), model: z.string().optional(), content: z.array(block).catch([]),
    usage: z.object({ input_tokens: z.number(), cache_read_input_tokens: z.number().nullish(), cache_creation_input_tokens: z.number().nullish() }) }) }),
  base.extend({ type: z.literal('user'), message: z.object({ content: z.union([z.string(), z.array(block)]) }) }),
  base.extend({ type: z.literal('system'), subtype: z.literal('compact_boundary') }),
]);

/** The length of the text in a tool result. Images count as nothing: their token cost is not in the transcript. */
function textLength(content: unknown): number {
  if (typeof content === 'string') return content.length;
  if (!Array.isArray(content)) return 0;
  return content.reduce<number>((sum, value) => sum + (block.safeParse(value).data?.text?.length ?? 0), 0);
}

/** An interrupted call never gets a result, so only the latest ones are kept. */
const pendingLimit = 200;

export interface ParsedTranscript { consumed: number; checkpoint: Checkpoint; observations: StepObservation[] }
/**
 * Parses complete lines of a Claude Code session transcript into sizes. Text never leaves the parser.
 * Claude Code writes one line per content block, so a request repeats with the same message id.
 */
export function parseTranscript(chunk: Buffer, checkpoint: Checkpoint): ParsedTranscript {
  const calls = new Map<string, BucketId>(checkpoint.calls);
  let { messageId } = checkpoint;
  const consumed = chunk.lastIndexOf(0x0a) + 1;
  const observations: StepObservation[] = [];
  const material = (bucket: BucketId, chars: number) => { if (chars > 0) observations.push({ kind: 'material', bucket, chars }); };
  for (const line of chunk.subarray(0, consumed).toString('utf8').split('\n')) {
    if (!line) continue;
    let value: unknown;
    try { value = JSON.parse(line); } catch { continue; }
    const entry = entrySchema.safeParse(value).data;
    if (!entry || entry.isSidechain) continue;
    if (entry.type === 'system') { observations.push({ kind: 'boundary', reason: 'compaction' }); continue; }
    if (entry.type === 'assistant') {
      const { id, usage, model } = entry.message;
      const cacheRead = usage.cache_read_input_tokens ?? 0;
      const prompt = usage.input_tokens + cacheRead + (usage.cache_creation_input_tokens ?? 0);
      // Claude Code writes its own notices as assistant messages that no request produced.
      if (model === '<synthetic>' || prompt === 0) continue;
      if (id !== messageId) observations.push({ kind: 'request', at: Date.parse(entry.timestamp) || 0, prompt, cacheRead, model: model ?? null });
      messageId = id;
    }
    const { content } = entry.message;
    if (typeof content === 'string') { material('chat', content.length); continue; }
    for (const part of content) {
      if (part.type === 'text') material('chat', part.text?.length ?? 0);
      else if (part.type === 'thinking') material('reasoning', part.thinking?.length ?? 0);
      else if (part.type === 'tool_use' && part.name) {
        const bucket = toolBucket(part.name);
        if (part.id) calls.set(part.id, bucket);
        material(bucket, JSON.stringify(part.input ?? {}).length);
      } else if (part.type === 'tool_result' && part.tool_use_id) {
        const bucket = calls.get(part.tool_use_id);
        calls.delete(part.tool_use_id);
        if (bucket) material(bucket, textLength(part.content));
      }
    }
  }
  return { consumed, checkpoint: { messageId, calls: [...calls].slice(-pendingLimit) }, observations };
}

export interface TranscriptRequest { configDir: string | null; sessionId: string; offset: number; checkpoint: Checkpoint }
export interface TranscriptPage { offset: number; checkpoint: Checkpoint; more: boolean; observations: StepObservation[] }

async function locate(projects: string, sessionId: string) {
  for (const project of await readdir(projects, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const path = join(projects, project.name, `${sessionId}.jsonl`);
    if (await stat(path).then(value => value.isFile(), () => false)) return path;
  }
  throw new Error('No Claude Code transcript for this session.');
}

/** Reads a transcript in bounded pages from a caller-held offset and checkpoint. Only a session ID selects the file. */
export async function readTranscript({ configDir, sessionId, offset, checkpoint }: TranscriptRequest, chunkBytes = 16 * 1024 * 1024): Promise<TranscriptPage> {
  const file = await open(await locate(join(configDir ?? join(homedir(), '.claude'), 'projects'), sessionId), 'r');
  try {
    const { size } = await file.stat();
    if (size <= offset) return { offset, checkpoint, more: false, observations: [] };
    const chunk = Buffer.alloc(Math.min(size - offset, chunkBytes));
    const { bytesRead } = await file.read(chunk, 0, chunk.length, offset);
    const { consumed, ...parsed } = parseTranscript(chunk.subarray(0, bytesRead), checkpoint);
    // A line longer than a page holds an attachment or a huge result. Skip through it: what is left of it does not parse.
    const next = offset + (consumed || (bytesRead === chunkBytes ? bytesRead : 0));
    return { ...parsed, offset: next, more: next > offset && next < size };
  } finally { await file.close(); }
}
