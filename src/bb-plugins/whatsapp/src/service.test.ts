import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createFakePluginHost,
  makeMessageDispatchHookContext,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import type {
  GatewayHealthView,
  ListAllGrantsResultView,
  ListDraftsResultView,
  MintGrantResultView,
  OpenDraftResultView,
  OpenWhatsAppAppResultView,
  SaveDraftResultView,
  ThreadStateView,
  UnlockChatsResultView,
} from "../contracts.ts";
import { createPlugin } from "../server.ts";
import { HttpGatewayClient, type FetchLike } from "./gateway-client.ts";
import { DEFAULT_GATEWAY_URL, parseLoopbackUrl } from "./types.ts";

interface FakeChat {
  readonly jid: string;
  readonly name: string;
  readonly kind: "dm" | "group" | "newsletter" | "status";
  readonly canDirectPrefill: boolean;
  readonly messages: Array<{
    readonly id: string;
    readonly fromMe: boolean;
    readonly senderHandle: string;
    readonly senderName: string;
    readonly timestamp: string;
    readonly text: string;
    readonly messageType: string;
    readonly hasMedia: boolean;
    readonly mediaKind: string;
    readonly mediaSize: number;
  }>;
}

interface FakeDraft {
  readonly draftId: string;
  readonly chatHandle: string;
  readonly chatName: string;
  readonly chatKind: "dm" | "group";
  readonly mode: "dm_prefill" | "group_picker";
  text: string;
  revision: number;
  updatedAt: string;
  readonly requiresHumanSend: true;
}

interface FakeGrant {
  readonly grantId: string;
  readonly token: string;
  readonly label: string;
  readonly tier: "read-only" | "draft-only";
  readonly allowMedia: boolean;
  readonly windowDays: number;
  readonly createdAt: string;
  readonly expiresAt: string | null;
  readonly chats: Array<{
    readonly jid: string;
    readonly handle: string;
    readonly name: string;
    readonly kind: "dm" | "group";
    readonly canDirectPrefill: boolean;
  }>;
  readonly drafts: Map<string, FakeDraft>;
}

const STALE_WARNING =
  "WhatsApp Desktop is not running on this Mac; messages may not include recent activity.";

