import type { JsonValue } from "@get-bb/plugin-sdk";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { z } from "zod";

export const APPROVAL_RENDERER_ID = "executor-approval";
/** Executor's default MCP approval expiry is 15 minutes; use it as the fallback timeout. */
export const DEFAULT_APPROVAL_TIMEOUT_MS = 15 * 60_000;

export const inputFieldSchema = z.object({
  name: z.string().min(1),
  type: z.enum(["string", "number", "integer", "boolean"]),
  title: z.string().optional(),
  description: z.string().optional(),
  required: z.boolean(),
  enum: z.array(z.string()).optional(),
  default: z.union([z.string(), z.number(), z.boolean()]).optional(),
});
export type InputField = z.infer<typeof inputFieldSchema>;

const basePayloadFields = {
  connectionId: z.string(),
  connectionName: z.string(),
  appId: z.string(),
  appName: z.string(),
  tool: z.string(),
  accounts: z.array(z.string()).optional(),
  expiresAt: z.number().optional(),
};

export const approvalPayloadSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("approval"),
    onceOnly: z.boolean().optional(),
    ...basePayloadFields,
    message: z.string().optional(),
    arguments: z.record(z.string(), z.unknown()),
    truncated: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("input"),
    ...basePayloadFields,
    message: z.string(),
    fields: z.array(inputFieldSchema),
  }),
]);
export type ApprovalPayload =
  | {
      kind: "approval";
      connectionId: string;
      connectionName: string;
      appId: string;
      appName: string;
      tool: string;
      accounts?: string[];
      expiresAt?: number;
      message?: string;
      arguments: Record<string, JsonValue>;
      truncated?: boolean;
    }
  | {
      kind: "input";
      connectionId: string;
      connectionName: string;
      appId: string;
      appName: string;
      tool: string;
      accounts?: string[];
      expiresAt?: number;
      message: string;
      fields: InputField[];
    };

export const approvalResponseSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("allow-once") }),
  z.object({ action: z.literal("allow-thread"), scope: z.enum(["tool", "app"]).default("tool") }),
  z.object({ action: z.literal("always-allow"), scope: z.enum(["tool", "app"]) }),
  z.object({ action: z.literal("deny"), note: z.string().max(500).optional() }),
  z.object({
    action: z.literal("submit"),
    content: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  }),
  z.object({ action: z.literal("cancel") }),
]);
export type ApprovalResponse = z.infer<typeof approvalResponseSchema>;

export type ParsedPendingInteraction =
  | {
      kind: "approval";
      requestId: string;
      appId: string;
      tool: string;
      input: unknown;
      accounts: string[];
      message?: string;
      expiresAt?: number;
    }
  | {
      kind: "input";
      requestId: string;
      appId: string;
      tool: string;
      accounts: string[];
      message: string;
      fields: InputField[];
      expiresAt?: number;
    };

const MAX_STRING_CHARS = 1_200;
const MAX_ARRAY_ITEMS = 12;
const MAX_OBJECT_KEYS = 24;
const MAX_DEPTH = 4;
const MAX_PAYLOAD_BYTES = 16_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readLabel(entry: unknown): string | null {
  if (!isRecord(entry)) return null;
  for (const key of ["label", "email", "name", "id"] as const) {
    const val = entry[key];
    if (typeof val === "string" && val.trim().length > 0) return val.trim();
  }
  return null;
}

/** Extracts readable account labels from Executor's `accounts: { user?, app? }` map, preferring user accounts first. */
export function extractAccountLabels(accounts: unknown): string[] {
  if (!isRecord(accounts)) return [];
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const scope of ["user", "app"] as const) {
    const slots = accounts[scope];
    if (!isRecord(slots)) continue;
    for (const slot of Object.values(slots)) {
      const items = Array.isArray(slot) ? slot : [slot];
      for (const item of items) {
        const label = readLabel(item);
        if (label && !seen.has(label)) {
          seen.add(label);
          labels.push(label);
        }
      }
    }
  }
  return labels;
}

