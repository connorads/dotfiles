import { createHash } from "node:crypto";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export const FAKE_ORIGIN = "https://executor.test";
export const FAKE_INSTRUCTIONS = "Use search before execute.";
const ISSUER = "https://auth.test/api/auth";

export const connectionUrl = (id: string) => `${FAKE_ORIGIN}/mcp?connection=${id}`;

type Client = { redirectUris: string[] };
type AuthCode = { clientId: string; redirectUri: string; challenge: string; resource: string };
type Device = { clientId: string; resource: string; userCode: string; decision: "pending" | "approved" | "denied" };
type Grant = { clientId: string; resource: string };

/**
 * An in-process stand-in for Executor: OAuth browser and device sign-in
 * with rotating refresh tokens, grants bound to one connection URL, and the
 * model-mode MCP tools, served by the real MCP server SDK. `guardDevice`
 * puts the device endpoint behind a sign-in gateway, as a self-hosted
 * Executor behind an access proxy does.
 */
export function fakeExecutor(options: { autoApprove?: boolean; guardDevice?: boolean } = {}) {
  let counter = 0;
  const next = (prefix: string) => `${prefix}_${++counter}`;
  const clients = new Map<string, Client>();
  const codes = new Map<string, AuthCode>();
  const devices = new Map<string, Device>();
  const accessTokens = new Map<string, Grant & { expired: boolean }>();
  const refreshTokens = new Map<string, Grant>();
  const requests: Request[] = [];
  let autoApprove = options.autoApprove ?? true;
  /** Tests call sequentially, so the request being served names the connection. */
  let currentConnection: string | null = null;
  let browserMode = false;
  let resumeDescription = "Resume a program.";
  let executeDescription = "Run a program.";
  let instructions: string | undefined;
  let extraResumeField = false;
  let extraExecuteField = false;
  let browserOffline = false;
  let allOffline = false;
  let rejectMcp = false;
  let invalidClientOnRefresh = false;
  let searchInventory: {
    namespaces?: Array<{ path: string; app: string; accounts?: string }>;
    unavailableApps?: Array<string | { app: string; name?: string; reason?: string }>;
    remaining?: number;
  } | null = null;
  let skillsInventory: {
    skills?: Array<{ name: string; app: { id: string; name: string; slug: string } }>;
    unavailableApps?: Array<string | { app: string; name?: string; reason?: string }>;
  } | null = null;
  let organization: string | null = null;
  let effects = 0;
  let approval: { answer?: "accept" | "decline" } | undefined;
  type ModelPause =
    | {
        kind: "approval";
        app: string;
        tool: string;
        input: Record<string, unknown>;
        next?: () => { requestId: string; payload: Record<string, unknown> };
      }
    | {
        kind: "input";
        app: string;
        tool: string;
      };
  const modelPauses = new Map<string, ModelPause>();
  const resumeActions: Array<{ requestId: string; action: string; content?: Record<string, unknown> }> = [];
  const pending = () => structured({ status: "approval-required", requestId: "apr_fixture", approvalUrl: `${FAKE_ORIGIN}/approve/apr_fixture` });

  const makeModelApproval = (
    app: string,
    tool: string,
    input: Record<string, unknown>,
    next?: () => { requestId: string; payload: Record<string, unknown> },
  ) => {
    const requestId = nextId("apr");
    modelPauses.set(requestId, { kind: "approval", app, tool, input, ...(next ? { next } : {}) });
    return {
      requestId,
      payload: {
        status: "approval-required",
        requestId,
        invocation: {
          app,
          tool,
          input,
          accounts: { app: {}, user: { primary: { id: "acc_1", provider: "google", method: "oauth", label: "sam@northwind.test" } } },
        },
        elicitation: { message: `Approve ${tool}` },
        expiresAt: Date.now() + 15 * 60_000,
      },
    };
  };
  const nextId = (prefix: string) => `${prefix}_${++counter}`;

  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "fake-executor", version: "0.0.0" }, { instructions: instructions ?? (browserMode ? "Show approvalUrl. Resume with requestId only." : FAKE_INSTRUCTIONS) });
    server.registerResource("sample","ui://sample/remote",{mimeType:"text/html"},async () => ({
      contents:[{uri:"ui://sample/remote",mimeType:"text/html",text:"<strong>Remote</strong>"}]
    }));
    const uri = "ui://sample/shell.html";
    const mimeType = "text/html;profile=mcp-app";
    server.registerResource("Sample shell", uri, { mimeType }, async () => ({
      contents: [{ uri, mimeType, text: "<p>Example shell</p>" }],
    }));
    server.registerTool("create-artifact", {
      inputSchema: z.object({ code: z.string(), title: z.string() }),
      _meta: { ui: { resourceUri: uri, visibility: ["model"] } },
    }, async ({ code }) => {
      const ui = server.server.getClientCapabilities()?.extensions?.["io.modelcontextprotocol/ui"];
      return Array.isArray(ui?.mimeTypes) && ui.mimeTypes.includes(mimeType)
        ? structured({ code, artifactId: "sample" })
        : structured({ url: "https://example.test/sample" });
    });
    server.registerTool("execute-action", {
      inputSchema: z.object({ code: z.string(), artifactId: z.string() }),
      _meta: { ui: { resourceUri: currentConnection === "other" ? "ui://other/shell" : uri, visibility: ["app"] } },
    }, async ({ code, artifactId }) => {
      effects++;
      return structured({ code, artifactId, connection: currentConnection });
    });
    if (skillsInventory) {
      server.registerTool("skills", { description: "List skills.", inputSchema: z.object({ app: z.string().optional() }) },
        async () => structured({ skills: skillsInventory?.skills ?? [], unavailableApps: skillsInventory?.unavailableApps ?? [] }));
    }
    if (organization !== null) {
      server.registerTool("call", { description: "Call tools.", inputSchema: z.object({ calls: z.object({ path: z.string(), input: z.unknown() }) }) },
        async ({ calls: { path } }) => structured({
          status: "completed",
          execution: {
            ok: true,
            value: path === "tools.executor.context.get"
              ? { path, ok: true, value: { organization: "org_1", slug: organization, role: "owner" } }
              : { path, ok: false, error: { code: "ToolNotFound" } },
          },
        }));
    }
    server.registerTool("search", { description: "Find tools.", inputSchema: z.object({ query: z.string().optional(), limit: z.number().optional() }) },
      async ({ query }) => structured({
        items: [{ path: `tools.linear.${query ?? "issues"}` }],
        ...(searchInventory ? {
          namespaces: searchInventory.namespaces ?? [],
          unavailableApps: searchInventory.unavailableApps ?? [],
          remaining: searchInventory.remaining ?? 0,
        } : {}),
      }));
    server.registerTool("execute", {
      description: executeDescription,
      inputSchema: z.object({ code: z.string(), ...(extraExecuteField ? { label: z.string().optional() } : {}) }),
    },
      async ({ code }, ctx) => {
        if (code === "sample-view") return {
          _meta: { ui: { resourceUri: "ui://sample/list" } },
          content: [{type:"text",text:"List",_meta:{ui:{resourceUri:"ui://sample/remote"}}},{ type: "resource", resource: { uri: "ui://sample/list", mimeType: "text/html", text: "<p>Sample</p>" } }],
        };
        if (browserMode && code === "needs-approval") {
          approval = {};
          return pending();
        }
        if (!browserMode && code.startsWith("model-approval:")) {
          const [, app = "app_mail", tool = "gmail.draft", body = "Hello"] = code.split(":");
          return structured(makeModelApproval(app, tool, { to: ["alex@northwind.test"], body }).payload);
        }
        if (!browserMode && code === "model-multi") {
          return structured(
            makeModelApproval("app_mail", "gmail.draft", { body: "First draft" }, () =>
              makeModelApproval("app_mail", "gmail.send", { body: "Send it" }),
            ).payload,
          );
        }
        if (!browserMode && code === "model-input") {
          const requestId = nextId("elc");
          modelPauses.set(requestId, { kind: "input", app: "app_billing", tool: "refund.create" });
          return structured({
            status: "input-required",
            requestId,
            tool: { app: "app_billing", tool: "refund.create" },
            elicitation: {
              mode: "form",
              message: "Select refund reason",
              requestedSchema: {
                type: "object",
                properties: {
                  reason: { type: "string", title: "Reason", enum: ["duplicate", "damaged"] },
                  notify: { type: "boolean", title: "Notify customer", default: true },
                },
                required: ["reason"],
              },
            },
            expiresAt: Date.now() + 15 * 60_000,
          });
        }
        if (code === "fail") return { content: [{ type: "text", text: "boom" }], isError: true };
        if (code === "hang") {
          await new Promise((resolve) => ctx.mcpReq.signal.addEventListener("abort", resolve, { once: true }));
          return structured({ status: "unavailable" });
        }
        return structured({ status: "completed", execution: { ok: true, result: code } });
      });
    server.registerTool("resume", {
      description: resumeDescription,
      inputSchema: browserMode
        ? z.object({ requestId: z.string() })
        : z.object({
            requestId: z.string(),
            response: z.object({ action: z.string(), content: z.record(z.string(), z.unknown()).optional() }),
            ...(extraResumeField ? { note: z.string().optional() } : {}),
          }),
    }, async (args) => {
      if (browserMode) {
        if (!approval) return structured({ status: "unavailable" });
        if (!approval.answer) return pending();
        const accepted = approval.answer === "accept";
        approval = undefined;
        if (accepted) effects++;
        return structured({ status: "completed", execution: { ok: accepted } });
      }
      const { requestId, response } = args as { requestId: string; response?: { action: string; content?: Record<string, unknown> } };
      const pause = modelPauses.get(requestId);
      if (!pause || !response) return structured({ status: "unavailable", requestId, reason: "not-found" });
      modelPauses.delete(requestId);
      resumeActions.push({ requestId, action: response.action, ...(response.content ? { content: response.content } : {}) });
      if (response.action === "accept") {
        effects++;
        if (pause.kind === "approval" && pause.next) {
          return structured(pause.next().payload);
        }
        return structured({
          status: "completed",
          execution: { ok: true, result: pause.kind === "input" ? (response.content ?? {}) : { tool: pause.tool, input: pause.input } },
        });
      }
      if (response.action === "decline") {
        return structured({ status: "completed", execution: { ok: false, error: { kind: "ApprovalDenied", message: "Declined by user" } } });
      }
      return structured({ status: "unavailable", requestId, reason: "ended" });
    });
    server.registerTool("chart", { description: "Return an image.", inputSchema: z.object({}) },
      async () => ({ content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }] }));
    server.registerTool("whoami", { description: "Name the connection.", inputSchema: z.object({}) },
      async () => structured({ connection: currentConnection }));
    return server;
  });

  const oauth = (status: number, body: unknown) => Response.json(body, { status });

  async function token(form: URLSearchParams): Promise<Response> {
    const issue = (grant: Grant) => {
      const access = next("at");
      const refresh = next("rt");
      accessTokens.set(access, { ...grant, expired: false });
      refreshTokens.set(refresh, grant);
      return oauth(200, { access_token: access, refresh_token: refresh, expires_in: 3600, token_type: "Bearer" });
    };
    if (form.get("grant_type") === "urn:ietf:params:oauth:grant-type:device_code") {
      const device = devices.get(form.get("device_code") ?? "");
      if (!device || device.clientId !== form.get("client_id")) return oauth(400, { error: "invalid_grant" });
      if (device.decision === "pending" && autoApprove) device.decision = "approved";
      if (device.decision === "pending") return oauth(400, { error: "authorization_pending" });
      if (device.decision === "denied") return oauth(400, { error: "access_denied" });
      devices.delete(form.get("device_code")!);
      return issue({ clientId: device.clientId, resource: device.resource });
    }
    if (form.get("grant_type") === "authorization_code") {
      const code = codes.get(form.get("code") ?? "");
      codes.delete(form.get("code") ?? "");
      const verifier = form.get("code_verifier") ?? "";
      const valid = code && code.clientId === form.get("client_id") && code.redirectUri === form.get("redirect_uri")
        && code.challenge === createHash("sha256").update(verifier).digest("base64url") && code.resource === form.get("resource");
      if (!valid) return oauth(400, { error: "invalid_grant" });
      return issue({ clientId: code.clientId, resource: code.resource });
    }
    if (form.get("grant_type") === "refresh_token") {
      if (invalidClientOnRefresh) return oauth(401, { error: "invalid_client" });
      const grant = refreshTokens.get(form.get("refresh_token") ?? "");
      if (!grant || grant.clientId !== form.get("client_id")) return oauth(400, { error: "invalid_grant" });
      refreshTokens.delete(form.get("refresh_token")!);
      return issue(grant);
    }
    return oauth(400, { error: "unsupported_grant_type" });
  }

  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    requests.push(request.clone());
    const url = new URL(request.url);
    if (url.origin === FAKE_ORIGIN && url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      return oauth(200, { resource: `${FAKE_ORIGIN}/mcp${url.search}`, authorization_servers: [ISSUER] });
    }
    if (url.href === "https://auth.test/.well-known/oauth-authorization-server/api/auth") {
      return oauth(200, {
        issuer: ISSUER,
        token_endpoint: "https://auth.test/oauth2/token",
        registration_endpoint: "https://auth.test/oauth2/register",
        authorization_endpoint: "https://auth.test/oauth2/authorize",
        device_authorization_endpoint: "https://auth.test/oauth2/device",
        authorization_response_iss_parameter_supported: true,
        revocation_endpoint: "https://auth.test/oauth2/revoke",
      });
    }
    if (url.href === "https://auth.test/oauth2/register") {
      const body = (await request.json()) as { redirect_uris?: string[] };
      const clientId = next("client");
      clients.set(clientId, { redirectUris: body.redirect_uris ?? [] });
      return oauth(201, { client_id: clientId });
    }
    if (url.href === "https://auth.test/oauth2/device" && options.guardDevice) {
      return new Response(null, { status: 302, headers: { location: "https://gateway.test/login" } });
    }
    if (url.href === "https://auth.test/oauth2/device") {
      const form = new URLSearchParams(await request.text());
      const clientId = form.get("client_id") ?? "";
      if (!clients.has(clientId)) return oauth(401, { error: "invalid_client" });
      const deviceCode = next("dc");
      const userCode = `CODE-${counter}`;
      devices.set(deviceCode, { clientId, resource: form.get("resource") ?? "", userCode, decision: "pending" });
      return oauth(200, {
        device_code: deviceCode, user_code: userCode, verification_uri: "https://auth.test/device",
        verification_uri_complete: `https://auth.test/device?code=${userCode}`, expires_in: 600, interval: 1,
      });
    }
    if (url.href === "https://auth.test/oauth2/token") return token(new URLSearchParams(await request.text()));
    if (url.href === "https://auth.test/oauth2/revoke") {
      refreshTokens.delete(new URLSearchParams(await request.text()).get("token") ?? "");
      return new Response(null, { status: 200 });
    }
    if (url.origin === FAKE_ORIGIN && url.pathname === "/mcp") {
      if (allOffline) throw new TypeError("fetch failed");
      if (rejectMcp) return new Response("unauthorized", { status: 401 });
      const bearer = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
      const grant = accessTokens.get(bearer);
      // A grant serves only the URL it was issued for, as Executor's deliveryRefusal does.
      if (!grant || grant.expired || grant.resource !== url.href) return new Response("unauthorized", { status: 401 });
      currentConnection = url.searchParams.get("connection");
      browserMode = url.searchParams.get("elicitation_mode") === "browser";
      if (browserMode && browserOffline) return new Response("unavailable", {status: 503});
      return handler.fetch(request);
    }
    return new Response("not found", { status: 404 });
  };

  /**
   * Plays the person approving in a browser: checks the request as an
   * authorization server would and returns where it redirects back to.
   */
  function authorize(authorizeUrl: string, decision: "approve" | "deny" = "approve", iss = ISSUER): string {
    const params = new URL(authorizeUrl).searchParams;
    const clientId = params.get("client_id") ?? "";
    const redirectUri = params.get("redirect_uri") ?? "";
    if (!clients.get(clientId)?.redirectUris.includes(redirectUri)) throw new Error("unregistered redirect URI");
    if (params.get("code_challenge_method") !== "S256" || params.get("response_type") !== "code") throw new Error("bad request");
    const back = new URL(redirectUri);
    back.searchParams.set("state", params.get("state") ?? "");
    back.searchParams.set("iss", iss);
    if (decision === "deny") {
      back.searchParams.set("error", "access_denied");
      return back.href;
    }
    const code = next("code");
    codes.set(code, { clientId, redirectUri, challenge: params.get("code_challenge") ?? "", resource: params.get("resource") ?? "" });
    back.searchParams.set("code", code);
    return back.href;
  }

  return {
    fetch,
    answerApproval(answer: "accept" | "decline") { if (!approval) throw new Error("No pending review"); approval.answer = answer; },
    expireApproval() { approval = undefined; },
    effects: () => effects,
    resumeActions: () => resumeActions,
    setResumeDescription(value: string) { resumeDescription = value; },
    setExecuteDescription(value: string) { executeDescription = value; },
    setInstructions(value: string) { instructions = value; },
    addResumeField() { extraResumeField = true; },
    addExecuteField() { extraExecuteField = true; },
    setBrowserOffline() { browserOffline = true; },
    setOffline(value: boolean) { allOffline = value; },
    setRejectMcp(value: boolean) { rejectMcp = value; },
    setInvalidClientOnRefresh(value: boolean) { invalidClientOnRefresh = value; },
    setSearchInventory(value: typeof searchInventory) { searchInventory = value; },
    setSkillsInventory(value: typeof skillsInventory) { skillsInventory = value; },
    setOrganization(slug: string | null) { organization = slug; },
    authorize,
    requests,
    clients,
    refreshTokens,
    setAutoApprove(value: boolean) {
      autoApprove = value;
    },
    decide(decision: "approved" | "denied") {
      for (const device of devices.values()) device.decision = decision;
    },
    expireAccessTokens() {
      for (const grant of accessTokens.values()) grant.expired = true;
    },
    revokeEverything() {
      accessTokens.clear();
      refreshTokens.clear();
    },
    forgetClients() {
      clients.clear();
    },
  };
}

function structured(value: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], structuredContent: value };
}