function createFakeGateway(options: {
  readonly now: () => number;
  readonly denyTouchId?: boolean;
  readonly corruptSenderHandle?: boolean;
  readonly whatsappDesktopRunning?: boolean;
}) {
  let whatsappDesktopRunning = options.whatsappDesktopRunning ?? true;

  const chats: FakeChat[] = [
    {
      jid: "447700900123@s.whatsapp.net",
      name: "Alex Morgan",
      kind: "dm",
      canDirectPrefill: true,
      messages: [
        {
          id: "msg_1",
          fromMe: false,
          senderHandle: options.corruptSenderHandle ? "447700900123@s.whatsapp.net" : "sender_a1b2c3d4",
          senderName: "Alex Morgan",
          timestamp: "2026-12-08T00:10:00.000Z",
          text: "Are we still on for coffee at 3pm?",
          messageType: "text",
          hasMedia: false,
          mediaKind: "",
          mediaSize: 0,
        },
        {
          id: "msg_2",
          fromMe: false,
          senderHandle: "sender_a1b2c3d4",
          senderName: "Alex Morgan",
          timestamp: "2026-12-08T00:11:00.000Z",
          text: "",
          messageType: "audio",
          hasMedia: true,
          mediaKind: "audio",
          mediaSize: 18432,
        },
        {
          id: "msg_4",
          fromMe: false,
          senderHandle: "sender_a1b2c3d4",
          senderName: "Alex Morgan",
          timestamp: "2026-12-08T00:25:00.000Z",
          text: "Running five minutes late!",
          messageType: "text",
          hasMedia: false,
          mediaKind: "",
          mediaSize: 0,
        },
      ],
    },
    {
      jid: "120363044112233445@g.us",
      name: "Weekend Hiking",
      kind: "group",
      canDirectPrefill: false,
      messages: [
        {
          id: "msg_3",
          fromMe: false,
          senderHandle: "sender_deadbeef",
          senderName: "Samira",
          timestamp: "2026-12-08T00:15:00.000Z",
          text: "Trailhead parking fills up early.",
          messageType: "text",
          hasMedia: false,
          mediaKind: "",
          mediaSize: 0,
        },
      ],
    },
  ];

  const grants = new Map<string, FakeGrant>();
  const grantsByToken = new Map<string, FakeGrant>();
  const revokedGrantIds: string[] = [];
  const openedDrafts: Array<{ readonly grantId: string; readonly draftId: string }> = [];
  const observedReadQueries: Array<{ readonly handle: string; readonly after: string | null }> = [];
  let openAppCalls = 0;
  let grantSeq = 0;
  let draftSeq = 0;

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });

  const freshnessFields = () => ({
    whatsappDesktopRunning,
    ...(whatsappDesktopRunning ? {} : { staleWarning: STALE_WARNING }),
  });

  const fetchImpl: FetchLike = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const method = (init?.method ?? "GET").toUpperCase();
    const pathname = url.pathname;

    if (method === "GET" && pathname === "/health") {
      return json(200, {
        ok: true,
        version: "0.2.0",
        backend: "sqlite-desktop",
        whatsappDesktopRunning,
      });
    }

    if (method === "POST" && pathname === "/admin/open-app") {
      openAppCalls += 1;
      whatsappDesktopRunning = true;
      return json(200, { opened: true });
    }

    // Fork A: GET /admin/chats is admin-token gated, NO Touch ID.
    if (method === "GET" && pathname === "/admin/chats") {
      return json(200, {
        chats: chats.map((chat) => ({
          jid: chat.jid,
          name: chat.name,
          kind: chat.kind,
          lastMessageAt: chat.messages[chat.messages.length - 1]?.timestamp ?? "",
          messageCount: chat.messages.length,
          unreadCount: 1,
          archived: false,
          canDirectPrefill: chat.canDirectPrefill,
        })),
      });
    }

    if (method === "GET" && pathname === "/admin/grants") {
      const active = Array.from(grants.values()).filter(
        (grant) => grant.expiresAt === null || Date.parse(grant.expiresAt) > options.now(),
      );
      return json(200, {
        grants: active.map((grant) => ({
          grantId: grant.grantId,
          label: grant.label,
          tier: grant.tier,
          allowMedia: grant.allowMedia,
          windowDays: grant.windowDays,
          createdAt: grant.createdAt,
          expiresAt: grant.expiresAt,
          chats: grant.chats.map(({ handle, name, kind, canDirectPrefill }) => ({
            handle,
            name,
            kind,
            canDirectPrefill,
          })),
        })),
      });
    }

    if (method === "POST" && pathname === "/admin/grants") {
      if (options.denyTouchId) {
        return json(403, { error: "human presence verification denied" });
      }
      const rawBody = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      const chatJids: string[] = Array.isArray(rawBody.chatJids) ? rawBody.chatJids : [];
      const grantId = `gr_${++grantSeq}`;
      const token = `wa_cap_secret_${grantSeq}`;
      const ttlMinutes: number | null =
        rawBody.ttlMinutes === null || rawBody.ttlMinutes === 0
          ? null
          : typeof rawBody.ttlMinutes === "number"
            ? rawBody.ttlMinutes
            : 10080;
      const expiresAt =
        ttlMinutes === null ? null : new Date(options.now() + ttlMinutes * 60_000).toISOString();
      const scopedChats = chatJids
        .map((jid, idx) => {
          const found = chats.find((c) => c.jid === jid);
          if (!found || (found.kind !== "dm" && found.kind !== "group")) return null;
          return {
            jid: found.jid,
            handle: `chat_${idx + 1}`,
            name: found.name,
            kind: found.kind,
            canDirectPrefill: found.canDirectPrefill,
          };
        })
        .filter((item): item is NonNullable<typeof item> => item !== null);

      const grant: FakeGrant = {
        grantId,
        token,
        label: typeof rawBody.label === "string" ? rawBody.label : "",
        tier: rawBody.tier === "draft-only" ? "draft-only" : "read-only",
        allowMedia: Boolean(rawBody.allowMedia),
        windowDays: typeof rawBody.windowDays === "number" ? rawBody.windowDays : 30,
        createdAt: new Date(options.now()).toISOString(),
        expiresAt,
        chats: scopedChats,
        drafts: new Map(),
      };
      grants.set(grantId, grant);
      grantsByToken.set(token, grant);

      return json(201, {
        grantId: grant.grantId,
        token: grant.token,
        tier: grant.tier,
        allowMedia: grant.allowMedia,
        windowDays: grant.windowDays,
        expiresAt: grant.expiresAt,
        chats: grant.chats.map(({ handle, name, kind, canDirectPrefill }) => ({
          handle,
          name,
          kind,
          canDirectPrefill,
        })),
      });
    }

    const deleteMatch = /^\/admin\/grants\/([^/]+)$/.exec(pathname);
    if (method === "DELETE" && deleteMatch) {
      const grantId = decodeURIComponent(deleteMatch[1]!);
      revokedGrantIds.push(grantId);
      const existing = grants.get(grantId);
      if (existing) {
        grants.delete(grantId);
        grantsByToken.delete(existing.token);
      }
      return new Response(null, { status: 204 });
    }

    const adminDraftsListMatch = /^\/admin\/grants\/([^/]+)\/drafts$/.exec(pathname);
    if (method === "GET" && adminDraftsListMatch) {
      const grantId = decodeURIComponent(adminDraftsListMatch[1]!);
      const grant = grants.get(grantId);
      if (!grant) return json(404, { error: "grant not found" });
      return json(200, { drafts: Array.from(grant.drafts.values()) });
    }

    const adminDraftPutMatch = /^\/admin\/grants\/([^/]+)\/drafts\/([^/]+)$/.exec(pathname);
    if (method === "PUT" && adminDraftPutMatch) {
      const grantId = decodeURIComponent(adminDraftPutMatch[1]!);
      const draftId = decodeURIComponent(adminDraftPutMatch[2]!);
      const grant = grants.get(grantId);
      if (!grant) return json(401, { error: "invalid or expired grant" });
      const draft = Array.from(grant.drafts.values()).find((d) => d.draftId === draftId);
      if (!draft) return json(404, { error: "draft not found" });
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      if (body.revision !== draft.revision) {
        return json(409, { error: "revision conflict", draft });
      }
      draft.text = String(body.text ?? "");
      draft.revision += 1;
      draft.updatedAt = new Date(options.now()).toISOString();
      return json(200, { draft });
    }

    const adminDraftOpenMatch = /^\/admin\/grants\/([^/]+)\/drafts\/([^/]+)\/open$/.exec(pathname);
    if (method === "POST" && adminDraftOpenMatch) {
      const grantId = decodeURIComponent(adminDraftOpenMatch[1]!);
      const draftId = decodeURIComponent(adminDraftOpenMatch[2]!);
      const grant = grants.get(grantId);
      if (!grant) return json(401, { error: "invalid or expired grant" });
      const draft = Array.from(grant.drafts.values()).find((d) => d.draftId === draftId);
      if (!draft) return json(404, { error: "draft not found" });
      openedDrafts.push({ grantId, draftId });
      return json(200, { opened: true, mode: draft.mode });
    }

    // --- Agent Data Plane (/v1/*) ---
    if (pathname.startsWith("/v1/")) {
      const authHeader =
        init?.headers && typeof init.headers === "object" && !Array.isArray(init.headers)
          ? (init.headers instanceof Headers
              ? init.headers.get("authorization")
              : (init.headers as Record<string, string>).authorization ??
                (init.headers as Record<string, string>).Authorization)
          : null;
      const token = authHeader?.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : "";
      const grant = grantsByToken.get(token);
      if (!grant || (grant.expiresAt !== null && Date.parse(grant.expiresAt) <= options.now())) {
        return json(401, { error: "invalid or expired grant" });
      }

      if (method === "GET" && pathname === "/v1/chats") {
        return json(200, {
          chats: grant.chats.map((scoped) => {
            const source = chats.find((c) => c.jid === scoped.jid)!;
            return {
              handle: scoped.handle,
              name: scoped.name,
              kind: scoped.kind,
              lastMessageAt: source.messages[source.messages.length - 1]?.timestamp ?? "",
              messageCount: source.messages.length,
              unreadCount: 1,
            };
          }),
          ...freshnessFields(),
        });
      }

      const msgMatch = /^\/v1\/chats\/([^/]+)\/messages$/.exec(pathname);
      if (method === "GET" && msgMatch) {
        const handle = decodeURIComponent(msgMatch[1]!);
        const scoped = grant.chats.find((c) => c.handle === handle);
        if (!scoped) return json(403, { error: "chat not in grant scope" });
        const source = chats.find((c) => c.jid === scoped.jid)!;
        const afterParam = url.searchParams.get("after");
        observedReadQueries.push({ handle, after: afterParam });
        let filtered = source.messages;
        if (afterParam !== null) {
          const afterMs = Date.parse(afterParam);
          if (Number.isNaN(afterMs)) {
            return json(400, { error: "invalid after timestamp" });
          }
          filtered = filtered.filter((m) => Date.parse(m.timestamp) > afterMs);
        }
        return json(200, {
          messages: filtered.map((m) => ({
            ...m,
            chatHandle: scoped.handle,
          })),
          ...freshnessFields(),
        });
      }

      if (method === "GET" && pathname === "/v1/search") {
        const q = (url.searchParams.get("q") ?? "").toLowerCase();
        const matches = grant.chats.flatMap((scoped) => {
          const source = chats.find((c) => c.jid === scoped.jid)!;
          return source.messages
            .filter((m) => m.text.toLowerCase().includes(q))
            .map((m) => ({ ...m, chatHandle: scoped.handle }));
        });
        return json(200, { messages: matches, ...freshnessFields() });
      }

      const mediaMatch = /^\/v1\/chats\/([^/]+)\/messages\/([^/]+)\/media$/.exec(pathname);
      if (method === "GET" && mediaMatch) {
        if (!grant.allowMedia) return json(403, { error: "media disabled" });
        const handle = decodeURIComponent(mediaMatch[1]!);
        const msgId = decodeURIComponent(mediaMatch[2]!);
        const scoped = grant.chats.find((c) => c.handle === handle);
        if (!scoped) return json(403, { error: "chat not in grant scope" });
        return json(200, {
          messageId: msgId,
          chatHandle: handle,
          kind: "audio",
          stagedPath: `/tmp/wa-gateway/${grant.grantId}/${msgId}.opus`,
          sizeBytes: 18432,
        });
      }

      const transcribeMatch = /^\/v1\/chats\/([^/]+)\/messages\/([^/]+)\/transcribe$/.exec(pathname);
      if (method === "POST" && transcribeMatch) {
        if (!grant.allowMedia) return json(403, { error: "media disabled" });
        const handle = decodeURIComponent(transcribeMatch[1]!);
        const scoped = grant.chats.find((c) => c.handle === handle);
        if (!scoped) return json(403, { error: "chat not in grant scope" });
        return json(200, {
          text: "See you at three by the park.",
          engine: "fluidaudiocli",
          cached: false,
        });
      }

      const draftMatch = /^\/v1\/chats\/([^/]+)\/draft$/.exec(pathname);
      if (draftMatch) {
        const handle = decodeURIComponent(draftMatch[1]!);
        const scoped = grant.chats.find((c) => c.handle === handle);
        if (!scoped) return json(403, { error: "chat not in grant scope" });
        if (grant.tier !== "draft-only") {
          return json(403, { error: "grant tier does not permit drafting" });
        }
        if (method === "GET") {
          return json(200, { draft: grant.drafts.get(handle) ?? null });
        }
        if (method === "POST") {
          const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
          const existing = grant.drafts.get(handle);
          const expectedRev = existing ? existing.revision : 0;
          if (body.revision !== expectedRev) {
            return json(409, { error: "revision conflict", draft: existing });
          }
          const next: FakeDraft = existing
            ? {
                ...existing,
                text: String(body.text ?? ""),
                revision: existing.revision + 1,
                updatedAt: new Date(options.now()).toISOString(),
              }
            : {
                draftId: `dr_${++draftSeq}`,
                chatHandle: handle,
                chatName: scoped.name,
                chatKind: scoped.kind,
                mode: scoped.canDirectPrefill ? "dm_prefill" : "group_picker",
                text: String(body.text ?? ""),
                revision: 1,
                updatedAt: new Date(options.now()).toISOString(),
                requiresHumanSend: true,
              };
          grant.drafts.set(handle, next);
          return json(200, { draft: next });
        }
      }
    }

    return json(404, { error: `unhandled route ${method} ${pathname}` });
  };

  return {
    fetch: fetchImpl,
    grants,
    revokedGrantIds,
    openedDrafts,
    observedReadQueries,
    getOpenAppCalls: () => openAppCalls,
    setDesktopRunning: (running: boolean) => {
      whatsappDesktopRunning = running;
    },
  };
}

