import { z } from "zod";

export type Result<T, E> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

export function ok<T>(value: T): Result<T, never> {
  return { ok: true, value };
}

export function err<E>(error: E): Result<never, E> {
  return { ok: false, error };
}

export function mapResult<T, U, E>(result: Result<T, E>, fn: (value: T) => U): Result<U, E> {
  return result.ok ? ok(fn(result.value)) : result;
}

export function flatMapResult<T, U, E1, E2>(
  result: Result<T, E1>,
  fn: (value: T) => Result<U, E2>,
): Result<U, E1 | E2> {
  return result.ok ? fn(result.value) : result;
}

export function assertNever(value: never): never {
  throw new Error(`Unexpected value: ${String(value)}`);
}

// --- Branded domain primitives (parsed via Zod, zero casts) ---

export const GrantIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^gr_[A-Za-z0-9_-]+$/, "Invalid grant id")
  .brand<"GrantId">();
export type GrantId = z.infer<typeof GrantIdSchema>;

export const GrantTokenSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^wa_cap_[A-Za-z0-9._-]+$/, "Invalid grant token")
  .brand<"GrantToken">();
export type GrantToken = z.infer<typeof GrantTokenSchema>;

export const ChatHandleSchema = z
  .string()
  .regex(/^chat_[0-9]+$/, "Chat handle must match chat_<n>")
  .brand<"ChatHandle">();
export type ChatHandle = z.infer<typeof ChatHandleSchema>;

export const DraftIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^dr_[A-Za-z0-9_-]+$/, "Invalid draft id")
  .brand<"DraftId">();
export type DraftId = z.infer<typeof DraftIdSchema>;

