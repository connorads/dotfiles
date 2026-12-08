import type {
  ActiveGrantRowView,
  GatewayErrorCodeView,
  GatewayHealthView,
  GrantSummaryView,
  ListAllGrantsResultView,
  ListDraftsResultView,
  MintGrantInput,
  MintGrantResultView,
  OpenDraftResultView,
  OpenWhatsAppAppResultView,
  SaveDraftResultView,
  ThreadStateView,
  UnlockChatsResultView,
} from "../contracts.ts";
import {
  assertNever,
  err,
  isExpired,
  ok,
  parseChatHandle,
  parseDraftId,
  parseGrantId,
  type ChatHandle,
  type Draft,
  type GrantId,
  type GrantMetadata,
  type GrantToken,
  type Result,
  type StagedMedia,
  type Transcription,
} from "./types.ts";
import type { AgentChatsResult, AgentMessagesResult, GatewayError, GatewayPort } from "./gateway-client.ts";
import {
  DEFAULT_PENDING_BUCKET,
  pendingBucketFor,
  projectIdFromBucket,
  type GrantMetadataStorePort,
  type TokenVaultPort,
} from "./vault.ts";

export const READ_TOOLS: readonly string[] = [
  "whatsapp_list_chats",
  "whatsapp_read_messages",
  "whatsapp_search_messages",
];

export const MEDIA_TOOLS: readonly string[] = [
  "whatsapp_get_media",
  "whatsapp_transcribe_audio",
];

export const DRAFT_TOOLS: readonly string[] = [
  "whatsapp_draft_read",
  "whatsapp_draft_write",
];

export const ALL_TOOL_NAMES: readonly string[] = [
  ...READ_TOOLS,
  ...MEDIA_TOOLS,
  ...DRAFT_TOOLS,
];

export interface AgentSessionSelection {
  readonly tools: string[];
  readonly skills: string[];
  readonly instructions: string;
}

export interface AgentToolError {
  readonly code: "no_grant" | "expired" | "tier_denied" | "media_denied" | "out_of_scope" | "invalid_input" | "conflict" | "gateway_error";
  readonly message: string;
  readonly conflictDraft?: Draft;
}

export interface ServiceLogger {
  info(message: string): void;
  warn(message: string): void;
}

export interface WhatsAppServiceDeps {
  readonly gateway: GatewayPort;
  readonly vault: TokenVaultPort;
  readonly store: GrantMetadataStorePort;
  readonly log: ServiceLogger;
  readonly now?: () => number;
  readonly sweepIntervalMs?: number;
  readonly onThreadChanged?: (threadId: string, claimedProjectId?: string | null) => void;
  readonly onDraftsChanged?: (threadId: string) => void;
  readonly onGrantsChanged?: () => void;
}

const DEFAULT_SWEEP_INTERVAL_MS = 30_000;

export class WhatsAppService {
  readonly #gateway: GatewayPort;
  readonly #vault: TokenVaultPort;
  readonly #store: GrantMetadataStorePort;
  readonly #log: ServiceLogger;
  readonly #now: () => number;
  readonly #onThreadChanged: (threadId: string, claimedProjectId?: string | null) => void;
  readonly #onDraftsChanged: (threadId: string) => void;
  readonly #onGrantsChanged: () => void;

  readonly #threadGrants = new Map<string, GrantMetadata>();
  readonly #pendingByBucket = new Map<string, GrantMetadata>();
  #sweepTimer: ReturnType<typeof setInterval> | null = null;
  #closed = false;

  private constructor(deps: WhatsAppServiceDeps) {
    this.#gateway = deps.gateway;
    this.#vault = deps.vault;
    this.#store = deps.store;
    this.#log = deps.log;
    this.#now = deps.now ?? Date.now;
    this.#onThreadChanged = deps.onThreadChanged ?? (() => undefined);
    this.#onDraftsChanged = deps.onDraftsChanged ?? (() => undefined);
    this.#onGrantsChanged = deps.onGrantsChanged ?? (() => undefined);
  }