async function setup(options: {
  readonly denyTouchId?: boolean;
  readonly corruptSenderHandle?: boolean;
  readonly whatsappDesktopRunning?: boolean;
} = {}) {
  let currentNow = Date.parse("2026-12-08T01:00:00.000Z");
  const now = () => currentNow;
  const advanceMs = (ms: number) => {
    currentNow += ms;
  };
  const gateway = createFakeGateway({
    now,
    denyTouchId: options.denyTouchId,
    corruptSenderHandle: options.corruptSenderHandle,
    whatsappDesktopRunning: options.whatsappDesktopRunning,
  });

  const host = createFakePluginHost({
    pluginId: "whatsapp",
    agentSkillIds: ["whatsapp"],
  });

  // Observe writes to BB's secret `vault` setting without altering production code.
  let observedVaultRaw = "";
  const originalDefine = host.bb.settings.define.bind(host.bb.settings);
  host.bb.settings.define = ((descriptors) => {
    const handle = originalDefine(descriptors);
    const originalSet = handle.experimental_set.bind(handle);
    handle.experimental_set = async (values) => {
      if ("vault" in values) {
        observedVaultRaw = typeof values.vault === "string" ? values.vault : "";
      }
      return originalSet(values);
    };
    return handle;
  }) as typeof host.bb.settings.define;

  await createPlugin({
    fetch: gateway.fetch,
    now,
    sweepIntervalMs: 0,
  })(host.bb);

  const rpc = <T>(method: string, input: unknown = null) =>
    host.harness.behavior.callRpc(method, input) as Promise<T>;

  const configured = (
    threadId: string,
    extra: { readonly parentThreadId?: string | null; readonly originPluginId?: string | null } = {},
  ) =>
    host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: {
          id: threadId,
          parentThreadId: extra.parentThreadId ?? null,
        },
        origin: {
          kind: extra.parentThreadId ? "fork" : null,
          pluginId: extra.originPluginId ?? null,
        },
      }),
    );

  return {
    host,
    gateway,
    rpc,
    configured,
    now,
    advanceMs,
    readSecretVault: () => observedVaultRaw,
    harness: host.harness,
  };
}

