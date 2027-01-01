import { lstat, readdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { nativeResult, rawSectionLimit, threadKey, type ExportResult, type NativeResult, type RawIndexResult, type RawPartResult, type TraceWriter } from './native-contract';
import { boundedSections, indexPart, wireCategories, wireParts, type WirePart } from './src/codex-wire';
import { createInOrder } from './src/in-order';
import { hasCode, privateDirectory, writePrivateFile } from './src/private-dir';
import { readTraceFile as readBounded, refuseTraceSymlinks as refuseSymlinks, reduceTraceRequest } from './codex-reducer';
import { payloadRef, resolveRequest, type Exchange } from './codex-shards';

const maxLogBytes = 4 * 1024 * 1024;
// Format 3 lists every prompt item again in each request, so its log grows much faster.
const maxShardedLogBytes = 64 * 1024 * 1024;
const maxPayloadBytes = 8 * 1024 * 1024;
const day = 86400000;
const object = z.record(z.string(), z.unknown());
const manifestSchema = z.object({ schema_version: z.union([z.literal(2), z.literal(3)]), root_thread_id: z.string() });
const started = { type: z.literal('inference_started'), inference_call_id: z.string().min(1), thread_id: z.string() };
const envelope = { wall_time_unix_ms: z.number().finite().nonnegative(), thread_id: z.string().nullable() };
const eventSchema = z.object({ schema_version: z.literal(2), ...envelope,
  payload: z.object({ ...started, request_payload: z.object({ path: z.string().regex(/^payloads\/[0-9]+\.json$/) }) }) });
const shardedEventSchema = z.object({ schema_version: z.literal(3), ...envelope, payload: z.discriminatedUnion('type', [
  z.object({ ...started, request_payload: payloadRef, warmup_context_payload: payloadRef.nullish() }),
  z.object({ type: z.literal('inference_completed'), inference_call_id: z.string().min(1), response_id: z.string().nullable(), response_payload: payloadRef }),
  z.object({ type: z.literal('rollout_ended') }),
]) });
const requestSchema = z.object({ input: z.array(z.unknown()).max(10000), tools: z.array(z.unknown()).max(10000).optional(), instructions: z.string().optional(), previous_response_id: z.unknown().optional() });
type Inference = { inferenceId: string; sessionId: string; at: number; source: { format: 2; path: string } | { format: 3; exchanges: Exchange[] } };
type Log = { ended: boolean; event: Inference | null };
type Bundle = Log & { path: string; sessionId: string; modified: number };

/** Directory inputs stay host-local; only a validated BB thread key crosses RPC. */
function threadPath(kind: 'traces' | 'exports', threadId: string, home: string) {
  threadKey.parse(threadId);
  if (!isAbsolute(home)) throw new Error('Trace home must be absolute.');
  return join(home, '.bb', 'context-inspector', kind, threadId);
}
const tracePath = (threadId: string, home: string) => threadPath('traces', threadId, home);
export async function prepareTraceRoot(threadId: string, home = homedir()): Promise<{ path: string }> {
  const path = tracePath(threadId, home);
  await privateDirectory(path);
  return { path };
}
function readLog(lines: string[], sessionId: string): Log {
  let event: Inference | null = null;
  let ended = false;
  for (const line of lines) {
    if (!line) continue;
    const raw: unknown = JSON.parse(line);
    const value = object.parse(raw);
    const payload = object.safeParse(value.payload);
    if (payload.success && payload.data.type === 'rollout_ended') ended = true;
    if (payload.success && payload.data.type === 'inference_started') {
      const { thread_id: thread, wall_time_unix_ms: at, payload: request } = eventSchema.parse(raw);
      if (thread === sessionId && request.thread_id === sessionId && (!event || at >= event.at)) event = { inferenceId: request.inference_call_id, sessionId, at, source: { format: 2, path: request.request_payload.path } };
    }
  }
  return { ended, event };
}
function readShardedLog(lines: string[], sessionId: string): Log {
  const exchanges: Exchange[] = [];
  let event: Inference | null = null;
  let ended = false;
  for (const line of lines) {
    // Most of a long log is other events, so parse only the lines that can matter.
    if (!/"type":"(?:inference_started|inference_completed|rollout_ended)"/.test(line)) continue;
    const { thread_id: thread, wall_time_unix_ms: at, payload } = shardedEventSchema.parse(JSON.parse(line));
    if (payload.type === 'rollout_ended') ended = true;
    if (payload.type === 'inference_started' && thread === sessionId && payload.thread_id === sessionId) {
      exchanges.push({ inferenceId: payload.inference_call_id, request: payload.request_payload, warmup: payload.warmup_context_payload ?? null, response: null });
      if (!event || at >= event.at) event = { inferenceId: payload.inference_call_id, sessionId, at, source: { format: 3, exchanges } };
    }
    if (payload.type === 'inference_completed') {
      const exchange = exchanges.find(({ inferenceId }) => inferenceId === payload.inference_call_id);
      if (exchange) exchange.response = { id: payload.response_id, payload: payload.response_payload };
    }
  }
  return { ended, event };
}
async function bundles(root: string): Promise<Bundle[]> {
  await refuseSymlinks(root);
  const directories = await readdir(root, { withFileTypes: true });
  if (directories.length > 32) throw new Error('Trace directory exceeds the bundle scan limit.');
  const result: Bundle[] = [];
  for (const directory of directories) {
    if (!/^trace-[a-zA-Z0-9_-]+$/.test(directory.name)) continue;
    if (directory.isSymbolicLink() || !directory.isDirectory()) throw new Error('Trace bundle must be a real directory.');
    const path = join(root, directory.name);
    const manifest = manifestSchema.parse(JSON.parse((await readBounded(join(path, 'manifest.json'), 64 * 1024)).text));
    const sharded = manifest.schema_version === 3;
    const log = await readBounded(join(path, 'trace.jsonl'), sharded ? maxShardedLogBytes : maxLogBytes, sharded ? 'growing' : 'settled');
    const lines = log.text.split('\n');
    // The native writer appends JSONL. A final line without LF is not committed yet.
    lines.pop();
    result.push({ path, sessionId: manifest.root_thread_id, modified: log.modified, ...(sharded ? readShardedLog : readLog)(lines, manifest.root_thread_id) });
  }
  return result;
}
async function prune(entries: Bundle[]) {
  const completed = entries.filter(entry => entry.ended).sort((a, b) => b.modified - a.modified);
  const removed = new Set<string>();
  for (const [index, entry] of completed.entries()) {
    if (index < 3 && Date.now() - entry.modified < day) continue;
    await refuseSymlinks(entry.path);
    await rm(entry.path, { recursive: true });
    removed.add(entry.path);
  }
  return entries.filter(entry => !removed.has(entry.path));
}
type Request = z.infer<typeof requestSchema>;
type Captured = { request: Request; event: Inference; notes: string[]; parts: WirePart[] };
type Loaded = { kind: 'captured'; captured: Captured } | { kind: 'unavailable'; reason: string };
const missing = (reason: string) => ({ kind: 'unavailable', reason }) as const;

async function load(threadId: string, sessionId: string, home: string): Promise<Loaded> {
  try {
    const entries = await prune(await bundles(tracePath(threadId, home)));
    const selected = entries.filter(entry => entry.sessionId === sessionId && entry.event).sort((a, b) => (b.event?.at ?? 0) - (a.event?.at ?? 0))[0];
    if (!selected?.event) return missing('No native request recorded for this session. Tracing starts with a new provider process.');
    const { source, inferenceId } = selected.event;
    if (source.format === 3) {
      const resolved = await resolveRequest(selected.path, source.exchanges, inferenceId);
      const request = requestSchema.parse(resolved.request);
      const notes = resolved.restored ? ['Codex sent only new items. The rest comes from the earlier requests and responses it recorded.'] : [];
      return { kind: 'captured', captured: { request, event: selected.event, notes, parts: wireParts(request) } };
    }
    const raw = JSON.parse((await readBounded(join(selected.path, source.path), maxPayloadBytes)).text);
    let request = requestSchema.parse(raw);
    let notes: string[] = [];
    if (request.previous_response_id != null) {
      try {
        const reduced = await reduceTraceRequest(selected.path, { sessionId, inferenceId });
        request = requestSchema.parse(reduced.request);
        request.input = reduced.input;
        notes = reduced.notes;
      } catch { return missing('Native incremental request reduction is unavailable for this trace. Check installed Codex reducer support or refresh.'); }
    }
    return { kind: 'captured', captured: { request, event: selected.event, notes, parts: wireParts(request) } };
  } catch (error) {
    const known = error instanceof Error && /limit|symlink|changed during read|earlier request/.test(error.message) ? error.message : 'Native trace is absent, incomplete or unsupported.';
    return missing(known);
  }
}

function project({ event, notes, parts }: Captured): NativeResult {
  const { categories, total, uncounted, omitted } = wireCategories(parts);
  if (!categories.length && uncounted) return missing('No supported request material could be estimated.');
  return nativeResult.parse({
    kind: 'available', provider: 'codex', scope: 'last-request', capturedAt: new Date(event.at).toISOString(),
    providerSessionId: event.sessionId, requestId: event.inferenceId,
    method: 'UTF-8 bytes / 4 for prose and / 3.5 for code and JSON, rounded per item',
    totalTokens: total, categories,
    notes: ['Last attempted request material. This is an estimate, not provider usage or current occupancy.',
      'Groups follow tool names, message roles and instruction headings. Provider framing is excluded.',
      ...(uncounted ? [`${uncounted} unsupported items are excluded; this report is partial.`] : []),
      ...(omitted ? [`${omitted} source rows omitted; category estimates include them.`] : []), ...notes],
  });
}
export async function readCodex(threadId: string, sessionId: string, home = homedir()): Promise<NativeResult> {
  const loaded = await load(threadId, sessionId, home);
  return loaded.kind === 'unavailable' ? loaded : project(loaded.captured);
}

/** The parts of the request a reader has open, so paging through them does not reduce the trace each time. */
let opened: { root: string; captured: Captured; expiry: ReturnType<typeof setTimeout> } | null = null;
const openFor = 5 * 60_000;
function closeRequest() {
  if (opened) clearTimeout(opened.expiry);
  opened = null;
}
/** Raw reads and the purge of one trace root take turns, so a read that began earlier cannot bring deleted text back. */
const inOrder = createInOrder();
async function openRequest(threadId: string, sessionId: string, home: string): Promise<Loaded> {
  const loaded = await load(threadId, sessionId, home);
  if (loaded.kind === 'unavailable') return loaded;
  closeRequest();
  opened = { root: tracePath(threadId, home), captured: loaded.captured, expiry: setTimeout(closeRequest, openFor).unref() };
  return loaded;
}
export function readRawIndex(threadId: string, sessionId: string, home = homedir()): Promise<RawIndexResult> {
  return inOrder(tracePath(threadId, home), async () => {
    const loaded = await openRequest(threadId, sessionId, home);
    if (loaded.kind === 'unavailable') return loaded;
    const { event, parts } = loaded.captured;
    return { kind: 'available', requestId: event.inferenceId, providerSessionId: event.sessionId, capturedAt: new Date(event.at).toISOString(), totalTokens: wireCategories(parts).total,
      parts: parts.map(indexPart) };
  });
}
export function readRawPart(target: { threadId: string; sessionId: string; requestId: string; index: number }, home = homedir()): Promise<RawPartResult> {
  const { threadId, sessionId, requestId, index } = target;
  const root = tracePath(threadId, home);
  return inOrder(root, async () => {
    const isAsked = ({ event }: Captured) => event.sessionId === sessionId && event.inferenceId === requestId;
    let captured = opened?.root === root && isAsked(opened.captured) ? opened.captured : null;
    if (!captured) {
      const loaded = await openRequest(threadId, sessionId, home);
      if (loaded.kind === 'unavailable') return loaded;
      ({ captured } = loaded);
      if (!isAsked(captured)) return missing('Codex has sent a newer request. Reload to read it.');
    }
    const part = captured.parts[index];
    if (!part) return missing('This request has no such part.');
    return { kind: 'available', requestId, index, sections: boundedSections(part, rawSectionLimit) };
  });
}

const writingWithin = 60 * 60_000;
/** Only a closed trace proves that its writer stopped. An open one that has gone quiet belongs to an idle Codex or a crashed one. */
export async function readTraceStatus(threadId: string, home = homedir()): Promise<{ writer: TraceWriter }> {
  const root = tracePath(threadId, home);
  try { await lstat(root); } catch (error) { return { writer: hasCode(error, 'ENOENT') ? 'stopped' : 'unknown' }; }
  try {
    const open = (await bundles(root)).filter(entry => !entry.ended);
    if (!open.length) return { writer: 'stopped' };
    return { writer: open.some(entry => Date.now() - entry.modified < writingWithin) ? 'writing' : 'unknown' };
  } catch { return { writer: 'unknown' }; }
}

/** Writes BB's recorded context and any captured request to a directory only this user can read. */
export async function exportSnapshot({ threadId, sessionId, context }: { threadId: string; sessionId: string | null; context: string }, home = homedir()): Promise<ExportResult> {
  const createdAt = new Date().toISOString();
  const path = join(threadPath('exports', threadId, home), createdAt.replace(/[:.]/g, '-'));
  await privateDirectory(path);
  const loaded = sessionId ? await load(threadId, sessionId, home) : missing('No provider session.');
  const contents: Record<string, string> = { 'context.json': context };
  if (loaded.kind === 'captured') {
    const { request, parts } = loaded.captured;
    contents['request.json'] = JSON.stringify(request, null, 2);
    contents['parts.json'] = JSON.stringify(parts.map(part => Object.fromEntries(Object.entries(part).filter(([key]) => key !== 'sections' && key !== 'excerpt'))), null, 2);
  }
  for (const [name, content] of Object.entries(contents)) await writePrivateFile(join(path, name), content);
  const files = [...Object.keys(contents), 'manifest.json'];
  // Written last, so a directory without a manifest is an unfinished export.
  await writePrivateFile(join(path, 'manifest.json'), JSON.stringify({ threadId, createdAt, files, request: loaded.kind === 'captured' ? 'included' : loaded.reason }, null, 2));
  return { path, files, hasRequest: loaded.kind === 'captured' };
}
export function purgeCodex(threadId: string, home = homedir()): Promise<{ purged: boolean }> {
  const root = tracePath(threadId, home);
  return inOrder(root, async () => {
    try {
      const entries = await bundles(root);
      if (entries.some(entry => !entry.ended)) return { purged: false };
      if (opened?.root === root) closeRequest();
      for (const entry of entries) {
        await refuseSymlinks(entry.path);
        await rm(entry.path, { recursive: true });
      }
      return { purged: true };
    } catch { return { purged: false }; }
  });
}
