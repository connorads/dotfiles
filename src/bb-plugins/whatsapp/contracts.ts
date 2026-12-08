import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const gatewayHealthView = z.discriminatedUnion("online", [
  z.object({
    online: z.literal(true),
    version: z.string(),
    backend: z.string(),
  }),
  z.object({
    online: z.literal(false),
    error: z.string(),
  }),
]);
export type GatewayHealthView = z.infer<typeof gatewayHealthView>;

export const adminChatView = z.object({
  jid: z.string(),
  name: z.string(),
  kind: z.enum(["dm", "group", "newsletter", "status"]),
  lastMessageAt: z.string(),
  messageCount: z.number().int().nonnegative(),
  unreadCount: z.number().int().nonnegative(),
  archived: z.boolean(),
  canDirectPrefill: z.boolean(),
});
export type AdminChatView = z.infer<typeof adminChatView>;

export const grantedChatView = z.object({
  handle: z.string(),
  name: z.string(),
  kind: z.enum(["dm", "group"]),
  canDirectPrefill: z.boolean(),
});
export type GrantedChatView = z.infer<typeof grantedChatView>;

export const grantTierView = z.enum(["read-only", "draft-only"]);
export type GrantTierView = z.infer<typeof grantTierView>;

/** Non-secret grant summary sent to BB UI. Never includes the capability token. */
export const grantSummaryView = z.object({
  grantId: z.string(),
  tier: grantTierView,
  allowMedia: z.boolean(),
  windowDays: z.number().int().positive(),
  expiresAt: z.string(),
  chats: z.array(grantedChatView),
});
export type GrantSummaryView = z.infer<typeof grantSummaryView>;

export const threadStateView = z.object({
  grant: grantSummaryView.nullable(),
  gateway: gatewayHealthView,
});
export type ThreadStateView = z.infer<typeof threadStateView>;

export const draftView = z.object({
  draftId: z.string(),
  chatHandle: z.string(),
  chatName: z.string(),
  chatKind: z.enum(["dm", "group"]),
  mode: z.enum(["dm_prefill", "group_picker"]),
  text: z.string(),
  revision: z.number().int().nonnegative(),
  updatedAt: z.string(),
  requiresHumanSend: z.literal(true),
});
export type DraftView = z.infer<typeof draftView>;

export const gatewayErrorCodeView = z.enum(["offline", "touch_id_denied", "invalid_grant", "forbidden", "bad_request", "gateway_error"]);
export type GatewayErrorCodeView = z.infer<typeof gatewayErrorCodeView>;

export const unlockChatsResultView = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), chats: z.array(adminChatView) }),
  z.object({ ok: z.literal(false), code: gatewayErrorCodeView, error: z.string() }),
]);
export type UnlockChatsResultView = z.infer<typeof unlockChatsResultView>;

export const mintGrantInput = z.object({
  threadId: z.string().min(1).nullable(),
  chatJids: z.array(z.string().min(1)).min(1).max(50),
  tier: grantTierView,
  allowMedia: z.boolean(),
  windowDays: z.union([z.literal(7), z.literal(30), z.literal(90)]),
  ttlMinutes: z.number().int().min(5).max(480).default(60),
  label: z.string().max(120).optional(),
});
export type MintGrantInput = z.infer<typeof mintGrantInput>;

export const mintGrantResultView = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), grant: grantSummaryView }),
  z.object({ ok: z.literal(false), code: gatewayErrorCodeView, error: z.string() }),
]);
export type MintGrantResultView = z.infer<typeof mintGrantResultView>;

export const listDraftsResultView = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), drafts: z.array(draftView) }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);
export type ListDraftsResultView = z.infer<typeof listDraftsResultView>;

export const saveDraftResultView = z.union([
  z.object({ ok: z.literal(true), draft: draftView }),
  z.object({ ok: z.literal(false), conflict: z.literal(true), draft: draftView, error: z.string() }),
  z.object({ ok: z.literal(false), conflict: z.literal(false), error: z.string() }),
]);
export type SaveDraftResultView = z.infer<typeof saveDraftResultView>;

export const openDraftResultView = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), mode: z.enum(["dm_prefill", "group_picker"]) }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);
export type OpenDraftResultView = z.infer<typeof openDraftResultView>;

export const rpcContract = defineRpcContract({
  gatewayHealth: { input: z.null(), output: gatewayHealthView },
  unlockChats: { input: z.null(), output: unlockChatsResultView },
  mintGrant: { input: mintGrantInput, output: mintGrantResultView },
  revokeGrant: {
    input: z.object({
      threadId: z.string().min(1).nullable(),
      grantId: z.string().min(1).optional(),
    }),
    output: z.object({ revoked: z.boolean() }),
  },
  threadState: {
    input: z.object({ threadId: z.string().min(1) }),
    output: threadStateView,
  },
  listDrafts: {
    input: z.object({ threadId: z.string().min(1) }),
    output: listDraftsResultView,
  },
  saveDraft: {
    input: z.object({
      threadId: z.string().min(1),
      draftId: z.string().min(1),
      text: z.string().max(16000),
      revision: z.number().int().nonnegative(),
    }),
    output: saveDraftResultView,
  },
  openDraft: {
    input: z.object({
      threadId: z.string().min(1),
      draftId: z.string().min(1),
    }),
    output: openDraftResultView,
  },
});

/** Realtime event naming the thread whose grant changed. */
export const THREAD_CHANGED = "thread";
/** Realtime event naming the thread whose drafts changed. */
export const DRAFTS_CHANGED = "drafts";