test("loopback-only gatewayUrl parser accepts loopback HTTP and rejects remote or credentialed URLs", () => {
  assert.equal(parseLoopbackUrl("http://127.0.0.1:47829").ok, true);
  assert.equal(parseLoopbackUrl("http://localhost:47829/").ok, true);
  assert.equal(parseLoopbackUrl("http://[::1]:47829").ok, true);

  assert.equal(parseLoopbackUrl("https://127.0.0.1:47829").ok, false);
  assert.equal(parseLoopbackUrl("http://192.168.1.10:47829").ok, false);
  assert.equal(parseLoopbackUrl("http://example.com:47829").ok, false);
  assert.equal(parseLoopbackUrl("http://user:pass@127.0.0.1:47829").ok, false);
  assert.equal(parseLoopbackUrl("http://127.0.0.1.evil.test:47829").ok, false);
});

test("fails closed by default: unscoped thread rejects tool calls, has zero skills/instructions, and no mutating CLI commands", async () => {
  const t = await setup();

  assert.equal(t.harness.inspection.registrations.cli, null);

  const health = await t.rpc<GatewayHealthView>("gatewayHealth", null);
  assert.equal(health.online, true);
  assert.equal(health.version, "0.2.0");
  assert.equal(health.whatsappDesktopRunning, true);

  // Tools are always registered at session start so mid-thread Alt+M grants work without restarting the session,
  // while skills/instructions stay empty and every tool call fails closed until granted.
  const config = await t.configured("thr_unscoped");
  assert.equal(config.tools.length, 7);
  assert.deepEqual(config.skills, []);
  assert.equal(config.instructions, null);

  const toolResult = await t.harness.behavior.callAgentTool("whatsapp_list_chats", {}, { threadId: "thr_unscoped" });
  assert.ok(typeof toolResult !== "string" && toolResult.isError === true);

  await t.harness.lifecycle.dispose();
});

test("unlock -> mint stores token ONLY in secret vault (never KV or RPC output) and read-only blocks drafting", async () => {
  const t = await setup();

  const unlocked = await t.rpc<UnlockChatsResultView>("unlockChats", null);
  assert.equal(unlocked.ok, true);
  assert.equal(unlocked.chats.length, 2);

  const minted = await t.rpc<MintGrantResultView>("mintGrant", {
    threadId: "thr_read",
    chatJids: ["447700900123@s.whatsapp.net"],
    tier: "read-only",
    allowMedia: false,
    windowDays: 30,
    ttlMinutes: 60,
  });
  assert.equal(minted.ok, true);
  assert.equal("token" in minted.grant, false);
  assert.equal(JSON.stringify(minted).includes("wa_cap_"), false);

  // Verify KV metadata contains zero tokens.
  const kvKeys = await t.host.bb.storage.kv.list();
  for (const key of kvKeys) {
    const val = await t.host.bb.storage.kv.get<unknown>(key);
    assert.equal(JSON.stringify(val).includes("wa_cap_"), false, `KV key ${key} must not contain token`);
  }

  // Verify secret setting descriptor has secret: true and holds the token.
  const vaultDescriptor = t.harness.inspection.registrations.settingsDescriptors.vault;
  assert.ok(vaultDescriptor && vaultDescriptor.type === "string" && vaultDescriptor.secret === true);
  assert.equal(t.readSecretVault().includes("wa_cap_secret_1"), true);

  // Read-only grant attaches the whatsapp skill and active instructions while runtime blocks media/draft calls.
  const config = await t.configured("thr_read");
  assert.equal(config.tools.length, 7);
  assert.deepEqual(config.skills, ["whatsapp"]);
  assert.ok(config.instructions?.includes("read-only"));

  // Runtime calls to media and draft tools are blocked.
  const mediaRes = await t.harness.behavior.callAgentTool(
    "whatsapp_get_media",
    { chatHandle: "chat_1", messageId: "msg_2" },
    { threadId: "thr_read" },
  );
  assert.ok(typeof mediaRes !== "string" && mediaRes.isError === true);

  const draftRes = await t.harness.behavior.callAgentTool(
    "whatsapp_draft_write",
    { chatHandle: "chat_1", text: "Hello", revision: 0 },
    { threadId: "thr_read" },
  );
  assert.ok(typeof draftRes !== "string" && draftRes.isError === true);

  // Zero send tool registered anywhere.
  const registeredToolNames = Object.keys(t.harness.inspection.registrations.agentTools);
  assert.equal(registeredToolNames.some((name) => name.includes("send")), false);

  await t.harness.lifecycle.dispose();
});