function parseFormFields(requestedSchema: unknown): InputField[] {
  if (!isRecord(requestedSchema) || !isRecord(requestedSchema["properties"])) return [];
  const requiredSet = new Set(
    Array.isArray(requestedSchema["required"])
      ? requestedSchema["required"].filter((r): r is string => typeof r === "string")
      : [],
  );
  const fields: InputField[] = [];
  for (const [name, raw] of Object.entries(requestedSchema["properties"])) {
    if (!isRecord(raw)) continue;
    const rawType = raw["type"];
    if (rawType !== "string" && rawType !== "number" && rawType !== "integer" && rawType !== "boolean") continue;
    const enumValues = Array.isArray(raw["enum"])
      ? raw["enum"].filter((v): v is string => typeof v === "string")
      : undefined;
    const def = raw["default"];
    const defaultValue = typeof def === "string" || typeof def === "number" || typeof def === "boolean" ? def : undefined;
    fields.push({
      name,
      type: rawType,
      ...(typeof raw["title"] === "string" && raw["title"].length > 0 ? { title: raw["title"] } : {}),
      ...(typeof raw["description"] === "string" && raw["description"].length > 0 ? { description: raw["description"] } : {}),
      required: requiredSet.has(name),
      ...(enumValues && enumValues.length > 0 ? { enum: enumValues } : {}),
      ...(defaultValue !== undefined ? { default: defaultValue } : {}),
    });
  }
  return fields;
}

function rawPayloadOf(result: CallToolResult): Record<string, unknown> | null {
  if (result.isError) return null;
  if (isRecord(result.structuredContent)) return result.structuredContent;
  for (const part of result.content) {
    if (part.type !== "text") continue;
    try {
      const parsed: unknown = JSON.parse(part.text);
      if (isRecord(parsed)) return parsed;
    } catch {
      continue;
    }
  }
  return null;
}

/** Parses an Executor `approval-required` or `input-required` MCP result; returns null for completed/other results. */
export function parsePendingInteraction(result: CallToolResult): ParsedPendingInteraction | null {
  const payload = rawPayloadOf(result);
  if (!payload) return null;
  const status = payload["status"];
  const requestId = payload["requestId"];
  if (typeof requestId !== "string" || requestId.length === 0) return null;
  const expiresAt = typeof payload["expiresAt"] === "number" ? payload["expiresAt"] : undefined;
  const elicitation = isRecord(payload["elicitation"]) ? payload["elicitation"] : undefined;
  const message = typeof elicitation?.["message"] === "string" ? elicitation["message"] : undefined;

  if (status === "approval-required") {
    const invocation = isRecord(payload["invocation"]) ? payload["invocation"] : null;
    if (!invocation) return null;
    const appId = invocation["app"];
    const tool = invocation["tool"];
    if (typeof appId !== "string" || typeof tool !== "string") return null;
    return {
      kind: "approval",
      requestId,
      appId,
      tool,
      input: invocation["input"],
      accounts: extractAccountLabels(invocation["accounts"]),
      ...(message ? { message } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    };
  }

  if (status === "input-required") {
    const toolInfo = isRecord(payload["tool"]) ? payload["tool"] : null;
    if (!toolInfo) return null;
    const appId = toolInfo["app"];
    const tool = toolInfo["tool"];
    if (typeof appId !== "string" || typeof tool !== "string") return null;
    return {
      kind: "input",
      requestId,
      appId,
      tool,
      accounts: extractAccountLabels(toolInfo["accounts"]),
      message: message ?? `Provide input for ${tool}`,
      fields: parseFormFields(elicitation?.["requestedSchema"]),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    };
  }

  return null;
}

function trimValue(value: unknown, depth: number, state: { truncated: boolean }): JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") {
    if (value.length <= MAX_STRING_CHARS) return value;
    state.truncated = true;
    return `${value.slice(0, MAX_STRING_CHARS)}… (${value.length} chars)`;
  }
  if (depth >= MAX_DEPTH) {
    state.truncated = true;
    return Array.isArray(value) ? `[${value.length} items]` : "{…}";
  }
  if (Array.isArray(value)) {
    const out: JsonValue[] = value.slice(0, MAX_ARRAY_ITEMS).map((item) => trimValue(item, depth + 1, state));
    if (value.length > MAX_ARRAY_ITEMS) {
      state.truncated = true;
      out.push(`… +${value.length - MAX_ARRAY_ITEMS} more`);
    }
    return out;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of entries.slice(0, MAX_OBJECT_KEYS)) {
      if (v !== undefined) out[k] = trimValue(v, depth + 1, state);
    }
    if (entries.length > MAX_OBJECT_KEYS) {
      state.truncated = true;
      out["…"] = `+${entries.length - MAX_OBJECT_KEYS} more keys`;
    }
    return out;
  }
  if (typeof value === "bigint" || typeof value === "symbol") return value.toString();
  return `[${typeof value}]`;
}