  static async load(deps: WhatsAppServiceDeps): Promise<WhatsAppService> {
    const service = new WhatsAppService(deps);
    const loaded = await deps.store.loadAll();
    for (const [threadId, meta] of loaded.threads) {
      service.#threadGrants.set(threadId, meta);
    }
    for (const [bucket, meta] of loaded.pendingByBucket) {
      service.#pendingByBucket.set(bucket, meta);
    }
    await service.sweepExpired();

    const intervalMs = deps.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
    if (intervalMs > 0) {
      service.#sweepTimer = setInterval(() => {
        if (!service.#closed) {
          void service.sweepExpired().catch((cause: unknown) => {
            service.#log.warn(`expiry sweep failed: ${describeError(cause)}`);
          });
        }
      }, intervalMs);
      service.#sweepTimer.unref?.();
    }
    return service;
  }

  close(): void {
    this.#closed = true;
    if (this.#sweepTimer !== null) {
      clearInterval(this.#sweepTimer);
      this.#sweepTimer = null;
    }
  }

  /**
   * Synchronous selection for `bb.agents.configure`.
   * Always exposes `ALL_TOOL_NAMES` because Codex and ACP providers lock their
   * start-time MCP tool list for the life of a session; every tool enforces the
   * thread's grant, tier, allowMedia, and scoped chatHandle server-side on each
   * call so mid-thread Alt+M grants work on the very next turn.
   * Strict monotonic attenuation: grants are bound ONLY to explicit threadIds and
   * NEVER inherited by subthreads, forks, or workflow workers.
   */
  configureForThread(threadId: string): AgentSessionSelection {
    const grant = this.#liveGrantForThread(threadId);
    if (!grant) {
      return { tools: [...ALL_TOOL_NAMES], skills: [], instructions: "" };
    }
    return {
      tools: [...ALL_TOOL_NAMES],
      skills: ["whatsapp"],
      instructions: buildAgentInstructions(grant),
    };
  }

  hasLiveGrant(threadId: string): boolean {
    return this.#liveGrantForThread(threadId) !== null;
  }

  /**
   * Atomic handoff called from the `message.dispatch` hook when a submission
   * carries an explicit `whatsappPendingGrantId`.
   * Refuses subthreads (monotonic attenuation: subthreads always start Off).
   */
  async claimPendingGrant(
    rawGrantId: unknown,
    threadId: string,
    options: { readonly isSubthread: boolean },
  ): Promise<boolean> {
    if (options.isSubthread) {
      this.#log.warn(`refused pending WhatsApp grant claim on subthread ${threadId}`);
      return false;
    }
    const parsedId = parseGrantId(rawGrantId);
    if (!parsedId.ok) return false;

    const found = this.#findPendingByGrantId(parsedId.value);
    if (!found) return false;

    return this.#bindPendingToThread(found.bucket, found.grant, threadId);
  }

  /**
   * Automatic new-thread handoff called from `message.dispatch` for any non-subthread
   * without an existing grant, regardless of which plugin submitted the composer.
   * Claims the pending grant for `projectId` (or the default bucket when minted with
   * no project), and clears it immediately so the next new thread starts Off.
   */
  async claimPendingGrantForProject(
    projectId: string | null | undefined,
    threadId: string,
    options: { readonly isSubthread: boolean },
  ): Promise<boolean> {
    if (options.isSubthread) {
      this.#log.warn(`refused pending WhatsApp grant claim on subthread ${threadId}`);
      return false;
    }
    if (this.#liveGrantForThread(threadId) !== null) {
      return false;
    }

    const projectBucket = pendingBucketFor(projectId);
    let bucket = projectBucket;
    let pending = this.#pendingByBucket.get(projectBucket);
    if (!pending && projectBucket !== DEFAULT_PENDING_BUCKET) {
      bucket = DEFAULT_PENDING_BUCKET;
      pending = this.#pendingByBucket.get(DEFAULT_PENDING_BUCKET);
    }
    if (!pending) return false;

    return this.#bindPendingToThread(bucket, pending, threadId);
  }

  async #bindPendingToThread(bucket: string, pending: GrantMetadata, threadId: string): Promise<boolean> {
    if (isExpired(pending.expiresAt, this.#now())) {
      await this.#removePendingBucket(bucket, pending.grantId);
      return false;
    }

    const token = await this.#vault.get(pending.grantId);
    if (!token) {
      await this.#removePendingBucket(bucket, pending.grantId);
      return false;
    }

    const existing = this.#threadGrants.get(threadId);
    if (existing && existing.grantId !== pending.grantId) {
      await this.#revokeGrantInternal(existing.grantId);
    }

    this.#pendingByBucket.delete(bucket);
    this.#threadGrants.set(threadId, pending);
    await this.#store.deletePending(bucket);
    await this.#store.setThread(threadId, pending);
    this.#onThreadChanged(threadId, projectIdFromBucket(bucket));
    this.#onGrantsChanged();
    return true;
  }

  async sweepExpired(): Promise<number> {
    const now = this.#now();
    const expiredThreads: Array<{ readonly threadId: string; readonly grantId: GrantId }> = [];
    for (const [threadId, grant] of this.#threadGrants) {
      if (isExpired(grant.expiresAt, now)) {
        expiredThreads.push({ threadId, grantId: grant.grantId });
      }
    }

    const expiredPending: Array<{ readonly bucket: string; readonly grantId: GrantId }> = [];
    for (const [bucket, grant] of this.#pendingByBucket) {
      if (isExpired(grant.expiresAt, now)) {
        expiredPending.push({ bucket, grantId: grant.grantId });
      }
    }

    for (const item of expiredThreads) {
      this.#threadGrants.delete(item.threadId);
      await this.#store.deleteThread(item.threadId);
      await this.#vault.delete(item.grantId);
      this.#onThreadChanged(item.threadId);
    }

    for (const item of expiredPending) {
      this.#pendingByBucket.delete(item.bucket);
      await this.#store.deletePending(item.bucket);
      await this.#vault.delete(item.grantId);
    }

    const liveIds = new Set<string>();
    for (const grant of this.#threadGrants.values()) liveIds.add(grant.grantId);
    for (const grant of this.#pendingByBucket.values()) liveIds.add(grant.grantId);
    await this.#vault.pruneKeeping(liveIds);

    const total = expiredThreads.length + expiredPending.length;
    if (total > 0) {
      this.#onGrantsChanged();
    }
    return total;
  }

  // --- Human Admin RPC Plane (BB UI only, never exposed as agent tools) ---

  async gatewayHealth(signal?: AbortSignal): Promise<GatewayHealthView> {
    const res = await this.#gateway.health(signal);
    if (!res.ok) {
      return { online: false, error: res.error.message };
    }
    if (!res.value.ok) {
      return { online: false, error: "wa-gateway reported unhealthy status." };
    }
    return {
      online: true,
      version: res.value.version,
      backend: res.value.backend,
      whatsappDesktopRunning: res.value.whatsappDesktopRunning,
    };
  }

  async openWhatsAppApp(signal?: AbortSignal): Promise<OpenWhatsAppAppResultView> {
    const res = await this.#gateway.openWhatsAppApp(signal);
    if (!res.ok) {
      return { ok: false, error: res.error.message };
    }
    return { ok: true, opened: res.value.opened };
  }

  async threadState(threadId: string, signal?: AbortSignal): Promise<ThreadStateView> {
    const grant = await this.#liveGrantWithCleanup(threadId);
    const gateway = await this.gatewayHealth(signal);
    return {
      grant: grant ? toGrantSummary(grant) : null,
      gateway,
    };
  }

  async unlockChats(signal?: AbortSignal): Promise<UnlockChatsResultView> {
    const res = await this.#gateway.listAdminChats(signal);
    if (!res.ok) {
      return {
        ok: false,
        code: toErrorCode(res.error),
        error: res.error.message,
      };
    }
    return {
      ok: true,
      chats: res.value.map((chat) => ({
        jid: chat.jid,
        name: chat.name,
        kind: chat.kind,
        lastMessageAt: chat.lastMessageAt,
        messageCount: chat.messageCount,
        unreadCount: chat.unreadCount,
        archived: chat.archived,
        canDirectPrefill: chat.canDirectPrefill,
      })),
    };
  }

  async mintGrant(input: MintGrantInput, signal?: AbortSignal): Promise<MintGrantResultView> {
    const ttlMinutes = input.ttlMinutes === 0 ? null : input.ttlMinutes;
    const label =
      input.label ??
      (input.threadId
        ? `bb:${input.threadId}`
        : input.projectId
          ? `bb:new-thread:${input.projectId}`
          : "bb:new-thread");

    const minted = await this.#gateway.mintGrant(
      {
        chatJids: input.chatJids,
        tier: input.tier,
        allowMedia: input.allowMedia,
        windowDays: input.windowDays,
        ttlMinutes,
        label,
      },
      signal,
    );
    if (!minted.ok) {
      return {
        ok: false,
        code: toErrorCode(minted.error),
        error: minted.error.message,
      };
    }

    const metadata: GrantMetadata = {
      grantId: minted.value.grantId,
      tier: minted.value.tier,
      allowMedia: minted.value.allowMedia,
      windowDays: minted.value.windowDays,
      expiresAt: minted.value.expiresAt,
      chats: minted.value.chats,
      label,
      createdAt: new Date(this.#now()).toISOString(),
    };

    // Store capability token ONLY in the secret vault.
    await this.#vault.set(minted.value.grantId, minted.value.token);

    if (input.threadId !== null) {
      const previous = this.#threadGrants.get(input.threadId);
      if (previous && previous.grantId !== metadata.grantId) {
        await this.#revokeGrantInternal(previous.grantId);
      }
      this.#threadGrants.set(input.threadId, metadata);
      await this.#store.setThread(input.threadId, metadata);
      this.#onThreadChanged(input.threadId);
    } else {
      const bucket = pendingBucketFor(input.projectId);
      const previous = this.#pendingByBucket.get(bucket);
      if (previous && previous.grantId !== metadata.grantId) {
        await this.#revokeGrantInternal(previous.grantId);
      }
      this.#pendingByBucket.set(bucket, metadata);
      await this.#store.setPending(bucket, metadata);
    }

    this.#onGrantsChanged();
    return { ok: true, grant: toGrantSummary(metadata) };
  }

  async revokeGrant(
    input: { readonly threadId: string | null; readonly projectId?: string | null; readonly grantId?: string },
    signal?: AbortSignal,
  ): Promise<{ readonly revoked: boolean }> {
    if (input.threadId !== null) {
      const existing = this.#threadGrants.get(input.threadId);
      if (!existing) return { revoked: false };
      this.#threadGrants.delete(input.threadId);
      await this.#store.deleteThread(input.threadId);
      await this.#revokeGrantInternal(existing.grantId, signal);
      this.#onThreadChanged(input.threadId);
      this.#onDraftsChanged(input.threadId);
      this.#onGrantsChanged();
      return { revoked: true };
    }

    let match: { readonly bucket: string; readonly grant: GrantMetadata } | null = null;
    if (input.grantId) {
      const parsedId = parseGrantId(input.grantId);
      if (parsedId.ok) {
        match = this.#findPendingByGrantId(parsedId.value);
      }
    }
    if (!match && input.projectId !== undefined) {
      const bucket = pendingBucketFor(input.projectId);
      const pending = this.#pendingByBucket.get(bucket);
      if (pending) {
        match = { bucket, grant: pending };
      }
    }
    if (!match) return { revoked: false };

    this.#pendingByBucket.delete(match.bucket);
    await this.#store.deletePending(match.bucket);
    await this.#revokeGrantInternal(match.grant.grantId, signal);
    this.#onGrantsChanged();
    return { revoked: true };
  }

  async listAllGrants(signal?: AbortSignal): Promise<ListAllGrantsResultView> {
    await this.sweepExpired();
    const gateway = await this.gatewayHealth(signal);

    const threadByGrantId = new Map<string, string>();
    for (const [threadId, grant] of this.#threadGrants) {
      threadByGrantId.set(grant.grantId, threadId);
    }

    const pendingByGrantId = new Map<string, string | null>();
    for (const [bucket, grant] of this.#pendingByBucket) {
      pendingByGrantId.set(grant.grantId, projectIdFromBucket(bucket));
    }

    if (gateway.online) {
      const adminRes = await this.#gateway.listAdminGrants(signal);
      if (adminRes.ok) {
        const now = this.#now();
        const rows: ActiveGrantRowView[] = [];
        for (const item of adminRes.value) {
          if (isExpired(item.expiresAt, now)) continue;
          const threadId = threadByGrantId.get(item.grantId) ?? null;
          const isPending = pendingByGrantId.has(item.grantId);
          const projectId = isPending ? (pendingByGrantId.get(item.grantId) ?? null) : null;
          rows.push({
            grantId: item.grantId,
            threadId,
            projectId,
            pending: isPending,
            label: item.label,
            tier: item.tier,
            allowMedia: item.allowMedia,
            windowDays: item.windowDays,
            createdAt: item.createdAt ?? null,
            expiresAt: item.expiresAt,
            chats: item.chats.map((chat) => ({
              handle: chat.handle,
              name: chat.name,
              kind: chat.kind,
              canDirectPrefill: chat.canDirectPrefill,
            })),
          });
        }
        return { grants: rows, gateway, gatewayError: null };
      }
      return {
        grants: this.#localActiveGrantRows(),
        gateway,
        gatewayError: adminRes.error.message,
      };
    }

    return {
      grants: this.#localActiveGrantRows(),
      gateway,
      gatewayError: gateway.error,
    };
  }

  async revokeGrantById(
    input: { readonly grantId: string; readonly threadId?: string | null },
    signal?: AbortSignal,
  ): Promise<{ readonly revoked: boolean }> {
    const parsedId = parseGrantId(input.grantId);
    if (!parsedId.ok) return { revoked: false };
    const grantId = parsedId.value;

    let affectedThreadId: string | null = null;
    if (input.threadId) {
      const existing = this.#threadGrants.get(input.threadId);
      if (existing && existing.grantId === grantId) {
        affectedThreadId = input.threadId;
      }
    }
    if (!affectedThreadId) {
      for (const [threadId, grant] of this.#threadGrants) {
        if (grant.grantId === grantId) {
          affectedThreadId = threadId;
          break;
        }
      }
    }

    let localRemoved = false;
    if (affectedThreadId !== null) {
      this.#threadGrants.delete(affectedThreadId);
      await this.#store.deleteThread(affectedThreadId);
      localRemoved = true;
    }

    const pendingMatch = this.#findPendingByGrantId(grantId);
    if (pendingMatch) {
      this.#pendingByBucket.delete(pendingMatch.bucket);
      await this.#store.deletePending(pendingMatch.bucket);
      localRemoved = true;
    }

    await this.#vault.delete(grantId);
    const gwRes = await this.#gateway.revokeGrant(grantId, signal);
    if (!gwRes.ok) {
      this.#log.warn(`wa-gateway revoke ${grantId}: ${gwRes.error.message}`);
    }

    if (affectedThreadId !== null) {
      this.#onThreadChanged(affectedThreadId);
      this.#onDraftsChanged(affectedThreadId);
    }
    if (localRemoved || gwRes.ok) {
      this.#onGrantsChanged();
    }
    return { revoked: localRemoved || gwRes.ok };
  }

  async listDrafts(threadId: string, signal?: AbortSignal): Promise<ListDraftsResultView> {
    const grant = await this.#liveGrantWithCleanup(threadId);
    if (!grant) {
      return { ok: true, drafts: [] };
    }
    const res = await this.#gateway.listAdminDrafts(grant.grantId, signal);
    if (!res.ok) {
      if (res.error.kind === "invalid_grant" || res.error.kind === "not_found") {
        await this.#clearStaleThreadGrant(threadId, grant.grantId);
        return { ok: true, drafts: [] };
      }
      return { ok: false, error: res.error.message };
    }
    return { ok: true, drafts: res.value.map(toDraftView) };
  }

  async saveDraft(
    input: { readonly threadId: string; readonly draftId: string; readonly text: string; readonly revision: number },
    signal?: AbortSignal,
  ): Promise<SaveDraftResultView> {
    const grant = await this.#liveGrantWithCleanup(input.threadId);
    if (!grant) {
      return { ok: false, conflict: false, error: "WhatsApp access is off or expired for this thread." };
    }
    const parsedDraftId = parseDraftId(input.draftId);
    if (!parsedDraftId.ok) {
      return { ok: false, conflict: false, error: parsedDraftId.error };
    }
    const res = await this.#gateway.updateAdminDraft(
      grant.grantId,
      parsedDraftId.value,
      { text: input.text, revision: input.revision },
      signal,
    );
    if (!res.ok) {
      if (res.error.kind === "conflict" && res.error.draft !== null) {
        return {
          ok: false,
          conflict: true,
          draft: toDraftView(res.error.draft),
          error: res.error.message,
        };
      }
      if (res.error.kind === "invalid_grant" || (res.error.kind === "not_found" && res.error.message.includes("grant not found"))) {
        await this.#clearStaleThreadGrant(input.threadId, grant.grantId);
      }
      return { ok: false, conflict: false, error: res.error.message };
    }
    this.#onDraftsChanged(input.threadId);
    return { ok: true, draft: toDraftView(res.value) };
  }

  async openDraft(
    input: { readonly threadId: string; readonly draftId: string },
    signal?: AbortSignal,
  ): Promise<OpenDraftResultView> {
    const grant = await this.#liveGrantWithCleanup(input.threadId);
    if (!grant) {
      return { ok: false, error: "WhatsApp access is off or expired for this thread." };
    }
    const parsedDraftId = parseDraftId(input.draftId);
    if (!parsedDraftId.ok) {
      return { ok: false, error: parsedDraftId.error };
    }
    const res = await this.#gateway.openAdminDraft(grant.grantId, parsedDraftId.value, signal);
    if (!res.ok) {
      if (res.error.kind === "invalid_grant" || (res.error.kind === "not_found" && res.error.message.includes("grant not found"))) {
        await this.#clearStaleThreadGrant(input.threadId, grant.grantId);
      }
      return { ok: false, error: res.error.message };
    }
    return { ok: true, mode: res.value.mode };
  }

  // --- Agent Data Plane (invoked by registered BB agent tools) ---

  async agentListChats(threadId: string, signal?: AbortSignal): Promise<Result<AgentChatsResult, AgentToolError>> {
    const auth = await this.#requireAgentGrant(threadId);
    if (!auth.ok) return auth;
    const res = await this.#gateway.listScopedChats(auth.value.token, signal);
    return this.#mapAgentGatewayResult(threadId, auth.value.grant.grantId, res);
  }

  async agentReadMessages(
    threadId: string,
    input: { readonly chatHandle: string; readonly limit: number; readonly includeSystem: boolean; readonly after?: string },
    signal?: AbortSignal,
  ): Promise<Result<AgentMessagesResult, AgentToolError>> {
    const auth = await this.#requireAgentGrant(threadId);
    if (!auth.ok) return auth;
    const handle = this.#requireScopedHandle(auth.value.grant, input.chatHandle);
    if (!handle.ok) return handle;
    const res = await this.#gateway.readMessages(
      auth.value.token,
      handle.value,
      {
        limit: input.limit,
        includeSystem: input.includeSystem,
        ...(input.after !== undefined ? { after: input.after } : {}),
      },
      signal,
    );
    return this.#mapAgentGatewayResult(threadId, auth.value.grant.grantId, res);
  }

  async agentSearchMessages(
    threadId: string,
    input: { readonly query: string; readonly limit: number; readonly includeSystem: boolean },
    signal?: AbortSignal,
  ): Promise<Result<AgentMessagesResult, AgentToolError>> {
    const auth = await this.#requireAgentGrant(threadId);
    if (!auth.ok) return auth;
    const res = await this.#gateway.searchMessages(auth.value.token, input, signal);
    return this.#mapAgentGatewayResult(threadId, auth.value.grant.grantId, res);
  }

  async agentGetMedia(
    threadId: string,
    input: { readonly chatHandle: string; readonly messageId: string },
    signal?: AbortSignal,
  ): Promise<Result<StagedMedia, AgentToolError>> {
    const auth = await this.#requireAgentGrant(threadId);
    if (!auth.ok) return auth;
    if (!auth.value.grant.allowMedia) {
      return err({ code: "media_denied", message: "Media access is disabled for this thread's WhatsApp grant." });
    }
    const handle = this.#requireScopedHandle(auth.value.grant, input.chatHandle);
    if (!handle.ok) return handle;
    const res = await this.#gateway.getMedia(auth.value.token, handle.value, input.messageId, signal);
    return this.#mapAgentGatewayResult(threadId, auth.value.grant.grantId, res);
  }

  async agentTranscribeAudio(
    threadId: string,
    input: { readonly chatHandle: string; readonly messageId: string },
    signal?: AbortSignal,
  ): Promise<Result<Transcription, AgentToolError>> {
    const auth = await this.#requireAgentGrant(threadId);
    if (!auth.ok) return auth;
    if (!auth.value.grant.allowMedia) {
      return err({ code: "media_denied", message: "Media and voice transcription are disabled for this thread's WhatsApp grant." });
    }
    const handle = this.#requireScopedHandle(auth.value.grant, input.chatHandle);
    if (!handle.ok) return handle;
    const res = await this.#gateway.transcribeAudio(auth.value.token, handle.value, input.messageId, signal);
    return this.#mapAgentGatewayResult(threadId, auth.value.grant.grantId, res);
  }

  async agentReadDraft(
    threadId: string,
    input: { readonly chatHandle: string },
    signal?: AbortSignal,
  ): Promise<Result<Draft | null, AgentToolError>> {
    const auth = await this.#requireAgentGrant(threadId);
    if (!auth.ok) return auth;
    if (auth.value.grant.tier !== "draft-only") {
      return err({ code: "tier_denied", message: "This thread's WhatsApp grant is read-only and does not permit drafting." });
    }
    const handle = this.#requireScopedHandle(auth.value.grant, input.chatHandle);
    if (!handle.ok) return handle;
    const res = await this.#gateway.readDraft(auth.value.token, handle.value, signal);
    return this.#mapAgentGatewayResult(threadId, auth.value.grant.grantId, res);
  }

  async agentWriteDraft(
    threadId: string,
    input: { readonly chatHandle: string; readonly text: string; readonly revision: number },
    signal?: AbortSignal,
  ): Promise<Result<Draft, AgentToolError>> {
    const auth = await this.#requireAgentGrant(threadId);
    if (!auth.ok) return auth;
    if (auth.value.grant.tier !== "draft-only") {
      return err({ code: "tier_denied", message: "This thread's WhatsApp grant is read-only and does not permit drafting." });
    }
    const handle = this.#requireScopedHandle(auth.value.grant, input.chatHandle);
    if (!handle.ok) return handle;
    const res = await this.#gateway.writeDraft(
      auth.value.token,
      handle.value,
      { text: input.text, revision: input.revision },
      signal,
    );
    const mapped = await this.#mapAgentGatewayResult(threadId, auth.value.grant.grantId, res);
    if (mapped.ok) {
      this.#onDraftsChanged(threadId);
    }
    return mapped;
  }

  // --- Internal helpers ---

  #liveGrantForThread(threadId: string): GrantMetadata | null {
    const grant = this.#threadGrants.get(threadId);
    if (!grant) return null;
    if (isExpired(grant.expiresAt, this.#now())) return null;
    return grant;
  }

  async #liveGrantWithCleanup(threadId: string): Promise<GrantMetadata | null> {
    const grant = this.#threadGrants.get(threadId);
    if (!grant) return null;
    if (isExpired(grant.expiresAt, this.#now())) {
      this.#threadGrants.delete(threadId);
      await this.#store.deleteThread(threadId);
      await this.#vault.delete(grant.grantId);
      this.#onThreadChanged(threadId);
      return null;
    }
    return grant;
  }

  async #requireAgentGrant(
    threadId: string,
  ): Promise<Result<{ readonly grant: GrantMetadata; readonly token: GrantToken }, AgentToolError>> {
    const raw = this.#threadGrants.get(threadId);
    if (!raw) {
      return err({
        code: "no_grant",
        message: "WhatsApp access is off for this thread. Ask the user to grant scoped chat access with Touch ID.",
      });
    }
    if (isExpired(raw.expiresAt, this.#now())) {
      await this.#clearStaleThreadGrant(threadId, raw.grantId);
      return err({
        code: "expired",
        message: "This thread's WhatsApp grant has expired. Ask the user to grant access again with Touch ID.",
      });
    }
    const token = await this.#vault.get(raw.grantId);
    if (!token) {
      await this.#clearStaleThreadGrant(threadId, raw.grantId);
      return err({
        code: "no_grant",
        message: "WhatsApp grant token is no longer available. Ask the user to grant access again with Touch ID.",
      });
    }
    return ok({ grant: raw, token });
  }

  #requireScopedHandle(grant: GrantMetadata, rawHandle: string): Result<ChatHandle, AgentToolError> {
    const parsed = parseChatHandle(rawHandle);
    if (!parsed.ok) {
      return err({ code: "invalid_input", message: parsed.error });
    }
    const found = grant.chats.some((chat) => chat.handle === parsed.value);
    if (!found) {
      return err({ code: "out_of_scope", message: "chat not in grant scope" });
    }
    return ok(parsed.value);
  }

  async #mapAgentGatewayResult<T>(
    threadId: string,
    grantId: GrantId,
    result: Result<T, GatewayError>,
  ): Promise<Result<T, AgentToolError>> {
    if (result.ok) return result;
    const error = result.error;
    switch (error.kind) {
      case "invalid_grant":
        await this.#clearStaleThreadGrant(threadId, grantId);
        return err({ code: "expired", message: error.message });
      case "conflict":
        return err({
          code: "conflict",
          message: error.message,
          ...(error.draft !== null ? { conflictDraft: error.draft } : {}),
        });
      case "forbidden":
        return err({ code: "out_of_scope", message: error.message });
      case "bad_request":
        return err({ code: "invalid_input", message: error.message });
      case "offline":
      case "touch_id_denied":
      case "not_found":
      case "dataless_stub":
      case "protocol_error":
      case "http_error":
        return err({ code: "gateway_error", message: error.message });
      default:
        return assertNever(error);
    }
  }

  async #clearStaleThreadGrant(threadId: string, grantId: GrantId): Promise<void> {
    this.#threadGrants.delete(threadId);
    await this.#store.deleteThread(threadId);
    await this.#vault.delete(grantId);
    this.#onThreadChanged(threadId);
    this.#onGrantsChanged();
  }

  async #removePendingBucket(bucket: string, grantId: GrantId): Promise<void> {
    this.#pendingByBucket.delete(bucket);
    await this.#store.deletePending(bucket);
    await this.#vault.delete(grantId);
    this.#onGrantsChanged();
  }

  #findPendingByGrantId(grantId: GrantId): { readonly bucket: string; readonly grant: GrantMetadata } | null {
    for (const [bucket, grant] of this.#pendingByBucket) {
      if (grant.grantId === grantId) {
        return { bucket, grant };
      }
    }
    return null;
  }

  #localActiveGrantRows(): ActiveGrantRowView[] {
    const now = this.#now();
    const rows: ActiveGrantRowView[] = [];
    for (const [threadId, grant] of this.#threadGrants) {
      if (isExpired(grant.expiresAt, now)) continue;
      rows.push({
        grantId: grant.grantId,
        threadId,
        projectId: null,
        pending: false,
        label: grant.label ?? `bb:${threadId}`,
        tier: grant.tier,
        allowMedia: grant.allowMedia,
        windowDays: grant.windowDays,
        createdAt: grant.createdAt ?? null,
        expiresAt: grant.expiresAt,
        chats: grant.chats.map((chat) => ({
          handle: chat.handle,
          name: chat.name,
          kind: chat.kind,
          canDirectPrefill: chat.canDirectPrefill,
        })),
      });
    }
    for (const [bucket, grant] of this.#pendingByBucket) {
      if (isExpired(grant.expiresAt, now)) continue;
      const projectId = projectIdFromBucket(bucket);
      rows.push({
        grantId: grant.grantId,
        threadId: null,
        projectId,
        pending: true,
        label: grant.label ?? (projectId ? `bb:new-thread:${projectId}` : "bb:new-thread"),
        tier: grant.tier,
        allowMedia: grant.allowMedia,
        windowDays: grant.windowDays,
        createdAt: grant.createdAt ?? null,
        expiresAt: grant.expiresAt,
        chats: grant.chats.map((chat) => ({
          handle: chat.handle,
          name: chat.name,
          kind: chat.kind,
          canDirectPrefill: chat.canDirectPrefill,
        })),
      });
    }
    return rows;
  }

  async #revokeGrantInternal(grantId: GrantId, signal?: AbortSignal): Promise<void> {
    // Delete local token first so the plugin fails closed immediately even if gateway is offline.
    await this.#vault.delete(grantId);
    const res = await this.#gateway.revokeGrant(grantId, signal);
    if (!res.ok) {
      this.#log.warn(`wa-gateway revoke ${grantId}: ${res.error.message}`);
    }
  }
}