test("new-thread handoff works when executor submits, isolates by project, clears for next thread, and leaves subthreads Off", async () => {
  const t = await setup();

  const pending = await t.rpc<MintGrantResultView>("mintGrant", {
    threadId: null,
    projectId: "proj_alpha",
    chatJids: ["447700900123@s.whatsapp.net"],
    tier: "draft-only",
    allowMedia: true,
    windowDays: 7,
    ttlMinutes: 10080,
  });
  assert.equal(pending.ok, true);

  const hook = t.harness.inspection.registrations.hooks["message.dispatch"];
  assert.ok(hook);

  // Different project does NOT steal proj_alpha's pending grant.
  await hook(
    makeMessageDispatchHookContext({
      thread: { id: "thr_beta" },
      project: { id: "proj_beta" },
      experimental_submission: {
        pluginId: "executor",
        data: { connectionId: "conn_1" },
      },
    }),
  );
  assert.deepEqual((await t.configured("thr_beta")).skills, []);
  assert.equal((await t.configured("thr_beta")).instructions, null);

  // Subthread in proj_alpha cannot claim the pending grant (monotonic attenuation).
  await hook(
    makeMessageDispatchHookContext({
      thread: { id: "thr_sub_claim", parentThreadId: "thr_parent" },
      parentThreadId: "thr_parent",
      project: { id: "proj_alpha" },
      experimental_submission: {
        pluginId: "executor",
        data: { connectionId: "conn_1" },
      },
    }),
  );
  assert.deepEqual((await t.configured("thr_sub_claim", { parentThreadId: "thr_parent" })).skills, []);

  // Workflow worker in proj_alpha cannot claim the pending grant.
  await hook(
    makeMessageDispatchHookContext({
      thread: { id: "thr_wf_claim" },
      originPluginId: "workflows",
      project: { id: "proj_alpha" },
    }),
  );
  assert.deepEqual((await t.configured("thr_wf_claim", { originPluginId: "workflows" })).skills, []);

  // Real new-thread submission by `executor` in proj_alpha claims the pending grant automatically!
  await hook(
    makeMessageDispatchHookContext({
      thread: { id: "thr_new_exec" },
      project: { id: "proj_alpha" },
      experimental_submission: {
        pluginId: "executor",
        data: { connectionId: "conn_1" },
      },
    }),
  );

  const config = await t.configured("thr_new_exec");
  assert.deepEqual(config.skills, ["whatsapp"]);
  assert.deepEqual(config.tools.map((tool) => tool.name), [
    "whatsapp_list_chats",
    "whatsapp_read_messages",
    "whatsapp_search_messages",
    "whatsapp_get_media",
    "whatsapp_transcribe_audio",
    "whatsapp_draft_read",
    "whatsapp_draft_write",
  ]);

  // Next new thread in proj_alpha starts Off because the pending grant was cleared immediately.
  await hook(
    makeMessageDispatchHookContext({
      thread: { id: "thr_second_alpha" },
      project: { id: "proj_alpha" },
    }),
  );
  assert.deepEqual((await t.configured("thr_second_alpha")).skills, []);
  assert.equal((await t.configured("thr_second_alpha")).instructions, null);

  // Monotonic attenuation: child subthread & workflow worker stay Off even while parent has active grant.
  const childConfig = await t.configured("thr_child", { parentThreadId: "thr_new_exec" });
  assert.deepEqual(childConfig.skills, []);
  assert.equal(childConfig.instructions, null);
  const childTool = await t.harness.behavior.callAgentTool("whatsapp_list_chats", {}, { threadId: "thr_child" });
  assert.ok(typeof childTool !== "string" && childTool.isError === true);
  const workerConfig = await t.configured("thr_worker", { originPluginId: "workflows" });
  assert.deepEqual(workerConfig.skills, []);
  assert.equal(workerConfig.instructions, null);

  await t.harness.lifecycle.dispose();
});

test("explicit whatsappPendingGrantId handoff and projectId-based pending revoke still work", async () => {
  const t = await setup();

  const pending1 = await t.rpc<MintGrantResultView>("mintGrant", {
    threadId: null,
    projectId: "proj_revoke",
    chatJids: ["447700900123@s.whatsapp.net"],
    tier: "read-only",
    allowMedia: false,
    windowDays: 30,
    ttlMinutes: 60,
  });
  assert.equal(pending1.ok, true);

  const revoked = await t.rpc<{ revoked: boolean }>("revokeGrant", {
    threadId: null,
    projectId: "proj_revoke",
  });
  assert.equal(revoked.revoked, true);
  assert.deepEqual(t.gateway.revokedGrantIds, [pending1.grant.grantId]);

  const pending2 = await t.rpc<MintGrantResultView>("mintGrant", {
    threadId: null,
    chatJids: ["447700900123@s.whatsapp.net"],
    tier: "read-only",
    allowMedia: false,
    windowDays: 30,
    ttlMinutes: 60,
  });
  assert.equal(pending2.ok, true);

  const hook = t.harness.inspection.registrations.hooks["message.dispatch"];
  assert.ok(hook);
  await hook(
    makeMessageDispatchHookContext({
      thread: { id: "thr_explicit" },
      experimental_submission: {
        pluginId: "whatsapp",
        data: { whatsappPendingGrantId: pending2.grant.grantId },
      },
    }),
  );
  assert.deepEqual((await t.configured("thr_explicit")).skills, ["whatsapp"]);

  await t.harness.lifecycle.dispose();
});

