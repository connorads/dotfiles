import { viewSchema, viewKey, requestSchema } from "./src/apps.ts";
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { approvalPayloadSchema } from "./src/approval.ts";

export const connectionAppView = z.object({
  app: z.string(),
  account: z.string().nullable(),
  ok: z.boolean(),
  reason: z.string().nullable(),
  /** The app's account must sign in again in Executor. */
  needsReconnect: z.boolean().optional(),
  /** Executor's whole error, present when `reason` leaves some of it out. */
  details: z.string().optional(),
  /** Executor's ID for a broken app. */
  appId: z.string().optional(),
  /** The app's Accounts tab in Executor, present when reconnecting there fixes it. */
  accountsUrl: z.string().optional(),
});
export type ConnectionAppView = z.infer<typeof connectionAppView>;

export const connectionHealthState = z.enum(["unknown", "checking", "ok", "degraded", "reauth", "unreachable"]);
export type ConnectionHealthState = z.infer<typeof connectionHealthState>;

export const connectionHealthView = z.object({
  state: connectionHealthState,
  checkedAt: z.number().nullable(),
  message: z.string().nullable(),
  apps: z.array(connectionAppView),
  toolCount: z.number().nullable(),
});
export type ConnectionHealthView = z.infer<typeof connectionHealthView>;

export const connectionView = z.object({
  id: z.string(),
  name: z.string(),
  url: z.string(),
  host: z.string(),
  webUrl: z.string(),
  approvalMode: z.enum(["model", "browser"]),
  status: z.enum(["signed-in", "signed-out", "signing-in"]),
  isDefault: z.boolean(),
  health: connectionHealthView,
});
export type ConnectionView = z.infer<typeof connectionView>;

export const scopedChoiceView = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("connection"), id: z.string() }),
  z.object({ kind: z.literal("off") }),
]);
export type ScopedChoiceView = z.infer<typeof scopedChoiceView>;

export const projectView = z.object({
  id: z.string(),
  name: z.string(),
  choice: scopedChoiceView.nullable(),
});
export type ProjectView = z.infer<typeof projectView>;

export const ownerResolutionView = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("connection"), id: z.string() }),
  z.object({ kind: z.literal("off") }),
  z.object({ kind: z.literal("unset") }),
]);
export type OwnerResolutionView = z.infer<typeof ownerResolutionView>;

export const signInView = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("browser"),
    id: z.string(),
    url: z.string(),
    expiresAt: z.number(),
    redirectMode: z.enum(["loopback", "app-url"]).default("loopback"),
  }),
  z.object({
    kind: z.literal("device"),
    id: z.string(),
    userCode: z.string(),
    verificationUri: z.string(),
    verificationUriComplete: z.string().nullable(),
    expiresAt: z.number(),
  }),
]);
export type SignInView = z.infer<typeof signInView>;

export const alwaysGrantView = z.object({
  connectionId: z.string(),
  connectionName: z.string(),
  key: z.string(),
  scope: z.enum(["tool", "app"]),
  appId: z.string(),
  appName: z.string(),
  tool: z.string().nullable(),
  createdAt: z.number(),
});
export type AlwaysGrantView = z.infer<typeof alwaysGrantView>;

export const stateView = z.object({
  connections: z.array(connectionView),
  defaultChoice: scopedChoiceView.nullable(),
  projects: z.array(projectView),
  signIns: z.array(signInView),
  /** Last failure per connection, cleared by the next success. */
  errors: z.record(z.string(), z.string()),
  toolsReady: z.boolean(),
  grants: z.array(alwaysGrantView).default([]),
});
export type StateView = z.infer<typeof stateView>;

export const threadChoice = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("default") }),
  z.object({ kind: z.literal("connection"), id: z.string() }),
  z.object({ kind: z.literal("off") }),
]);

export const scriptToolName = z.enum(["search", "describe", "call", "execute"]);
export type ScriptToolName = z.infer<typeof scriptToolName>;

/** One paused Executor call, in the payload shape the `executor-approval` renderer draws. */
export const scriptInteraction = z.object({
  kind: z.enum(["approval", "input"]),
  title: z.string(),
  rendererId: z.string(),
  payload: approvalPayloadSchema,
  timeoutMs: z.number(),
});
export type ScriptInteraction = z.infer<typeof scriptInteraction>;

