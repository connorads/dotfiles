import type { JsonValue } from '@get-bb/plugin-sdk';
import { z } from 'zod';

export const APPROVAL_RENDERER_ID = 'connector-approval';
export const APPROVAL_TIMEOUT_MS = 30 * 60_000;

export const approvalPayloadSchema = z.object({
  profile: z.string(),
  connector: z.string(),
  tool: z.string(),
  description: z.string().optional(),
  arguments: z.record(z.string(), z.unknown()),
  truncated: z.boolean().optional(),
});
export type ApprovalPayload = {
  profile: string;
  connector: string;
  tool: string;
  description?: string;
  arguments: Record<string, JsonValue>;
  truncated?: boolean;
};

export const approvalResponseSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('allow-once') }),
  z.object({ action: z.literal('allow-thread'), scope: z.enum(['tool', 'connector']).default('tool') }),
  z.object({ action: z.literal('always-allow'), scope: z.enum(['tool', 'connector']) }),
  z.object({ action: z.literal('deny'), note: z.string().max(500).optional() }),
]);
export type ApprovalResponse = z.infer<typeof approvalResponseSchema>;

const MAX_STRING_CHARS = 1_200;
const MAX_ARRAY_ITEMS = 12;
const MAX_OBJECT_KEYS = 24;
const MAX_DEPTH = 4;
const MAX_PAYLOAD_BYTES = 16_000;

function trimValue(value: unknown, depth: number, state: { truncated: boolean }): JsonValue {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') {
    if (value.length <= MAX_STRING_CHARS) return value;
    state.truncated = true;
    return `${value.slice(0, MAX_STRING_CHARS)}… (${value.length} chars)`;
  }
  if (depth >= MAX_DEPTH) {
    state.truncated = true;
    return Array.isArray(value) ? `[${value.length} items]` : '{…}';
  }
  if (Array.isArray(value)) {
    const out: JsonValue[] = value.slice(0, MAX_ARRAY_ITEMS).map(item => trimValue(item, depth + 1, state));
    if (value.length > MAX_ARRAY_ITEMS) {
      state.truncated = true;
      out.push(`… +${value.length - MAX_ARRAY_ITEMS} more`);
    }
    return out;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of entries.slice(0, MAX_OBJECT_KEYS)) {
      if (v !== undefined) out[k] = trimValue(v, depth + 1, state);
    }
    if (entries.length > MAX_OBJECT_KEYS) {
      state.truncated = true;
      out['…'] = `+${entries.length - MAX_OBJECT_KEYS} more keys`;
    }
    return out;
  }
  if (typeof value === 'bigint' || typeof value === 'symbol') return value.toString();
  return `[${typeof value}]`;
}

/** Bounds tool arguments so requestInput payloads stay well under BB's 64 KiB cap. */
export function boundApprovalArgs(args: Record<string, unknown>): { arguments: Record<string, JsonValue>; truncated: boolean } {
  const state = { truncated: false };
  const trimmed = trimValue(args, 0, state) as Record<string, JsonValue>;
  if (Buffer.byteLength(JSON.stringify(trimmed), 'utf8') <= MAX_PAYLOAD_BYTES) {
    return { arguments: trimmed, truncated: state.truncated };
  }
  const compact: Record<string, JsonValue> = {};
  let used = 2;
  for (const [key, val] of Object.entries(trimmed)) {
    const snippet = typeof val === 'string'
      ? (val.length > 240 ? `${val.slice(0, 240)}…` : val)
      : JSON.stringify(val).slice(0, 240);
    const bytes = Buffer.byteLength(JSON.stringify({ [key]: snippet }), 'utf8');
    if (used + bytes > MAX_PAYLOAD_BYTES) {
      compact['…'] = 'remaining arguments omitted for display';
      break;
    }
    compact[key] = snippet;
    used += bytes;
  }
  return { arguments: compact, truncated: true };
}

export function describeApprovalSubmission(connector: string, tool: string, raw: unknown): { title: string; detail?: string } {
  const parsed = approvalResponseSchema.safeParse(raw);
  if (!parsed.success) return { title: `Reviewed ${connector}/${tool}` };
  const v = parsed.data;
  if (v.action === 'allow-once') return { title: `Allowed ${connector}/${tool} once` };
  if (v.action === 'allow-thread') {
    return {
      title: v.scope === 'connector'
        ? `Allowed ${connector} for this thread`
        : `Allowed ${connector}/${tool} for this thread`,
    };
  }
  if (v.action === 'always-allow') {
    return {
      title: v.scope === 'connector'
        ? `Always allowed ${connector}`
        : `Always allowed ${connector}/${tool}`,
    };
  }
  const note = v.note?.trim();
  return note ? { title: `Denied ${connector}/${tool}`, detail: note } : { title: `Denied ${connector}/${tool}` };
}

/** Serialises pending approval prompts per thread so parallel write calls coalesce cleanly. */
export class ThreadApprovalQueue {
  readonly #tails = new Map<string, Promise<unknown>>();

  enqueue<T>(threadId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#tails.get(threadId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(task);
    const tail = run.then(() => undefined, () => undefined).finally(() => {
      if (this.#tails.get(threadId) === tail) this.#tails.delete(threadId);
    });
    this.#tails.set(threadId, tail);
    return run;
  }
}
