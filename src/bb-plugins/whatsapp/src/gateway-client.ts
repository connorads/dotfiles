import { z } from "zod";
import {
  AdminChatSchema,
  AdminGrantSchema,
  AgentChatSchema,
  AgentMessageSchema,
  DraftSchema,
  GatewayHealthSchema,
  MintedGrantResponseSchema,
  OpenAppResponseSchema,
  OpenDraftResponseSchema,
  StagedMediaSchema,
  TranscriptionSchema,
  err,
  ok,
  type AdminChat,
  type AdminGrant,
  type AgentChat,
  type AgentMessage,
  type ChatHandle,
  type Draft,
  type DraftId,
  type GatewayHealth,
  type GrantId,
  type GrantTier,
  type GrantToken,
  type LoopbackUrl,
  type MintedGrantResponse,
  type OpenAppResponse,
  type OpenDraftResponse,
  type Result,
  type StagedMedia,
  type Transcription,
  type WindowDays,
} from "./types.ts";

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export type GatewayError =
  | { readonly kind: "offline"; readonly message: string }
  | { readonly kind: "touch_id_denied"; readonly message: string }
  | { readonly kind: "invalid_grant"; readonly message: string }
  | { readonly kind: "forbidden"; readonly message: string }
  | { readonly kind: "not_found"; readonly message: string }
  | { readonly kind: "conflict"; readonly message: string; readonly draft: Draft | null }
  | { readonly kind: "dataless_stub"; readonly message: string }
  | { readonly kind: "bad_request"; readonly message: string }
  | { readonly kind: "protocol_error"; readonly message: string }
  | { readonly kind: "http_error"; readonly status: number; readonly message: string };

export interface MintGrantRequest {
  readonly chatJids: readonly string[];
  readonly tier: GrantTier;
  readonly allowMedia: boolean;
  readonly windowDays: WindowDays;
  readonly ttlMinutes: number | null;
  readonly label?: string;
}

export interface AgentChatsResult {
  readonly chats: readonly AgentChat[];
  readonly whatsappDesktopRunning: boolean;
  readonly staleWarning?: string;
}

export interface AgentMessagesResult {
  readonly messages: readonly AgentMessage[];
  readonly whatsappDesktopRunning: boolean;
  readonly staleWarning?: string;
}

export interface GatewayPort {
  health(signal?: AbortSignal): Promise<Result<GatewayHealth, GatewayError>>;
  openWhatsAppApp(signal?: AbortSignal): Promise<Result<OpenAppResponse, GatewayError>>;
  listAdminChats(signal?: AbortSignal): Promise<Result<readonly AdminChat[], GatewayError>>;
  listAdminGrants(signal?: AbortSignal): Promise<Result<readonly AdminGrant[], GatewayError>>;
  mintGrant(request: MintGrantRequest, signal?: AbortSignal): Promise<Result<MintedGrantResponse, GatewayError>>;
  revokeGrant(grantId: GrantId, signal?: AbortSignal): Promise<Result<void, GatewayError>>;
  listAdminDrafts(grantId: GrantId, signal?: AbortSignal): Promise<Result<readonly Draft[], GatewayError>>;
  updateAdminDraft(
    grantId: GrantId,
    draftId: DraftId,
    input: { readonly text: string; readonly revision: number },
    signal?: AbortSignal,
  ): Promise<Result<Draft, GatewayError>>;
  openAdminDraft(grantId: GrantId, draftId: DraftId, signal?: AbortSignal): Promise<Result<OpenDraftResponse, GatewayError>>;