export const LoopbackUrlSchema = z
  .string()
  .trim()
  .refine(isLoopbackHttpUrl, {
    message: "Gateway URL must use http:// on a loopback host (127.0.0.1, localhost, or [::1]) without credentials.",
  })
  .transform((value) => {
    const parsed = new URL(value);
    parsed.search = "";
    parsed.hash = "";
    const pathname = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${pathname}`;
  })
  .brand<"LoopbackUrl">();
export type LoopbackUrl = z.infer<typeof LoopbackUrlSchema>;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export function isLoopbackHttpUrl(raw: string): boolean {
  const parsed = URL.parse(raw.trim());
  if (!parsed) return false;
  if (parsed.protocol !== "http:") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;
  return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
}

export const DEFAULT_GATEWAY_URL_STRING = "http://127.0.0.1:47829";
export const DEFAULT_GATEWAY_URL: LoopbackUrl = LoopbackUrlSchema.parse(DEFAULT_GATEWAY_URL_STRING);

// --- Domain enums & schemas ---

export const GrantTierSchema = z.enum(["read-only", "draft-only"]);
export type GrantTier = z.infer<typeof GrantTierSchema>;

export const AdminChatKindSchema = z.enum(["dm", "group", "newsletter", "status"]);
export type AdminChatKind = z.infer<typeof AdminChatKindSchema>;

export const ScopedChatKindSchema = z.enum(["dm", "group"]);
export type ScopedChatKind = z.infer<typeof ScopedChatKindSchema>;

export const DraftModeSchema = z.enum(["dm_prefill", "group_picker"]);
export type DraftMode = z.infer<typeof DraftModeSchema>;

export const WindowDaysSchema = z.union([z.literal(7), z.literal(30), z.literal(90)]);
export type WindowDays = z.infer<typeof WindowDaysSchema>;

// Reject JIDs or raw phone strings on agent-facing sender handles as defense-in-depth.
const SafeSenderHandleSchema = z.string().refine(
  (value) => !value.includes("@") && !/^\+?\d{7,}$/.test(value),
  "Sender handle must be opaque and must not contain a JID or phone number",
);

export const GatewayHealthSchema = z.object({
  ok: z.boolean(),
  version: z.string(),
  backend: z.string(),
  whatsappDesktopRunning: z.boolean(),
});
export type GatewayHealth = z.infer<typeof GatewayHealthSchema>;

export const OpenAppResponseSchema = z.object({
  opened: z.literal(true),
});
export type OpenAppResponse = z.infer<typeof OpenAppResponseSchema>;

export const AdminChatSchema = z.object({
  jid: z.string().min(1),
  name: z.string(),
  kind: AdminChatKindSchema,
  lastMessageAt: z.string().nullable().default("").transform((v) => v ?? ""),
  messageCount: z.number().int().nonnegative(),
  unreadCount: z.number().int().nonnegative(),
  archived: z.boolean(),
  canDirectPrefill: z.boolean(),
});
export type AdminChat = z.infer<typeof AdminChatSchema>;

export const GrantedChatSchema = z.object({
  handle: ChatHandleSchema,
  name: z.string(),
  kind: ScopedChatKindSchema,
  canDirectPrefill: z.boolean(),
});
export type GrantedChat = z.infer<typeof GrantedChatSchema>;

export const MintedGrantResponseSchema = z.object({
  grantId: GrantIdSchema,
  token: GrantTokenSchema,
  tier: GrantTierSchema,
  allowMedia: z.boolean(),
  windowDays: z.number().int().positive(),
  expiresAt: z.string().min(1).nullable(),
  chats: z.array(GrantedChatSchema),
});
export type MintedGrantResponse = z.infer<typeof MintedGrantResponseSchema>;

export const AdminGrantSchema = z.object({
  grantId: GrantIdSchema,
  label: z.string().default(""),
  tier: GrantTierSchema,
  allowMedia: z.boolean(),
  windowDays: z.number().int().positive(),
  createdAt: z.string().nullable().optional(),
  expiresAt: z.string().min(1).nullable(),
  chats: z.array(GrantedChatSchema),
});
export type AdminGrant = z.infer<typeof AdminGrantSchema>;

export const GrantMetadataSchema = z.object({
  grantId: GrantIdSchema,
  tier: GrantTierSchema,
  allowMedia: z.boolean(),
  windowDays: z.number().int().positive(),
  expiresAt: z.string().min(1).nullable(),
  chats: z.array(GrantedChatSchema),
  label: z.string().optional(),
  createdAt: z.string().optional(),
});
export type GrantMetadata = z.infer<typeof GrantMetadataSchema>;

export const AgentChatSchema = z.object({
  handle: ChatHandleSchema,
  name: z.string(),
  kind: ScopedChatKindSchema,
  lastMessageAt: z.string().nullable().default("").transform((v) => v ?? ""),
  messageCount: z.number().int().nonnegative(),
  unreadCount: z.number().int().nonnegative(),
});
export type AgentChat = z.infer<typeof AgentChatSchema>;

export const AgentMessageSchema = z.object({
  id: z.string().min(1),
  chatHandle: ChatHandleSchema,
  fromMe: z.boolean(),
  senderHandle: SafeSenderHandleSchema,
  senderName: z.string(),
  timestamp: z.string(),
  text: z.string(),
  messageType: z.string(),
  hasMedia: z.boolean(),
  mediaKind: z.string(),
  mediaSize: z.number().int().nonnegative(),
});
export type AgentMessage = z.infer<typeof AgentMessageSchema>;

export const StagedMediaSchema = z.object({
  messageId: z.string().min(1),
  chatHandle: ChatHandleSchema,
  kind: z.enum(["image", "audio", "video", "document"]),
  stagedPath: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
});
export type StagedMedia = z.infer<typeof StagedMediaSchema>;

export const TranscriptionSchema = z.object({
  text: z.string(),
  engine: z.string(),
  cached: z.boolean(),
});
export type Transcription = z.infer<typeof TranscriptionSchema>;

export const DraftSchema = z.object({
  draftId: DraftIdSchema,
  chatHandle: ChatHandleSchema,
  chatName: z.string(),
  chatKind: ScopedChatKindSchema,
  mode: DraftModeSchema,
  text: z.string(),
  revision: z.number().int().nonnegative(),
  updatedAt: z.string(),
  requiresHumanSend: z.literal(true),
});
export type Draft = z.infer<typeof DraftSchema>;

export const OpenDraftResponseSchema = z.object({
  opened: z.literal(true),
  mode: DraftModeSchema,
});
export type OpenDraftResponse = z.infer<typeof OpenDraftResponseSchema>;

export function parseGrantId(raw: unknown): Result<GrantId, string> {
  const parsed = GrantIdSchema.safeParse(raw);
  return parsed.success ? ok(parsed.data) : err("Invalid grant id.");
}

export function parseChatHandle(raw: unknown): Result<ChatHandle, string> {
  const parsed = ChatHandleSchema.safeParse(raw);
  return parsed.success ? ok(parsed.data) : err("Chat handle must match chat_<number>.");
}

export function parseDraftId(raw: unknown): Result<DraftId, string> {
  const parsed = DraftIdSchema.safeParse(raw);
  return parsed.success ? ok(parsed.data) : err("Invalid draft id.");
}

export function parseLoopbackUrl(raw: unknown): Result<LoopbackUrl, string> {
  const parsed = LoopbackUrlSchema.safeParse(raw);
  if (parsed.success) return ok(parsed.data);
  const issue = parsed.error.issues[0];
  return err(issue ? issue.message : "Invalid loopback gateway URL.");
}

export function isExpired(expiresAtIso: string | null, nowMs: number): boolean {
  if (expiresAtIso === null) return false;
  const expiresMs = Date.parse(expiresAtIso);
  if (Number.isNaN(expiresMs)) return true;
  return expiresMs <= nowMs;
}