/** Bounds tool arguments so requestInput payloads stay well under BB's 64 KiB cap. */
export function boundApprovalArgs(input: unknown): { arguments: Record<string, JsonValue>; truncated: boolean } {
  const args: Record<string, unknown> = isRecord(input)
    ? input
    : input === undefined
      ? {}
      : { input };
  const state = { truncated: false };
  const trimmed = trimValue(args, 0, state) as Record<string, JsonValue>;
  if (Buffer.byteLength(JSON.stringify(trimmed), "utf8") <= MAX_PAYLOAD_BYTES) {
    return { arguments: trimmed, truncated: state.truncated };
  }
  const compact: Record<string, JsonValue> = {};
  let used = 2;
  for (const [key, val] of Object.entries(trimmed)) {
    const snippet = typeof val === "string"
      ? (val.length > 240 ? `${val.slice(0, 240)}…` : val)
      : JSON.stringify(val).slice(0, 240);
    const bytes = Buffer.byteLength(JSON.stringify({ [key]: snippet }), "utf8");
    if (used + bytes > MAX_PAYLOAD_BYTES) {
      compact["…"] = "remaining arguments omitted for display";
      break;
    }
    compact[key] = snippet;
    used += bytes;
  }
  return { arguments: compact, truncated: true };
}

export type InteractionMeta = { connectionId: string; connectionName: string; appName: string };

/** Everything a person needs to answer one paused Executor call, in the shape the approval card renders. */
export type InteractionPrompt = {
  kind: "approval" | "input";
  title: string;
  rendererId: typeof APPROVAL_RENDERER_ID;
  payload: ApprovalPayload;
  timeoutMs: number;
  pendingLabel: string;
  completedLabel: string;
};

export function interactionPromptFor(pending: ParsedPendingInteraction, meta: InteractionMeta, now = Date.now()): InteractionPrompt {
  const base = {
    connectionId: meta.connectionId,
    connectionName: meta.connectionName,
    appId: pending.appId,
    appName: meta.appName,
    tool: pending.tool,
    ...(pending.accounts.length > 0 ? { accounts: pending.accounts } : {}),
    ...(pending.expiresAt !== undefined ? { expiresAt: pending.expiresAt } : {}),
  };
  const payload: ApprovalPayload = pending.kind === "approval"
    ? (() => {
        const preview = boundApprovalArgs(pending.input);
        return {
          kind: "approval",
          ...base,
          ...(pending.message ? { message: pending.message } : {}),
          arguments: preview.arguments,
          ...(preview.truncated ? { truncated: true } : {}),
        };
      })()
    : { kind: "input", ...base, message: pending.message, fields: pending.fields };
  const remainingMs = pending.expiresAt !== undefined ? pending.expiresAt - now : DEFAULT_APPROVAL_TIMEOUT_MS;
  const name = `${meta.appName}/${pending.tool}`;
  return {
    kind: pending.kind,
    title: pending.kind === "approval"
      ? `Allow ${meta.appName} / ${pending.tool}?`
      : `Input needed for ${meta.appName} / ${pending.tool}`,
    rendererId: APPROVAL_RENDERER_ID,
    payload,
    timeoutMs: Math.max(1_000, Math.min(DEFAULT_APPROVAL_TIMEOUT_MS, remainingMs)),
    pendingLabel: pending.kind === "approval" ? `Waiting to approve ${name}` : `Waiting for input on ${name}`,
    completedLabel: `Reviewed ${name}`,
  };
}

export function describeApprovalSubmission(
  appName: string,
  tool: string,
  raw: unknown,
): { title: string; detail?: string } {
  const parsed = approvalResponseSchema.safeParse(raw);
  if (!parsed.success) return { title: `Reviewed ${appName} / ${tool}` };
  const v = parsed.data;
  if (v.action === "allow-once") return { title: `Allowed ${appName} / ${tool} once` };
  if (v.action === "allow-thread") {
    return {
      title: v.scope === "app"
        ? `Allowed ${appName} for this thread`
        : `Allowed ${appName} / ${tool} for this thread`,
    };
  }
  if (v.action === "always-allow") {
    return {
      title: v.scope === "app"
        ? `Always allowed all ${appName} tools`
        : `Always allowed ${appName} / ${tool}`,
    };
  }
  if (v.action === "submit") return { title: `Submitted input for ${appName} / ${tool}` };
  if (v.action === "cancel") return { title: `Cancelled ${appName} / ${tool}` };
  const note = v.note?.trim();
  return note ? { title: `Denied ${appName} / ${tool}`, detail: note } : { title: `Denied ${appName} / ${tool}` };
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