  listScopedChats(token: GrantToken, signal?: AbortSignal): Promise<Result<AgentChatsResult, GatewayError>>;
  readMessages(
    token: GrantToken,
    chatHandle: ChatHandle,
    options: { readonly limit: number; readonly includeSystem: boolean; readonly after?: string },
    signal?: AbortSignal,
  ): Promise<Result<AgentMessagesResult, GatewayError>>;
  searchMessages(
    token: GrantToken,
    options: { readonly query: string; readonly limit: number; readonly includeSystem: boolean },
    signal?: AbortSignal,
  ): Promise<Result<AgentMessagesResult, GatewayError>>;
  getMedia(
    token: GrantToken,
    chatHandle: ChatHandle,
    messageId: string,
    signal?: AbortSignal,
  ): Promise<Result<StagedMedia, GatewayError>>;
  transcribeAudio(
    token: GrantToken,
    chatHandle: ChatHandle,
    messageId: string,
    signal?: AbortSignal,
  ): Promise<Result<Transcription, GatewayError>>;
  readDraft(
    token: GrantToken,
    chatHandle: ChatHandle,
    signal?: AbortSignal,
  ): Promise<Result<Draft | null, GatewayError>>;
  writeDraft(
    token: GrantToken,
    chatHandle: ChatHandle,
    input: { readonly text: string; readonly revision: number },
    signal?: AbortSignal,
  ): Promise<Result<Draft, GatewayError>>;
}

const ErrorBodySchema = z.object({
  error: z.string(),
});

const ConflictBodySchema = z.object({
  error: z.string(),
  draft: DraftSchema.nullable(),
});

const AdminChatsEnvelopeSchema = z.object({ chats: z.array(AdminChatSchema) });
const AdminGrantsEnvelopeSchema = z.object({ grants: z.array(AdminGrantSchema) });
const AdminDraftsEnvelopeSchema = z.object({ drafts: z.array(DraftSchema) });
const DraftEnvelopeSchema = z.object({ draft: DraftSchema });
const NullableDraftEnvelopeSchema = z.object({ draft: DraftSchema.nullable() });
const AgentChatsEnvelopeSchema = z.object({
  chats: z.array(AgentChatSchema),
  whatsappDesktopRunning: z.boolean().optional(),
  staleWarning: z.string().optional(),
});
const AgentMessagesEnvelopeSchema = z.object({
  messages: z.array(AgentMessageSchema),
  whatsappDesktopRunning: z.boolean().optional(),
  staleWarning: z.string().optional(),
});

const DEFAULT_STALE_WARNING =
  "WhatsApp Desktop is not running on this Mac; messages may not include recent activity.";

const DEFAULT_TIMEOUT_MS = 30_000;
const TOUCH_ID_TIMEOUT_MS = 120_000;
const TRANSCRIBE_TIMEOUT_MS = 180_000;

export class HttpGatewayClient implements GatewayPort {
  readonly #getBaseUrl: () => LoopbackUrl;
  readonly #getAdminToken?: () => string | null;
  readonly #fetch: FetchLike;
  readonly #touchIdTimeoutMs: number;

  constructor(options: {
    readonly getBaseUrl: () => LoopbackUrl;
    readonly getAdminToken?: () => string | null;
    readonly fetch?: FetchLike;
    readonly touchIdTimeoutMs?: number;
  }) {
    this.#getBaseUrl = options.getBaseUrl;
    this.#getAdminToken = options.getAdminToken;
    this.#fetch = options.fetch ?? fetch;
    this.#touchIdTimeoutMs = options.touchIdTimeoutMs ?? TOUCH_ID_TIMEOUT_MS;
  }

