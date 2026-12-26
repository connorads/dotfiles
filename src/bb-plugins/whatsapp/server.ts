import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { DRAFTS_CHANGED, GRANTS_CHANGED, rpcContract, THREAD_CHANGED } from "./contracts.ts";
import { HttpGatewayClient, type FetchLike } from "./src/gateway-client.ts";
import { describeError, WhatsAppService, type AgentToolError } from "./src/service.ts";
import {
  DEFAULT_GATEWAY_URL,
  DEFAULT_GATEWAY_URL_STRING,
  isLoopbackHttpUrl,
  parseLoopbackUrl,
  type LoopbackUrl,
  type Result,
} from "./src/types.ts";
import { KvGrantMetadataStore, SecretSettingTokenVault, vaultSettingSchema } from "./src/vault.ts";

interface PluginOptions {
  /** Serves wa-gateway in-process for tests. */
  readonly fetch?: FetchLike;
  readonly getAdminToken?: () => string | null;
  readonly now?: () => number;
  readonly sweepIntervalMs?: number;
}

const DEFAULT_ADMIN_TOKEN_PATH = join(homedir(), "Library", "Application Support", "wa-gateway", "admin.token");

function readDefaultAdminToken(): string | null {
  try {
    const raw = readFileSync(DEFAULT_ADMIN_TOKEN_PATH, "utf8").trim();
    return raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

const gatewayUrlSettingSchema = z.string().refine(
  (value) => value === "" || isLoopbackHttpUrl(value),
  { message: "Gateway URL must use http:// on 127.0.0.1, localhost, or [::1] without credentials." },
);

const pendingSubmissionSchema = z.object({
  whatsappPendingGrantId: z.string().min(1),
});

export function createPlugin(options: PluginOptions = {}) {
  return (bb: BbPluginApi) => load(bb, options);
}

export default createPlugin();

async function load(bb: BbPluginApi, options: PluginOptions) {
  const settings = bb.settings.define({
    gatewayUrl: {
      type: "string",
      label: "wa-gateway URL",
      description: "Loopback HTTP address for local wa-gateway (defaults to http://127.0.0.1:47829).",
      default: DEFAULT_GATEWAY_URL_STRING,
      experimental_schema: gatewayUrlSettingSchema,
    },
    vault: {
      type: "string",
      label: "WhatsApp grant tokens",
      description: "Managed by the WhatsApp plugin. Do not edit.",
      secret: true,
      experimental_schema: vaultSettingSchema,
    },
  });

  const initialSettings = await settings.get();
  let gatewayUrl: LoopbackUrl = resolveGatewayUrl(initialSettings.gatewayUrl);
  settings.onChange((next) => {
    gatewayUrl = resolveGatewayUrl(next.gatewayUrl);
  });

  let disposed = false;
  const live = <A extends unknown[]>(fn: (...args: A) => void) => (...args: A) => {
    if (!disposed) fn(...args);
  };
  const log = {
    info: live((message: string) => bb.log.info(message)),
    warn: live((message: string) => bb.log.warn(message)),
  };

  const gateway = new HttpGatewayClient({
    getBaseUrl: () => gatewayUrl,
    getAdminToken: options.getAdminToken ?? readDefaultAdminToken,
    fetch: options.fetch,
  });

  const vault = new SecretSettingTokenVault({
    read: async () => (await settings.get()).vault,
    write: async (raw) => {
      await settings.experimental_set({ vault: raw });
    },
  });

  const store = new KvGrantMetadataStore(bb.storage.kv);

  const service = await WhatsAppService.load({
    gateway,
    vault,
    store,
    log,
    now: options.now,
    sweepIntervalMs: options.sweepIntervalMs,
    onThreadChanged: live((threadId: string, claimedProjectId?: string | null) => {
      bb.realtime.publish(THREAD_CHANGED, {
        threadId,
        ...(claimedProjectId !== undefined ? { claimedProjectId } : {}),
      });
    }),
    onDraftsChanged: live((threadId: string) => {
      bb.realtime.publish(DRAFTS_CHANGED, { threadId });
    }),
    onGrantsChanged: live(() => {
      bb.realtime.publish(GRANTS_CHANGED, {});
    }),
  });

  bb.onDispose(() => {
    disposed = true;
    service.close();
  });

  // Automatically revoke a thread's WhatsApp grant when the thread is archived or deleted.
  bb.events.on("thread.archived", async ({ thread }) => {
    try {
      await service.revokeGrant({ threadId: thread.id });
    } catch (cause) {
      log.warn(`auto-revoke on thread.archived (${thread.id}) failed: ${describeError(cause)}`);
    }
  });
  bb.events.on("thread.deleted", async ({ thread }) => {
    try {
      await service.revokeGrant({ threadId: thread.id });
    } catch (cause) {
      log.warn(`auto-revoke on thread.deleted (${thread.id}) failed: ${describeError(cause)}`);
    }
  });

  // Atomic pending-grant handoff for new-thread composer submissions.
  // Claims automatically for any non-subthread (including executor or native BB submit)
  // while still honoring an explicit whatsappPendingGrantId if present.
  bb.experimental_hooks.on("message.dispatch", async (ctx) => {
    const isSubthread =
      ctx.thread.parentThreadId !== null ||
      ctx.parentThreadId !== null ||
      ctx.originPluginId === "workflows";
    if (isSubthread) {
      return { action: "proceed" };
    }

    const submission = ctx.experimental_submission;
    if (submission && submission.pluginId === bb.pluginId) {
      const parsed = pendingSubmissionSchema.safeParse(submission.data);
      if (parsed.success) {
        const claimed = await service.claimPendingGrant(parsed.data.whatsappPendingGrantId, ctx.thread.id, {
          isSubthread,
        });
        if (claimed) {
          return { action: "proceed" };
        }
      }
    }

    if (ctx.thread.status === "pending" && !service.hasLiveGrant(ctx.thread.id)) {
      await service.claimPendingGrantForProject(ctx.project?.id ?? null, ctx.thread.id, {
        isSubthread,
      });
    }
    return { action: "proceed" };
  });

  // Attach the WhatsApp skill and instructions only when this thread holds a live grant; tool calls fail closed server-side.
  bb.agents.configure((ctx) => service.configureForThread(ctx.thread.id));

  registerAgentTools(bb, service);

  // Human admin RPC plane for BB UI only. No mutating CLI commands are registered.
  bb.rpc.register(rpcContract, {
    gatewayHealth: () => service.gatewayHealth(),
    openWhatsAppApp: () => service.openWhatsAppApp(),
    unlockChats: () => service.unlockChats(),
    mintGrant: (input) => service.mintGrant(input),
    revokeGrant: (input) => service.revokeGrant(input),
    listAllGrants: () => service.listAllGrants(),
    revokeGrantById: (input) => service.revokeGrantById(input),
    threadState: ({ threadId }) => service.threadState(threadId),
    listDrafts: ({ threadId }) => service.listDrafts(threadId),
    saveDraft: (input) => service.saveDraft(input),
    openDraft: (input) => service.openDraft(input),
  });

  bb.log.info(`loaded WhatsApp plugin targeting ${gatewayUrl}`);
}

function registerAgentTools(bb: BbPluginApi, service: WhatsAppService): void {
  bb.agents.registerTool({
    name: "whatsapp_list_chats",
    description: "List the WhatsApp chats explicitly granted to this thread. Returns opaque chat handles (chat_1, ...) without phone numbers or JIDs.",
    presentation: {
      label: {
        pending: "Listing scoped WhatsApp chats",
        completed: "Listed scoped WhatsApp chats",
      },
    },
    parameters: z.object({}),
    async execute(_params, ctx) {
      return formatToolResult(await service.agentListChats(ctx.threadId, ctx.signal));
    },
  });

  bb.agents.registerTool({
    name: "whatsapp_read_messages",
    description: "Read recent messages from a scoped WhatsApp chat handle (e.g. chat_1) within the grant time window. Pass `after` (RFC3339 timestamp) for incremental polling. System and group events are excluded by default.",
    presentation: {
      label: {
        pending: "Reading WhatsApp messages",
        completed: "Read WhatsApp messages",
      },
    },
    parameters: z.object({
      chatHandle: z.string().min(1).describe("Opaque chat handle returned by whatsapp_list_chats (e.g. chat_1)."),
      limit: z.number().int().min(1).max(200).optional().describe("Maximum messages to return (default 50)."),
      includeSystem: z.boolean().optional().describe("Include system and group event rows (default false)."),
      after: z
        .string()
        .min(1)
        .optional()
        .describe("Optional RFC3339 ISO timestamp cursor; returns only messages strictly newer than this timestamp."),
    }),
    async execute(params, ctx) {
      return formatToolResult(
        await service.agentReadMessages(
          ctx.threadId,
          {
            chatHandle: params.chatHandle,
            limit: params.limit ?? 50,
            includeSystem: params.includeSystem ?? false,
            ...(params.after !== undefined ? { after: params.after } : {}),
          },
          ctx.signal,
        ),
      );
    },
  });

  bb.agents.registerTool({
    name: "whatsapp_search_messages",
    description: "Search messages across only the WhatsApp chats granted to this thread.",
    presentation: {
      label: {
        pending: "Searching WhatsApp messages",
        completed: "Searched WhatsApp messages",
      },
    },
    parameters: z.object({
      query: z.string().min(1).max(500).describe("Text query to match within scoped chats."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum matching messages to return (default 30)."),
      includeSystem: z.boolean().optional().describe("Include system and group event rows (default false)."),
    }),
    async execute(params, ctx) {
      return formatToolResult(
        await service.agentSearchMessages(
          ctx.threadId,
          {
            query: params.query,
            limit: params.limit ?? 30,
            includeSystem: params.includeSystem ?? false,
          },
          ctx.signal,
        ),
      );
    },
  });

  bb.agents.registerTool({
    name: "whatsapp_get_media",
    description: "Stage an attachment from a message in a scoped WhatsApp chat so it can be inspected locally. Requires media access on the grant.",
    presentation: {
      label: {
        pending: "Staging WhatsApp media",
        completed: "Staged WhatsApp media",
      },
    },
    parameters: z.object({
      chatHandle: z.string().min(1).describe("Opaque chat handle (e.g. chat_1)."),
      messageId: z.string().min(1).describe("Message id from whatsapp_read_messages or whatsapp_search_messages."),
    }),
    async execute(params, ctx) {
      return formatToolResult(
        await service.agentGetMedia(
          ctx.threadId,
          { chatHandle: params.chatHandle, messageId: params.messageId },
          ctx.signal,
        ),
      );
    },
  });

  bb.agents.registerTool({
    name: "whatsapp_transcribe_audio",
    description: "Transcribe a voice note or audio message in a scoped WhatsApp chat locally. Requires media access on the grant.",
    presentation: {
      label: {
        pending: "Transcribing WhatsApp voice note",
        completed: "Transcribed WhatsApp voice note",
      },
    },
    parameters: z.object({
      chatHandle: z.string().min(1).describe("Opaque chat handle (e.g. chat_1)."),
      messageId: z.string().min(1).describe("Audio message id."),
    }),
    async execute(params, ctx) {
      return formatToolResult(
        await service.agentTranscribeAudio(
          ctx.threadId,
          { chatHandle: params.chatHandle, messageId: params.messageId },
          ctx.signal,
        ),
      );
    },
  });

  bb.agents.registerTool({
    name: "whatsapp_draft_read",
    description: "Read the current saved draft and revision for a scoped WhatsApp chat before revising it. Available only on draft-only grants.",
    presentation: {
      label: {
        pending: "Reading WhatsApp draft",
        completed: "Read WhatsApp draft",
      },
    },
    parameters: z.object({
      chatHandle: z.string().min(1).describe("Opaque chat handle (e.g. chat_1)."),
    }),
    async execute(params, ctx) {
      return formatToolResult(
        await service.agentReadDraft(ctx.threadId, { chatHandle: params.chatHandle }, ctx.signal),
      );
    },
  });

  bb.agents.registerTool({
    name: "whatsapp_draft_write",
    description:
      'Create or update a human-reviewed WhatsApp draft for a scoped chat (never sends). Pass revision 0 when creating a new draft, or the latest revision from whatsapp_draft_read. After saving, emit ::whatsapp-draft{id="<draftId>"} on its own line.',
    presentation: {
      label: {
        pending: "Saving WhatsApp draft",
        completed: "Saved WhatsApp draft",
      },
    },
    parameters: z.object({
      chatHandle: z.string().min(1).describe("Opaque chat handle (e.g. chat_1)."),
      text: z.string().min(1).max(16000).describe("Draft message text for the user to review."),
      revision: z.number().int().nonnegative().describe("Expected current revision (0 when no draft exists yet)."),
    }),
    async execute(params, ctx) {
      return formatToolResult(
        await service.agentWriteDraft(
          ctx.threadId,
          { chatHandle: params.chatHandle, text: params.text, revision: params.revision },
          ctx.signal,
        ),
      );
    },
  });
}

function formatToolResult<T>(result: Result<T, AgentToolError>): {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
} {
  if (result.ok) {
    return {
      content: [{ type: "text", text: JSON.stringify(result.value) }],
    };
  }
  if (result.error.code === "conflict" && result.error.conflictDraft) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            error: result.error.message,
            code: result.error.code,
            draft: result.error.conflictDraft,
          }),
        },
      ],
    };
  }
  return {
    isError: true,
    content: [{ type: "text", text: result.error.message }],
  };
}

function resolveGatewayUrl(raw: string | undefined): LoopbackUrl {
  if (!raw || raw.trim() === "") return DEFAULT_GATEWAY_URL;
  const parsed = parseLoopbackUrl(raw);
  if (parsed.ok) return parsed.value;
  return DEFAULT_GATEWAY_URL;
}

export { describeError };