test("until-revoked (ttlMinutes: null) grant never expires and describes itself cleanly", async () => {
  const t = await setup();

  const minted = await t.rpc<MintGrantResultView>("mintGrant", {
    threadId: "thr_forever",
    chatJids: ["447700900123@s.whatsapp.net"],
    tier: "read-only",
    allowMedia: true,
    windowDays: 30,
    ttlMinutes: null,
  });
  assert.equal(minted.ok, true);
  assert.equal(minted.grant.expiresAt, null);

  // Advance clock by 365 days - grant remains active.
  t.advanceMs(365 * 24 * 60 * 60_000);

  const config = await t.configured("thr_forever");
  assert.deepEqual(config.skills, ["whatsapp"]);
  assert.ok(config.instructions?.includes("until revoked"));

  const state = await t.rpc<ThreadStateView>("threadState", { threadId: "thr_forever" });
  assert.equal(state.grant?.grantId, minted.grant.grantId);
  assert.equal(state.grant?.expiresAt, null);

  const chatsRes = await t.harness.behavior.callAgentTool("whatsapp_list_chats", {}, { threadId: "thr_forever" });
  assert.ok(typeof chatsRes !== "string" && !chatsRes.isError);

  await t.harness.lifecycle.dispose();
});

test("whatsapp_read_messages passes ?after=<ISO> cursor through and filters strictly newer messages", async () => {
  const t = await setup();

  const minted = await t.rpc<MintGrantResultView>("mintGrant", {
    threadId: "thr_cursor",
    chatJids: ["447700900123@s.whatsapp.net"],
    tier: "read-only",
    allowMedia: false,
    windowDays: 30,
    ttlMinutes: 10080,
  });
  assert.equal(minted.ok, true);

  const afterCursor = "2026-12-08T00:11:00.000Z";
  const res = await t.harness.behavior.callAgentTool(
    "whatsapp_read_messages",
    { chatHandle: "chat_1", after: afterCursor },
    { threadId: "thr_cursor" },
  );
  assert.ok(typeof res !== "string" && !res.isError);
  assert.deepEqual(t.gateway.observedReadQueries, [{ handle: "chat_1", after: afterCursor }]);

  const parsed = JSON.parse((res.content[0] as { text: string }).text) as {
    messages: Array<{ id: string }>;
    whatsappDesktopRunning: boolean;
    staleWarning?: string;
  };
  assert.deepEqual(
    parsed.messages.map((m) => m.id),
    ["msg_4"],
  );
  assert.equal(parsed.whatsappDesktopRunning, true);
  assert.equal("staleWarning" in parsed, false);

  // Invalid cursor returns structured error.
  const badRes = await t.harness.behavior.callAgentTool(
    "whatsapp_read_messages",
    { chatHandle: "chat_1", after: "not-a-timestamp" },
    { threadId: "thr_cursor" },
  );
  assert.ok(typeof badRes !== "string" && badRes.isError === true);

  await t.harness.lifecycle.dispose();
});

test("whatsappDesktopRunning: false surfaces staleWarning on read/list/search tools and openWhatsAppApp starts it", async () => {
  const t = await setup({ whatsappDesktopRunning: false });

  const healthBefore = await t.rpc<GatewayHealthView>("gatewayHealth", null);
  assert.equal(healthBefore.online, true);
  assert.equal(healthBefore.whatsappDesktopRunning, false);

  await t.rpc<MintGrantResultView>("mintGrant", {
    threadId: "thr_stale",
    chatJids: ["447700900123@s.whatsapp.net"],
    tier: "read-only",
    allowMedia: false,
    windowDays: 30,
    ttlMinutes: 10080,
  });

  const chatsRes = await t.harness.behavior.callAgentTool("whatsapp_list_chats", {}, { threadId: "thr_stale" });
  assert.ok(typeof chatsRes !== "string" && !chatsRes.isError);
  const chatsBody = JSON.parse((chatsRes.content[0] as { text: string }).text) as {
    whatsappDesktopRunning: boolean;
    staleWarning?: string;
  };
  assert.equal(chatsBody.whatsappDesktopRunning, false);
  assert.ok(chatsBody.staleWarning?.includes("not running"));

  const readRes = await t.harness.behavior.callAgentTool(
    "whatsapp_read_messages",
    { chatHandle: "chat_1" },
    { threadId: "thr_stale" },
  );
  assert.ok(typeof readRes !== "string" && !readRes.isError);
  const readBody = JSON.parse((readRes.content[0] as { text: string }).text) as {
    whatsappDesktopRunning: boolean;
    staleWarning?: string;
  };
  assert.equal(readBody.whatsappDesktopRunning, false);
  assert.ok(readBody.staleWarning?.includes("not running"));

  const searchRes = await t.harness.behavior.callAgentTool(
    "whatsapp_search_messages",
    { query: "coffee" },
    { threadId: "thr_stale" },
  );
  assert.ok(typeof searchRes !== "string" && !searchRes.isError);
  const searchBody = JSON.parse((searchRes.content[0] as { text: string }).text) as {
    whatsappDesktopRunning: boolean;
    staleWarning?: string;
  };
  assert.equal(searchBody.whatsappDesktopRunning, false);
  assert.ok(searchBody.staleWarning?.includes("not running"));

  // Human clicks Open WhatsApp -> calls POST /admin/open-app and clears warning.
  const opened = await t.rpc<OpenWhatsAppAppResultView>("openWhatsAppApp", null);
  assert.deepEqual(opened, { ok: true, opened: true });
  assert.equal(t.gateway.getOpenAppCalls(), 1);

  const healthAfter = await t.rpc<GatewayHealthView>("gatewayHealth", null);
  assert.equal(healthAfter.online, true);
  assert.equal(healthAfter.whatsappDesktopRunning, true);

  await t.harness.lifecycle.dispose();
});