function buildAgentInstructions(grant: GrantMetadata): string {
  const chatList = grant.chats
    .map((chat) => `${chat.handle} (${chat.name}, ${chat.kind})`)
    .join(", ");
  const expiryText = grant.expiresAt === null ? "until revoked" : `expires ${grant.expiresAt}`;
  const lines = [
    `WhatsApp access is active for this thread (${grant.tier}, ${grant.windowDays}d window, ${expiryText}).`,
    `Scoped chats: ${chatList}.`,
    "You only see human-scoped chats through opaque handles (chat_1, sender_...). Never ask for or infer phone numbers or JIDs.",
    "You cannot send WhatsApp messages. Never claim you sent a message.",
  ];
  if (grant.tier === "draft-only") {
    lines.push(
      'After creating or updating a draft with whatsapp_draft_write, emit ::whatsapp-draft{id="<draftId>"} on its own line so the user can review, copy, or open it in WhatsApp.',
    );
  }
  return lines.join("\n");
}

function toGrantSummary(grant: GrantMetadata): GrantSummaryView {
  return {
    grantId: grant.grantId,
    tier: grant.tier,
    allowMedia: grant.allowMedia,
    windowDays: grant.windowDays,
    expiresAt: grant.expiresAt,
    chats: grant.chats.map((chat) => ({
      handle: chat.handle,
      name: chat.name,
      kind: chat.kind,
      canDirectPrefill: chat.canDirectPrefill,
    })),
  };
}

function toDraftView(draft: Draft) {
  return {
    draftId: draft.draftId,
    chatHandle: draft.chatHandle,
    chatName: draft.chatName,
    chatKind: draft.chatKind,
    mode: draft.mode,
    text: draft.text,
    revision: draft.revision,
    updatedAt: draft.updatedAt,
    requiresHumanSend: draft.requiresHumanSend,
  };
}

function toErrorCode(error: GatewayError): GatewayErrorCodeView {
  switch (error.kind) {
    case "offline":
      return "offline";
    case "touch_id_denied":
      return "touch_id_denied";
    case "invalid_grant":
      return "invalid_grant";
    case "forbidden":
      return "forbidden";
    case "bad_request":
      return "bad_request";
    case "not_found":
    case "conflict":
    case "dataless_stub":
    case "protocol_error":
    case "http_error":
      return "gateway_error";
    default:
      return assertNever(error);
  }
}

export function describeError(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