  health(signal?: AbortSignal): Promise<Result<GatewayHealth, GatewayError>> {
    return this.#requestJson("GET", "/health", {
      schema: GatewayHealthSchema,
      timeoutMs: 5_000,
      signal,
    });
  }

  openWhatsAppApp(signal?: AbortSignal): Promise<Result<OpenAppResponse, GatewayError>> {
    return this.#requestJson("POST", "/admin/open-app", {
      schema: OpenAppResponseSchema,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      signal,
    });
  }

  async listAdminChats(signal?: AbortSignal): Promise<Result<readonly AdminChat[], GatewayError>> {
    const res = await this.#requestJson("GET", "/admin/chats", {
      schema: AdminChatsEnvelopeSchema,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      signal,
    });
    return res.ok ? ok(res.value.chats) : res;
  }

  async listAdminGrants(signal?: AbortSignal): Promise<Result<readonly AdminGrant[], GatewayError>> {
    const res = await this.#requestJson("GET", "/admin/grants", {
      schema: AdminGrantsEnvelopeSchema,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      signal,
    });
    return res.ok ? ok(res.value.grants) : res;
  }

  mintGrant(request: MintGrantRequest, signal?: AbortSignal): Promise<Result<MintedGrantResponse, GatewayError>> {
    return this.#requestJson("POST", "/admin/grants", {
      body: {
        chatJids: request.chatJids,
        tier: request.tier,
        allowMedia: request.allowMedia,
        windowDays: request.windowDays,
        ttlMinutes: request.ttlMinutes,
        ...(request.label !== undefined ? { label: request.label } : {}),
      },
      schema: MintedGrantResponseSchema,
      timeoutMs: this.#touchIdTimeoutMs,
      touchIdBoundary: true,
      signal,
    });
  }

  async revokeGrant(grantId: GrantId, signal?: AbortSignal): Promise<Result<void, GatewayError>> {
    const response = await this.#send("DELETE", `/admin/grants/${encodeURIComponent(grantId)}`, {
      timeoutMs: DEFAULT_TIMEOUT_MS,
      signal,
    });
    if (!response.ok) return response;
    if (response.value.status === 204 || response.value.status === 200 || response.value.status === 404) {
      return ok(undefined);
    }
    return this.#mapErrorResponse(response.value, false, false);
  }

  async listAdminDrafts(grantId: GrantId, signal?: AbortSignal): Promise<Result<readonly Draft[], GatewayError>> {
    const res = await this.#requestJson("GET", `/admin/grants/${encodeURIComponent(grantId)}/drafts`, {
      schema: AdminDraftsEnvelopeSchema,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      signal,
    });
    return res.ok ? ok(res.value.drafts) : res;
  }

  async updateAdminDraft(
    grantId: GrantId,
    draftId: DraftId,
    input: { readonly text: string; readonly revision: number },
    signal?: AbortSignal,
  ): Promise<Result<Draft, GatewayError>> {
    const res = await this.#requestJson(
      "PUT",
      `/admin/grants/${encodeURIComponent(grantId)}/drafts/${encodeURIComponent(draftId)}`,
      {
        body: { text: input.text, revision: input.revision },
        schema: DraftEnvelopeSchema,
        timeoutMs: DEFAULT_TIMEOUT_MS,
        expectDraftConflict: true,
        signal,
      },
    );
    return res.ok ? ok(res.value.draft) : res;
  }

  openAdminDraft(
    grantId: GrantId,
    draftId: DraftId,
    signal?: AbortSignal,
  ): Promise<Result<OpenDraftResponse, GatewayError>> {
    return this.#requestJson(
      "POST",
      `/admin/grants/${encodeURIComponent(grantId)}/drafts/${encodeURIComponent(draftId)}/open`,
      {
        schema: OpenDraftResponseSchema,
        timeoutMs: DEFAULT_TIMEOUT_MS,
        signal,
      },
    );
  }

  async listScopedChats(token: GrantToken, signal?: AbortSignal): Promise<Result<AgentChatsResult, GatewayError>> {
    const res = await this.#requestJson("GET", "/v1/chats", {
      token,
      schema: AgentChatsEnvelopeSchema,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      signal,
    });
    if (!res.ok) return res;
    const whatsappDesktopRunning = res.value.whatsappDesktopRunning ?? true;
    return ok({
      chats: res.value.chats,
      whatsappDesktopRunning,
      ...(!whatsappDesktopRunning ? { staleWarning: res.value.staleWarning ?? DEFAULT_STALE_WARNING } : {}),
    });
  }

  async readMessages(
    token: GrantToken,
    chatHandle: ChatHandle,
    options: { readonly limit: number; readonly includeSystem: boolean; readonly after?: string },
    signal?: AbortSignal,
  ): Promise<Result<AgentMessagesResult, GatewayError>> {
    const params = new URLSearchParams({
      limit: String(options.limit),
      includeSystem: String(options.includeSystem),
    });
    if (options.after !== undefined && options.after.trim() !== "") {
      params.set("after", options.after);
    }
    const res = await this.#requestJson(
      "GET",
      `/v1/chats/${encodeURIComponent(chatHandle)}/messages?${params.toString()}`,
      {
        token,
        schema: AgentMessagesEnvelopeSchema,
        timeoutMs: DEFAULT_TIMEOUT_MS,
        signal,
      },
    );
    if (!res.ok) return res;
    const whatsappDesktopRunning = res.value.whatsappDesktopRunning ?? true;
    return ok({
      messages: res.value.messages,
      whatsappDesktopRunning,
      ...(!whatsappDesktopRunning ? { staleWarning: res.value.staleWarning ?? DEFAULT_STALE_WARNING } : {}),
    });
  }

  async searchMessages(
    token: GrantToken,
    options: { readonly query: string; readonly limit: number; readonly includeSystem: boolean },
    signal?: AbortSignal,
  ): Promise<Result<AgentMessagesResult, GatewayError>> {
    const params = new URLSearchParams({
      q: options.query,
      limit: String(options.limit),
      includeSystem: String(options.includeSystem),
    });
    const res = await this.#requestJson("GET", `/v1/search?${params.toString()}`, {
      token,
      schema: AgentMessagesEnvelopeSchema,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      signal,
    });
    if (!res.ok) return res;
    const whatsappDesktopRunning = res.value.whatsappDesktopRunning ?? true;
    return ok({
      messages: res.value.messages,
      whatsappDesktopRunning,
      ...(!whatsappDesktopRunning ? { staleWarning: res.value.staleWarning ?? DEFAULT_STALE_WARNING } : {}),
    });
  }

  getMedia(
    token: GrantToken,
    chatHandle: ChatHandle,
    messageId: string,
    signal?: AbortSignal,
  ): Promise<Result<StagedMedia, GatewayError>> {
    return this.#requestJson(
      "GET",
      `/v1/chats/${encodeURIComponent(chatHandle)}/messages/${encodeURIComponent(messageId)}/media`,
      {
        token,
        schema: StagedMediaSchema,
        timeoutMs: DEFAULT_TIMEOUT_MS,
        expectDatalessConflict: true,
        signal,
      },
    );
  }

  transcribeAudio(
    token: GrantToken,
    chatHandle: ChatHandle,
    messageId: string,
    signal?: AbortSignal,
  ): Promise<Result<Transcription, GatewayError>> {
    return this.#requestJson(
      "POST",
      `/v1/chats/${encodeURIComponent(chatHandle)}/messages/${encodeURIComponent(messageId)}/transcribe`,
      {
        token,
        schema: TranscriptionSchema,
        timeoutMs: TRANSCRIBE_TIMEOUT_MS,
        expectDatalessConflict: true,
        signal,
      },
    );
  }

  async readDraft(
    token: GrantToken,
    chatHandle: ChatHandle,
    signal?: AbortSignal,
  ): Promise<Result<Draft | null, GatewayError>> {
    const res = await this.#requestJson("GET", `/v1/chats/${encodeURIComponent(chatHandle)}/draft`, {
      token,
      schema: NullableDraftEnvelopeSchema,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      signal,
    });
    return res.ok ? ok(res.value.draft) : res;
  }

  async writeDraft(
    token: GrantToken,
    chatHandle: ChatHandle,
    input: { readonly text: string; readonly revision: number },
    signal?: AbortSignal,
  ): Promise<Result<Draft, GatewayError>> {
    const res = await this.#requestJson("POST", `/v1/chats/${encodeURIComponent(chatHandle)}/draft`, {
      token,
      body: { text: input.text, revision: input.revision },
      schema: DraftEnvelopeSchema,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      expectDraftConflict: true,
      signal,
    });
    return res.ok ? ok(res.value.draft) : res;
  }

  async #requestJson<S extends z.ZodType>(
    method: "GET" | "POST" | "PUT",
    path: string,
    options: {
      readonly token?: GrantToken;
      readonly body?: unknown;
      readonly schema: S;
      readonly timeoutMs: number;
      readonly touchIdBoundary?: boolean;
      readonly expectDraftConflict?: boolean;
      readonly expectDatalessConflict?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<Result<z.output<S>, GatewayError>> {
    const sent = await this.#send(method, path, {
      token: options.token,
      body: options.body,
      timeoutMs: options.timeoutMs,
      touchIdBoundary: options.touchIdBoundary,
      signal: options.signal,
    });
    if (!sent.ok) return sent;
    const response = sent.value;
    if (!response.ok) {
      return this.#mapErrorResponse(
        response,
        options.touchIdBoundary === true,
        options.expectDraftConflict === true,
        options.expectDatalessConflict === true,
      );
    }

    const parsedJson = await readJson(response);
    if (!parsedJson.ok) {
      return err({ kind: "protocol_error", message: parsedJson.error });
    }
    const parsed = options.schema.safeParse(parsedJson.value);
    if (!parsed.success) {
      const detail = parsed.error.issues[0]?.message ?? "unexpected shape";
      return err({ kind: "protocol_error", message: `wa-gateway returned invalid payload: ${detail}` });
    }
    return ok(parsed.data);
  }

  async #send(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    options: {
      readonly token?: GrantToken;
      readonly body?: unknown;
      readonly timeoutMs: number;
      readonly touchIdBoundary?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<Result<Response, GatewayError>> {
    const url = `${this.#getBaseUrl()}${path}`;
    const headers: Record<string, string> = { accept: "application/json" };
    if (options.token !== undefined) {
      headers.authorization = `Bearer ${options.token}`;
    }
    if (path.startsWith("/admin/")) {
      const adminToken = this.#getAdminToken?.()?.trim();
      if (adminToken) {
        headers["x-wa-admin-token"] = adminToken;
      }
    }
    let serializedBody: string | undefined;
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      serializedBody = JSON.stringify(options.body);
    }

    const timeoutSignal = AbortSignal.timeout(options.timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

    try {
      const response = await this.#fetch(url, {
        method,
        headers,
        body: serializedBody,
        signal,
      });
      return ok(response);
    } catch (cause) {
      if (options.touchIdBoundary && timeoutSignal.aborted && !options.signal?.aborted) {
        return err({
          kind: "touch_id_denied",
          message: "Touch ID confirmation timed out. Try again.",
        });
      }
      const detail = cause instanceof Error ? cause.message : String(cause);
      return err({
        kind: "offline",
        message: `wa-gateway is unreachable at ${this.#getBaseUrl()}: ${detail}`,
      });
    }
  }

  async #mapErrorResponse(
    response: Response,
    touchIdBoundary: boolean,
    expectDraftConflict: boolean,
    expectDatalessConflict = false,
  ): Promise<Result<never, GatewayError>> {
    const json = await readJson(response);
    const raw = json.ok ? json.value : null;
    const errorMsg = extractErrorMessage(raw) ?? `wa-gateway returned HTTP ${response.status}`;

    if (response.status === 401) {
      return err({ kind: "invalid_grant", message: errorMsg });
    }
    if (response.status === 403) {
      if (touchIdBoundary) {
        return err({ kind: "touch_id_denied", message: errorMsg });
      }
      return err({ kind: "forbidden", message: errorMsg });
    }
    if (response.status === 404) {
      return err({ kind: "not_found", message: errorMsg });
    }
    if (response.status === 409) {
      if (expectDraftConflict) {
        const conflict = ConflictBodySchema.safeParse(raw);
        if (conflict.success) {
          return err({ kind: "conflict", message: conflict.data.error, draft: conflict.data.draft });
        }
      }
      if (expectDatalessConflict) {
        return err({ kind: "dataless_stub", message: errorMsg });
      }
    }
    if (response.status === 400) {
      return err({ kind: "bad_request", message: errorMsg });
    }
    return err({ kind: "http_error", status: response.status, message: errorMsg });
  }
}

async function readJson(response: Response): Promise<Result<unknown, string>> {
  try {
    const text = await response.text();
    if (text.trim() === "") return err("Empty response body from wa-gateway.");
    return ok(JSON.parse(text));
  } catch (cause) {
    return err(cause instanceof Error ? cause.message : String(cause));
  }
}

function extractErrorMessage(body: unknown): string | null {
  const parsed = ErrorBodySchema.safeParse(body);
  return parsed.success ? parsed.data.error : null;
}