test("thread.archived and thread.deleted automatically revoke that thread's grant", async () => {
  const t = await setup();

  const archivedGrant = await t.rpc<MintGrantResultView>("mintGrant", {
    threadId: "thr_to_archive",
    chatJids: ["447700900123@s.whatsapp.net"],
    tier: "read-only",
    allowMedia: false,
    windowDays: 30,
    ttlMinutes: null,
  });
  assert.equal(archivedGrant.ok, true);

  const deletedGrant = await t.rpc<MintGrantResultView>("mintGrant", {
    threadId: "thr_to_delete",
    chatJids: ["120363044112233445@g.us"],
    tier: "draft-only",
    allowMedia: true,
    windowDays: 30,
    ttlMinutes: null,
  });
  assert.equal(deletedGrant.ok, true);

  const archiveOutcome = await t.harness.behavior.emitThreadEvent("thread.archived", {
    thread: makeThreadResponse({ id: "thr_to_archive" }),
  });
  assert.deepEqual(archiveOutcome.errors, []);
  assert.deepEqual(t.gateway.revokedGrantIds, [archivedGrant.grant.grantId]);
  assert.deepEqual((await t.configured("thr_to_archive")).skills, []);
  // Other thread remains active.
  assert.deepEqual((await t.configured("thr_to_delete")).skills, ["whatsapp"]);

  const deleteOutcome = await t.harness.behavior.emitThreadEvent("thread.deleted", {
    thread: makeThreadResponse({ id: "thr_to_delete" }),
  });
  assert.deepEqual(deleteOutcome.errors, []);
  assert.deepEqual(t.gateway.revokedGrantIds, [
    archivedGrant.grant.grantId,
    deletedGrant.grant.grantId,
  ]);
  assert.deepEqual((await t.configured("thr_to_delete")).skills, []);
  assert.equal(t.readSecretVault().includes("wa_cap_"), false);

  await t.harness.lifecycle.dispose();
});

test("listAllGrants combines BB bindings with gateway grants and revokeGrantById revokes cleanly", async () => {
  const t = await setup();

  const g1 = await t.rpc<MintGrantResultView>("mintGrant", {
    threadId: "thr_settings_1",
    chatJids: ["447700900123@s.whatsapp.net"],
    tier: "read-only",
    allowMedia: true,
    windowDays: 30,
    ttlMinutes: null,
  });
  assert.equal(g1.ok, true);

  const g2 = await t.rpc<MintGrantResultView>("mintGrant", {
    threadId: null,
    projectId: "proj_settings",
    chatJids: ["120363044112233445@g.us"],
    tier: "draft-only",
    allowMedia: false,
    windowDays: 7,
    ttlMinutes: 1440,
  });
  assert.equal(g2.ok, true);

  const listed = await t.rpc<ListAllGrantsResultView>("listAllGrants", null);
  assert.equal(listed.gatewayError, null);
  assert.equal(listed.grants.length, 2);

  const row1 = listed.grants.find((row) => row.grantId === g1.grant.grantId);
  assert.ok(row1);
  assert.equal(row1.threadId, "thr_settings_1");
  assert.equal(row1.pending, false);
  assert.equal(row1.expiresAt, null);

  const row2 = listed.grants.find((row) => row.grantId === g2.grant.grantId);
  assert.ok(row2);
  assert.equal(row2.threadId, null);
  assert.equal(row2.projectId, "proj_settings");
  assert.equal(row2.pending, true);

  const revoked = await t.rpc<{ revoked: boolean }>("revokeGrantById", {
    grantId: g1.grant.grantId,
    threadId: "thr_settings_1",
  });
  assert.equal(revoked.revoked, true);
  assert.deepEqual((await t.configured("thr_settings_1")).skills, []);

  const afterList = await t.rpc<ListAllGrantsResultView>("listAllGrants", null);
  assert.equal(afterList.grants.length, 1);
  assert.equal(afterList.grants[0]?.grantId, g2.grant.grantId);

  await t.harness.lifecycle.dispose();
});