export const scriptCallDone = z.union([
  z.object({ status: z.literal("done"), ok: z.literal(true), value: z.unknown(), view: viewSchema.optional() }),
  z.object({ status: z.literal("done"), ok: z.literal(false), error: z.string() }),
]);
export type ScriptCallDone = z.infer<typeof scriptCallDone>;

/**
 * `running` means the call is still working after the hold window, kept under BB's
 * 75-second RPC timeout. Call `scriptCallWait` with the same `callId` to keep waiting.
 */
export const scriptCallOutcome = z.union([
  scriptCallDone,
  z.object({ status: z.literal("needs-input"), callId: z.string(), interaction: scriptInteraction }),
  z.object({ status: z.literal("running"), callId: z.string() }),
]);
export type ScriptCallOutcome = z.infer<typeof scriptCallOutcome>;

export const scriptCallDecision = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("approve"), scope: z.enum(["once", "session"]) }),
  z.object({ kind: z.literal("deny") }),
  z.object({ kind: z.literal("submit"), values: z.record(z.string(), z.unknown()) }),
  z.object({ kind: z.literal("cancel") }),
]);
export type ScriptCallDecision = z.infer<typeof scriptCallDecision>;

const id = z.object({ id: z.string() });

export const rpcContract = defineRpcContract({
  view: { input: viewKey, output: viewSchema.nullable() },
  appRequest: { input: requestSchema, output: z.json() },
  state: { input: z.null(), output: stateView },
  add: {
    input: z.object({ name: z.string().trim().min(1).max(60), url: z.string().max(2000) }),
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), id: z.string() }),
      z.object({ ok: z.literal(false), message: z.string() }),
    ]),
  },
  remove: { input: id, output: z.null() },
  setDefault: {
    input: z.union([id, z.object({ choice: scopedChoiceView })]),
    output: z.null(),
  },
  setProjectChoice: {
    input: z.object({ projectId: z.string(), choice: threadChoice }),
    output: z.null(),
  },
  signIn: {
    input: z.object({
      id: z.string(),
      method: z.enum(["browser", "device"]).default("browser"),
      browserOrigin: z.string().max(256).optional(),
    }),
    output: z.null(),
  },
  completeBrowserSignIn: {
    input: z.object({ id: z.string(), callbackUrl: z.string().max(8192) }),
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true) }),
      z.object({ ok: z.literal(false), message: z.string() }),
    ]),
  },
  cancelSignIn: { input: id, output: z.null() },
  signOut: { input: id, output: z.null() },
  check: { input: z.object({ id: z.string(), force: z.boolean().default(true) }), output: z.null() },
  checkAll: { input: z.object({ force: z.boolean().default(false) }), output: z.null() },
  threadChoice: { input: z.object({ threadId: z.string() }), output: threadChoice },
  threadOwner: { input: z.object({ threadId: z.string(), projectId: z.string().nullable().optional() }), output: ownerResolutionView.nullable() },
  setThreadChoice: { input: z.object({ threadId: z.string(), choice: threadChoice }), output: z.null() },
  revokeGrant: { input: z.object({ connectionId: z.string(), key: z.string() }), output: z.null() },
  /** Plugin callers only. Never blocks on a person: pauses return `needs-input` at once. */
  scriptCallStart: {
    input: z.object({
      threadId: z.string(),
      projectId: z.string().nullable(),
      toolName: scriptToolName,
      args: z.record(z.string(), z.unknown()),
    }),
    output: scriptCallOutcome,
  },
  /** Answers the `needs-input` the same plugin last received for `callId`. */
  scriptCallRespond: {
    input: z.object({ callId: z.string(), decision: scriptCallDecision }),
    output: scriptCallOutcome,
  },
  /** Keeps waiting on a `running` call, or returns its current `needs-input` again. */
  scriptCallWait: { input: z.object({ callId: z.string() }), output: scriptCallOutcome },
  scriptCallCancel: { input: z.object({ callId: z.string() }), output: z.object({ cancelled: z.boolean() }) },
});

/** Realtime event telling windows to refetch `state`. */
export const STATE_CHANGED = "state";
/** Realtime event naming the thread whose choice changed. */
export const THREAD_CHANGED = "thread";
