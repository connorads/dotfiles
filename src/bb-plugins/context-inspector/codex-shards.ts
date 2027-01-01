import { join } from 'node:path';
import { promisify } from 'node:util';
import { constants, zstdDecompress } from 'node:zlib';
import { z } from 'zod';
import { readTraceBytes } from './codex-reducer';

// Codex rotates a shard at 8 MiB of content, and gives any larger body a shard to itself.
const maxShardBytes = 64 * 1024 * 1024;
const maxDecodedBytes = 256 * 1024 * 1024;
const maxRequestBytes = 64 * 1024 * 1024;
const recordHeader = 10;
const decompress = promisify<Buffer, { finishFlush: number; maxOutputLength: number }, Buffer>(zstdDecompress);

export type PayloadRef = { raw_payload_id: string; shard?: number | null; capture?: { status: string }; parts?: PayloadRef[] };
export const payloadRef: z.ZodType<PayloadRef> = z.lazy(() => z.object({
  raw_payload_id: z.string().min(1).max(160), shard: z.number().int().positive().nullish(),
  capture: z.object({ status: z.string().max(40) }).optional(), parts: z.array(payloadRef).max(10000).optional(),
}));
/** The root thread's model requests and responses, in the order Codex logged them. */
export type Exchange = { inferenceId: string; request: PayloadRef; warmup: PayloadRef | null; response: { id: string | null; payload: PayloadRef } | null };

const jsonObject = z.record(z.string(), z.unknown());
const requestBody = z.object({ input: z.array(z.unknown()), previous_response_id: z.string().nullish() });
const responseBody = z.object({ output_items: z.array(z.unknown()) });

/** A live shard ends mid-frame, and can end mid-record. Whole records before that point are final. */
async function openShard(path: string) {
  const { bytes } = await readTraceBytes(path, maxShardBytes, 'growing');
  const content = await decompress(bytes, { finishFlush: constants.ZSTD_e_flush, maxOutputLength: maxShardBytes + 64 * 1024 })
    .catch(() => { throw new Error('Trace shard is corrupt or exceeds the read limit.'); });
  const records = new Map<string, Buffer>();
  for (let offset = 0; content.length - offset >= recordHeader;) {
    const id = offset + recordHeader;
    const body = id + content.readUInt16LE(offset);
    const end = body + Number(content.readBigUInt64LE(offset + 2));
    if (end > content.length) break;
    records.set(content.toString('utf8', id, body), content.subarray(body, end));
    offset = end;
  }
  return { records, size: content.length };
}

function payloadReader(bundle: string) {
  type Shard = Awaited<ReturnType<typeof openShard>>;
  // Codex interleaves two shards, one for shared values and one for everything else.
  const recent = new Map<number, Shard>();
  let decoded = 0;
  let returned = 0;
  async function shard(number: number) {
    const held = recent.get(number) ?? await openShard(join(bundle, 'payloads', `${String(number).padStart(6, '0')}.zst`));
    if (!recent.has(number)) decoded += held.size;
    if (decoded > maxDecodedBytes) throw new Error('Trace payload bytes exceed the read limit.');
    recent.delete(number);
    recent.set(number, held);
    for (const oldest of [...recent.keys()].slice(0, -2)) recent.delete(oldest);
    return held;
  }
  async function text(ref: PayloadRef): Promise<string> {
    if (ref.shard == null || (ref.capture && ref.capture.status !== 'complete')) throw new Error('Codex left part of this request out of its trace to stay within its capture limit.');
    const body = (await shard(ref.shard)).records.get(ref.raw_payload_id);
    if (!body) throw new Error('Trace payload is missing from its shard.');
    returned += body.length;
    if (returned > maxRequestBytes) throw new Error('Trace payload bytes exceed the read limit.');
    const own = body.toString('utf8');
    if (!ref.parts?.length) return own;
    // A split body is a JSON list of the literal text around each part.
    const fragments = z.array(z.string()).length(ref.parts.length + 1).parse(JSON.parse(own));
    let whole = fragments[0] ?? '';
    for (const [index, part] of ref.parts.entries()) whole += await text(part) + (fragments[index + 1] ?? '');
    return whole;
  }
  return async (ref: PayloadRef): Promise<unknown> => JSON.parse(await text(ref));
}

/**
 * An incremental request continues an earlier response, so its input is that request's input,
 * that response's output, then its own items. Codex's reducer applies the same rule.
 */
export async function resolveRequest(bundle: string, exchanges: Exchange[], inferenceId: string): Promise<{ request: unknown; restored: boolean }> {
  const read = payloadReader(bundle);
  const byResponse = new Map(exchanges.flatMap(exchange => exchange.response?.id ? [[exchange.response.id, exchange] as const] : []));
  const visited = new Set<Exchange>();
  const later: unknown[][] = [];
  let request: Record<string, unknown> | null = null;
  let current = exchanges.find(exchange => exchange.inferenceId === inferenceId);
  while (current && !visited.has(current)) {
    visited.add(current);
    const raw = await read(current.warmup ?? current.request);
    request ??= jsonObject.parse(raw);
    const body = requestBody.parse(raw);
    later.push(body.input);
    // The context recorded after a warm-up is already complete.
    if (current.warmup || body.previous_response_id == null) {
      const { previous_response_id: _, ...rest } = request;
      return { request: { ...rest, input: later.reverse().flat() }, restored: visited.size > 1 };
    }
    current = byResponse.get(body.previous_response_id);
    if (current?.response) later.push(responseBody.parse(await read(current.response.payload)).output_items);
  }
  throw new Error('This request continues an earlier request that the trace does not hold.');
}