test("agent tool outputs contain zero phone numbers, JIDs, or whatsapp:// URLs; human openDraft opens locally", async () => {
  const t = await setup();

  const minted = await t.rpc<MintGrantResultView>("mintGrant", {
    threadId: "thr_draft",
    chatJids: ["447700900123@s.whatsapp.net", "120363044112233445@g.us"],
    tier: "draft-only",
    allowMedia: true,
    windowDays: 30,
    ttlMinutes: 60,
  });
  assert.equal(minted.ok, true);

  const chatsRes = await t.harness.behavior.callAgentTool("whatsapp_list_chats", {}, { threadId: "thr_draft" });
  assert.ok(typeof chatsRes !== "string" && !chatsRes.isError);
  const chatsText = (chatsRes.content[0] as { text: string }).text;
  assert.equal(chatsText.includes("@s.whatsapp.net"), false);
  assert.equal(chatsText.includes("@g.us"), false);
  assert.equal(chatsText.includes("447700900123"), false);
  assert.equal(chatsText.includes("chat_1"), true);

  const msgsRes = await t.harness.behavior.callAgentTool(
    "whatsapp_read_messages",
    { chatHandle: "chat_1" },
    { threadId: "thr_draft" },
  );
  assert.ok(typeof msgsRes !== "string" && !msgsRes.isError);
  const msgsText = (msgsRes.content[0] as { text: string }).text;
  assert.equal(msgsText.includes("@s.whatsapp.net"), false);
  assert.equal(msgsText.includes("@lid"), false);
  assert.equal(msgsText.includes("447700900123"), false);
  assert.equal(msgsText.includes("sender_a1b2c3d4"), true);

  const writeRes = await t.harness.behavior.callAgentTool(
    "whatsapp_draft_write",
    { chatHandle: "chat_1", text: "Yes, 3pm works great!", revision: 0 },
    { threadId: "thr_draft" },
  );
  assert.ok(typeof writeRes !== "string" && !writeRes.isError);
  const writeText = (writeRes.content[0] as { text: string }).text;
  assert.equal(writeText.includes("whatsapp://"), false);
  assert.equal(writeText.includes("447700900123"), false);
  const savedDraft = JSON.parse(writeText) as { draftId: string; revision: number };
  assert.equal(savedDraft.revision, 1);

  // Human lists drafts, saves an edit, handles conflict, and opens in WhatsApp via admin RPC.
  const listed = await t.rpc<ListDraftsResultView>("listDrafts", { threadId: "thr_draft" });
  assert.equal(listed.ok, true);
  assert.equal(listed.drafts.length, 1);

  const edited = await t.rpc<SaveDraftResultView>("saveDraft", {
    threadId: "thr_draft",
    draftId: savedDraft.draftId,
    text: "Yes, 3pm works great! See you there.",
    revision: 1,
  });
  assert.equal(edited.ok, true);
  assert.equal(edited.draft.revision, 2);

  // Stale revision produces structured conflict with latest draft.
  const conflict = await t.rpc<SaveDraftResultView>("saveDraft", {
    threadId: "thr_draft",
    draftId: savedDraft.draftId,
    text: "Stale edit",
    revision: 1,
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.conflict, true);

  const opened = await t.rpc<OpenDraftResultView>("openDraft", {
    threadId: "thr_draft",
    draftId: savedDraft.draftId,
  });
  assert.equal(opened.ok, true);
  assert.equal(opened.mode, "dm_prefill");
  assert.deepEqual(t.gateway.openedDrafts, [{ grantId: minted.grant.grantId, draftId: savedDraft.draftId }]);

  await t.harness.lifecycle.dispose();
});

test("boundary parser rejects a misbehaving gateway leaking a JID in senderHandle", async () => {
  const t = await setup({ corruptSenderHandle: true });

  await t.rpc<MintGrantResultView>("mintGrant", {
    threadId: "thr_corrupt",
    chatJids: ["447700900123@s.whatsapp.net"],
    tier: "read-only",
    allowMedia: false,
    windowDays: 30,
    ttlMinutes: 60,
  });

  const msgsRes = await t.harness.behavior.callAgentTool(
    "whatsapp_read_messages",
    { chatHandle: "chat_1" },
    { threadId: "thr_corrupt" },
  );
  assert.ok(typeof msgsRes !== "string" && msgsRes.isError === true);
  const errorText = (msgsRes.content[0] as { text: string }).text;
  assert.equal(errorText.includes("447700900123"), false);

  await t.harness.lifecycle.dispose();
});

test("revokeGrant removes token from secret vault, calls DELETE on gateway, and immediately disables tools", async () => {
  const t = await setup();

  const minted = await t.rpc<MintGrantResultView>("mintGrant", {
    threadId: "thr_revoke",
    chatJids: ["447700900123@s.whatsapp.net"],
    tier: "read-only",
    allowMedia: true,
    windowDays: 30,
    ttlMinutes: 60,
  });
  assert.equal(minted.ok, true);

  const revoked = await t.rpc<{ revoked: boolean }>("revokeGrant", { threadId: "thr_revoke" });
  assert.equal(revoked.revoked, true);
  assert.deepEqual(t.gateway.revokedGrantIds, [minted.grant.grantId]);

  assert.equal(t.readSecretVault().includes("wa_cap_"), false);

  const state = await t.rpc<ThreadStateView>("threadState", { threadId: "thr_revoke" });
  assert.equal(state.grant, null);

  assert.deepEqual((await t.configured("thr_revoke")).skills, []);
  assert.equal((await t.configured("thr_revoke")).instructions, null);

  const toolRes = await t.harness.behavior.callAgentTool("whatsapp_list_chats", {}, { threadId: "thr_revoke" });
  assert.ok(typeof toolRes !== "string" && toolRes.isError === true);

  await t.harness.lifecycle.dispose();
});

test("expired grant is rejected immediately and purged from secret vault", async () => {
  const t = await setup();

  await t.rpc<MintGrantResultView>("mintGrant", {
    threadId: "thr_expire",
    chatJids: ["447700900123@s.whatsapp.net"],
    tier: "read-only",
    allowMedia: false,
    windowDays: 30,
    ttlMinutes: 5,
  });

  // Advance clock 6 minutes past expiry.
  t.advanceMs(6 * 60_000);

  assert.deepEqual((await t.configured("thr_expire")).skills, []);
  assert.equal((await t.configured("thr_expire")).instructions, null);

  const toolRes = await t.harness.behavior.callAgentTool("whatsapp_list_chats", {}, { threadId: "thr_expire" });
  assert.ok(typeof toolRes !== "string" && toolRes.isError === true);

  assert.equal(t.readSecretVault().includes("wa_cap_"), false);

  await t.harness.lifecycle.dispose();
});

test("Touch ID denial on mintGrant surfaces touch_id_denied without mutating state while unlockChats works without Touch ID", async () => {
  const t = await setup({ denyTouchId: true });

  const unlocked = await t.rpc<UnlockChatsResultView>("unlockChats", null);
  assert.equal(unlocked.ok, true);
  assert.equal(unlocked.chats.length, 2);

  const minted = await t.rpc<MintGrantResultView>("mintGrant", {
    threadId: "thr_denied",
    chatJids: ["447700900123@s.whatsapp.net"],
    tier: "read-only",
    allowMedia: false,
    windowDays: 30,
    ttlMinutes: 60,
  });
  assert.equal(minted.ok, false);
  assert.equal(minted.code, "touch_id_denied");

  assert.deepEqual((await t.configured("thr_denied")).skills, []);
  assert.equal((await t.configured("thr_denied")).instructions, null);

  await t.harness.lifecycle.dispose();
});

test("Touch ID timeout on mintGrant returns touch_id_denied instead of offline", async () => {
  const hangingFetch: FetchLike = (_input, init) =>
    new Promise((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(signal.reason ?? new DOMException("Timed out", "TimeoutError"));
        return;
      }
      signal?.addEventListener("abort", () => {
        reject(signal.reason ?? new DOMException("Timed out", "TimeoutError"));
      });
    });

  const client = new HttpGatewayClient({
    getBaseUrl: () => DEFAULT_GATEWAY_URL,
    fetch: hangingFetch,
    touchIdTimeoutMs: 25,
  });

  const res = await client.mintGrant({
    chatJids: ["447700900123@s.whatsapp.net"],
    tier: "read-only",
    allowMedia: false,
    windowDays: 30,
    ttlMinutes: 60,
  });

  assert.equal(res.ok, false);
  assert.equal(res.error.kind, "touch_id_denied");
});
