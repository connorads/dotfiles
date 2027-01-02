import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost, makePluginAgentConfigurationContext, makeMessageDispatchHookContext } from "@get-bb/plugin-sdk/testing";
import type { View } from "./apps.ts";
import type { StateView } from "../contracts.ts";
import { createPlugin } from "../server.ts";
import { connectionUrl, fakeExecutor } from "./fake-executor.ts";

const instant = async (_ms: number, signal: AbortSignal) => {
  if (signal.aborted) throw signal.reason;
  await new Promise((resolve) => setImmediate(resolve));
};

async function setup(options: { autoApprove?: boolean; guardDevice?: boolean; appUrl?: string | null } = {}) {
  const executor = fakeExecutor(options);
  let reloads = 0;
  const factory = () => createPlugin({ fetch: executor.fetch, sleep: instant, reload: () => reloads++ });
  const first = createFakePluginHost({
    pluginId: "executor",
    loopbackBaseUrl: "http://127.0.0.1:38886",
    ...(options.appUrl !== undefined ? { appUrl: options.appUrl } : {}),
    sdk: {
      projects: {
        list: async () => [
          { id: "proj-acme", name: "Acme" } as never,
          { id: "proj-untrusted", name: "Untrusted" } as never,
        ],
      },
    },
  });
  await factory()(first.bb);
  /** A reload hands back a new host; every helper follows the current one. */
  let host = first;
  const rpc = <T>(method: string, input: unknown = null) => host.harness.behavior.callRpc(method, input) as Promise<T>;
  const state = () => rpc<StateView>("state");
  const waitFor = async (check: (s: StateView) => boolean) => {
    for (let i = 0; i < 200; i++) {
      const s = await state();
      if (check(s)) return s;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.fail(`state never matched: ${JSON.stringify(await state())}`);
  };
  /** The browser leg: approve at the authorization server, then follow its redirect into BB. */
  const approveInBrowser = async (id: string, decision: "approve" | "deny" = "approve", iss?: string) => {
    const pending = await waitFor((s) => s.signIns.some((x) => x.id === id && x.kind === "browser"));
    const signIn = pending.signIns.find((x) => x.id === id);
    assert.ok(signIn?.kind === "browser");
    const back = new URL(executor.authorize(signIn.url, decision, iss));
    assert.equal(`${back.origin}${back.pathname}`, "http://127.0.0.1:38886/api/v1/plugins/executor/http/oauth/callback");
    return host.harness.behavior.fetchHttp("GET", `/oauth/callback${back.search}`);
  };
  /** Adds and signs in to a connection in the browser. */
  const connect = async (name: string, id: string, mode: "model" | "browser" = "model") => {
    const added = await rpc<{ ok: boolean; id: string }>("add", { name, url: connectionUrl(id) + (mode === "browser" ? "&elicitation_mode=browser" : "") });
    assert.ok(added.ok);
    await rpc("signIn", { id: added.id, method: "browser" });
    const page = await approveInBrowser(added.id);
    assert.equal(page.status, 200);
    await waitFor((s) => s.connections.find((c) => c.id === added.id)?.status === "signed-in" && s.toolsReady);
    return added.id;
  };
  const reload = async () => {
    host = await host.harness.lifecycle.reload(factory());
  };
  const tools = async (threadId = "thread-test") =>
    (await host.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({ thread: { id: threadId } as never }))).tools.map((t) => t.name);
  const whoami = async (threadId: string) => {
    const result = await host.harness.behavior.callAgentTool("executor_whoami", {}, { threadId });
    assert.ok(typeof result !== "string" && !result.isError, JSON.stringify(result));
    return JSON.parse((result.content[0] as { text: string }).text).connection as string;
  };
  return {
    executor, rpc, state, waitFor, connect, approveInBrowser, reload, tools, whoami,
    reloads: () => reloads,
    get harness() {
      return host.harness;
    },
  };
}

test("starts with no tools and no connections", async () => {
  const t = await setup();
  assert.deepEqual(await t.tools(), []);
  assert.deepEqual((await t.state()).connections, []);
  await t.harness.lifecycle.dispose();
});

test("draft selection applies before first-session tools, survives reload, and leaves other threads alone", async () => {
  const t = await setup();
  await t.connect("Coding", "c_1");
  const ops = await t.connect("Ops", "c_2");
  await t.reload();
  const hook = t.harness.inspection.registrations.hooks["message.dispatch"];
  assert.ok(hook);
  await hook(makeMessageDispatchHookContext({ thread: { id: "draft-off" }, experimental_submission: {
    pluginId: "executor", data: { executorChoice: { kind: "off" } },
  } }));
  assert.ok((await t.tools("draft-off")).length > 0);
  const offResult = await t.harness.behavior.callAgentTool("executor_whoami", {}, { threadId: "draft-off" });
  assert.ok(typeof offResult !== "string" && offResult.isError);
  assert.ok((await t.tools("unrelated")).length > 0);
  await hook(makeMessageDispatchHookContext({ thread: { id: "draft-ops" }, experimental_submission: {
    pluginId: "executor", data: { executorChoice: { kind: "connection", id: ops } },
  } }));
  assert.equal(await t.whoami("draft-ops"), "c_2");
  await hook(makeMessageDispatchHookContext({ thread: { id: "unrelated" }, experimental_submission: {
    pluginId: "other-plugin", data: { executorChoice: { kind: "off" } },
  } }));
  assert.ok((await t.tools("unrelated")).length > 0);
  await t.reload();
  const offAfterReload = await t.harness.behavior.callAgentTool("executor_whoami", {}, { threadId: "draft-off" });
  assert.ok(typeof offAfterReload !== "string" && offAfterReload.isError);
  await t.harness.lifecycle.dispose();
});

test("browser sign-in stores the grant, learns the tools and asks for one reload", async () => {
  const t = await setup();
  await t.connect("Coding", "c_1");
  assert.equal(t.reloads(), 1);
  await t.reload();
  assert.deepEqual(await t.tools(), ["executor_create-artifact", "executor_search", "executor_execute", "executor_chart", "executor_whoami"]);
  const config = await t.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext());
  assert.match(config.instructions ?? "", /executor_skills/);
  await t.harness.lifecycle.dispose();
});

test("a callback works once and must come from the issuer", async () => {
  const t = await setup();
  const added = await t.rpc<{ ok: true; id: string }>("add", { name: "Coding", url: connectionUrl("c_1") });
  await t.rpc("signIn", { id: added.id, method: "browser" });
  const forged = await t.approveInBrowser(added.id, "approve", "https://evil.test/api/auth");
  assert.equal(forged.status, 400);
  assert.match((await t.state()).errors[added.id] ?? "", /different server/);
  const replay = await t.harness.behavior.fetchHttp("GET", "/oauth/callback?state=made-up&code=x");
  assert.equal(replay.status, 400);
  assert.equal((await t.state()).connections[0]?.status, "signed-out");
  await t.harness.lifecycle.dispose();
});

test("a declined browser sign-in stays signed out with the reason", async () => {
  const t = await setup();
  const added = await t.rpc<{ ok: true; id: string }>("add", { name: "Coding", url: connectionUrl("c_1") });
  await t.rpc("signIn", { id: added.id, method: "browser" });
  const page = await t.approveInBrowser(added.id, "deny");
  assert.equal(page.status, 400);
  const s = await t.state();
  assert.equal(s.connections[0]?.status, "signed-out");
  assert.match(s.errors[added.id] ?? "", /declined/);
  await t.harness.lifecycle.dispose();
});

test("a server that guards device sign-in says so instead of failing vaguely", async () => {
  const t = await setup({ guardDevice: true });
  const added = await t.rpc<{ ok: true; id: string }>("add", { name: "Self-hosted", url: connectionUrl("c_1") });
  await t.rpc("signIn", { id: added.id, method: "device" });
  const s = await t.waitFor((x) => x.errors[added.id] !== undefined);
  assert.match(s.errors[added.id] ?? "", /redirects to gateway\.test.*Use Sign in instead/);
  assert.equal(s.connections[0]?.status, "signed-out");
  await t.harness.lifecycle.dispose();
});

test("device sign-in shows a code and completes once approved", async () => {
  const t = await setup({ autoApprove: false });
  const added = await t.rpc<{ ok: true; id: string }>("add", { name: "Coding", url: connectionUrl("c_1") });
  await t.rpc("signIn", { id: added.id, method: "device" });
  const pending = await t.waitFor((s) => s.signIns.length === 1);
  assert.equal(pending.connections[0]?.status, "signing-in");
  const signIn = pending.signIns[0];
  assert.ok(signIn?.kind === "device");
  assert.match(signIn.verificationUriComplete ?? "", /code=CODE-/);
  t.executor.decide("approved");
  await t.waitFor((s) => s.connections[0]?.status === "signed-in" && s.toolsReady);
  await t.harness.lifecycle.dispose();
});

test("a declined device sign-in reports the reason and stays signed out", async () => {
  const t = await setup({ autoApprove: false });
  const added = await t.rpc<{ ok: true; id: string }>("add", { name: "Coding", url: connectionUrl("c_1") });
  await t.rpc("signIn", { id: added.id, method: "device" });
  await t.waitFor((s) => s.signIns.length === 1);
  t.executor.decide("denied");
  const s = await t.waitFor((x) => x.errors[added.id] !== undefined);
  assert.equal(s.connections[0]?.status, "signed-out");
  assert.match(s.errors[added.id] ?? "", /declined/);
  await t.harness.lifecycle.dispose();
});

test("each thread calls its own connection and can switch without a restart", async () => {
  const t = await setup();
  const coding = await t.connect("Coding", "c_1");
  const ops = await t.connect("Ops", "c_2");
  await t.reload();
  assert.equal(await t.whoami("thread-a"), "c_1", "the first connection is the default");
  await t.rpc("setThreadChoice", { threadId: "thread-b", choice: { kind: "connection", id: ops } });
  assert.equal(await t.whoami("thread-b"), "c_2");
  assert.equal(await t.whoami("thread-a"), "c_1");
  await t.rpc("setThreadChoice", { threadId: "thread-b", choice: { kind: "connection", id: coding } });
  assert.equal(await t.whoami("thread-b"), "c_1");
  await t.rpc("setDefault", { id: ops });
  assert.equal(await t.whoami("thread-a"), "c_2");
  await t.harness.lifecycle.dispose();
});

test("a thread's choice survives a plugin reload", async () => {
  const t = await setup();
  await t.connect("Coding", "c_1");
  const ops = await t.connect("Ops", "c_2");
  await t.rpc("setThreadChoice", { threadId: "thread-b", choice: { kind: "connection", id: ops } });
  await t.reload();
  assert.deepEqual(await t.rpc("threadChoice", { threadId: "thread-b" }), { kind: "connection", id: ops });
  assert.equal(await t.whoami("thread-b"), "c_2");
  await t.harness.lifecycle.dispose();
});

test("turning Executor off keeps static tools and refuses calls", async () => {
  const t = await setup();
  await t.connect("Coding", "c_1");
  await t.reload();
  const beforeTools = await t.tools("thread-off");
  await t.rpc("setThreadChoice", { threadId: "thread-off", choice: { kind: "off" } });
  assert.deepEqual(await t.tools("thread-off"), beforeTools);
  const result = await t.harness.behavior.callAgentTool("executor_whoami", {}, { threadId: "thread-off" });
  assert.ok(typeof result !== "string" && result.isError);
  assert.match((result.content[0] as { text: string }).text, /off for this thread/);
  await t.harness.lifecycle.dispose();
});

test("an expired access token is refreshed once and the rotated refresh token saved", async () => {
  const t = await setup();
  await t.connect("Coding", "c_1");
  await t.reload();
  const before = [...t.executor.refreshTokens.keys()];
  t.executor.expireAccessTokens();
  assert.equal(await t.whoami("thread-a"), "c_1");
  const after = [...t.executor.refreshTokens.keys()];
  assert.equal(after.length, 1);
  assert.notDeepEqual(after, before, "the refresh token rotated");
  t.executor.expireAccessTokens();
  assert.equal(await t.whoami("thread-a"), "c_1", "the saved rotated token works again");
  await t.harness.lifecycle.dispose();
});

test("a revoked sign-in turns into signed-out with a clear message", async () => {
  const t = await setup();
  const id = await t.connect("Coding", "c_1");
  await t.reload();
  t.executor.revokeEverything();
  const first = await t.harness.behavior.callAgentTool("executor_whoami", {}, { threadId: "thread-a" });
  assert.ok(typeof first !== "string" && first.isError);
  const second = await t.harness.behavior.callAgentTool("executor_whoami", {}, { threadId: "thread-a" });
  assert.ok(typeof second !== "string" && second.isError);
  assert.match((second.content[0] as { text: string }).text, /Sign in again|signed out/);
  assert.equal((await t.state()).connections.find((c) => c.id === id)?.status, "signed-out");
  await t.harness.lifecycle.dispose();
});

test("signing out revokes the refresh token", async () => {
  const t = await setup();
  const id = await t.connect("Coding", "c_1");
  assert.equal(t.executor.refreshTokens.size, 1);
  await t.rpc("signOut", { id });
  assert.equal(t.executor.refreshTokens.size, 0);
  assert.equal((await t.state()).connections[0]?.status, "signed-out");
  await t.harness.lifecycle.dispose();
});

test("a device client registration the server forgot is replaced", async () => {
  const t = await setup();
  const added = await t.rpc<{ ok: true; id: string }>("add", { name: "Coding", url: connectionUrl("c_1") });
  const id = added.id;
  await t.rpc("signIn", { id, method: "device" });
  await t.waitFor((s) => s.connections[0]?.status === "signed-in");
  await t.rpc("signOut", { id });
  t.executor.forgetClients();
  await t.rpc("signIn", { id, method: "device" });
  await t.waitFor((s) => s.connections[0]?.status === "signed-in");
  await t.harness.lifecycle.dispose();
});

test("tokens never appear in RPC state", async () => {
  const t = await setup();
  await t.connect("Coding", "c_1");
  const raw = JSON.stringify(await t.state());
  assert.ok(!/at_\d|rt_\d/.test(raw), raw);
  await t.harness.lifecycle.dispose();
});

test("passes results through: structured once, images, upstream errors", async () => {
  const t = await setup();
  await t.connect("Coding", "c_1");
  await t.reload();
  assert.deepEqual(await t.harness.behavior.callAgentTool("executor_execute", { code: "return 1" }), {
    content: [{ type: "text", text: JSON.stringify({ status: "completed", execution: { ok: true, result: "return 1" } }) }],
  });
  assert.deepEqual(await t.harness.behavior.callAgentTool("executor_chart", {}), {
    content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }],
  });
  assert.deepEqual(await t.harness.behavior.callAgentTool("executor_execute", { code: "fail" }), {
    content: [{ type: "text", text: "boom" }],
    isError: true,
  });
  await t.harness.lifecycle.dispose();
});

test("speaks stateless MCP 2026-07-28 with the token only in the header", async () => {
  const t = await setup();
  await t.connect("Coding", "c_1");
  await t.reload();
  await t.harness.behavior.callAgentTool("executor_search", { query: "issues" });
  const mcp = t.executor.requests.filter((r) => new URL(r.url).pathname === "/mcp");
  const call = mcp.find((r) => r.headers.get("mcp-method") === "tools/call");
  assert.equal(call?.headers.get("mcp-protocol-version"), "2026-07-28");
  assert.ok(mcp.every((r) => !r.headers.has("mcp-session-id")));
  assert.ok(mcp.every((r) => /^Bearer at_\d+$/.test(r.headers.get("authorization") ?? "") && !r.url.includes("at_")));
  await t.harness.lifecycle.dispose();
});


test("model and browser connections retain separate tools, instructions and OAuth resources", async () => {
  const t = await setup();
  try {
    const model = await t.connect("Model", "c_model");
    const browser = await t.connect("Browser", "c_browser", "browser");
    await t.reload();
    await t.rpc("setThreadChoice", {threadId: "model", choice: {kind: "connection", id: model}});
    await t.rpc("setThreadChoice", {threadId: "browser", choice: {kind: "connection", id: browser}});
    assert.ok((await t.tools("model")).includes("executor_execute"));
    assert.ok(!(await t.tools("model")).includes("executor_resume"));
    assert.deepEqual(await t.tools("model"), await t.tools("browser"));
    assert.ok((await t.tools("browser")).includes("executor_browser_resume"));
    assert.ok(!(await t.tools("browser")).includes("executor_resume"));
    const configuration = await t.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({thread: {id: "browser"} as never}));
    assert.match(configuration.instructions ?? "", /`requestId` only/);
    const definitions = t.harness.inspection.registrations.agentTools;
    const browserTool = definitions.find(tool => tool.name === "executor_browser_resume");
    assert.ok(browserTool);
    assert.deepEqual((browserTool.inputSchema as {required: string[]}).required, ["requestId"]);
    const rawState = await t.state();
    assert.match(rawState.connections.find(c => c.id === browser)?.url ?? "", /connection=c_browser&elicitation_mode=browser/);
    const stale = await t.harness.behavior.callAgentTool("executor_execute", {code: "ok"}, {threadId: "browser"});
    assert.ok(typeof stale !== "string" && stale.isError);
    const wrong = await t.harness.behavior.callAgentTool("executor_browser_resume", {requestId: "apr_fixture"}, {threadId: "model"});
    assert.ok(typeof wrong !== "string" && wrong.isError);
    await t.rpc("setThreadChoice", {threadId: "browser", choice: {kind: "off"}});
    const offBrowser = await t.harness.behavior.callAgentTool("executor_browser_resume", {requestId: "apr_fixture"}, {threadId: "browser"});
    assert.ok(typeof offBrowser !== "string" && offBrowser.isError);
  } finally { await t.harness.lifecycle.dispose(); }
});

test("browser approval links survive BB, stay pending, and resume once without repeating execute", async () => {
  const t = await setup();
  try {
    await t.connect("Browser", "c_browser", "browser");
    await t.reload();
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await t.harness.behavior.callAgentTool(name, args, {threadId: "browser"});
      assert.ok(typeof result !== "string" && !result.isError, JSON.stringify(result));
      return JSON.parse((result.content[0] as {text: string}).text);
    };
    for (const decision of ["accept", "decline", "expire"] as const) {
      const pending = await call("executor_browser_execute", {code: "needs-approval"});
      assert.match(pending.approvalUrl, /^https:\/\/executor.test\/approve\//);
      const before = t.executor.effects();
      assert.equal((await call("executor_browser_resume", {requestId: pending.requestId})).status, "approval-required");
      assert.equal(t.executor.effects(), before);
      if (decision === "expire") t.executor.expireApproval();
      else t.executor.answerApproval(decision);
      const finished = await call("executor_browser_resume", {requestId: pending.requestId});
      assert.equal(finished.status, decision === "expire" ? "unavailable" : "completed");
      assert.equal(t.executor.effects(), before + Number(decision === "accept"));
      assert.equal((await call("executor_browser_resume", {requestId: pending.requestId})).status, "unavailable");
      assert.equal(t.executor.effects(), before + Number(decision === "accept"));
    }
    const executions = await Promise.all(t.executor.requests.filter(r => r.method === "POST" && new URL(r.url).pathname === "/mcp").map(r => r.clone().json()));
    assert.equal(executions.filter(r => r.method === "tools/call" && r.params?.name === "execute").length, 3);
    assert.ok(executions.filter(r => r.method === "tools/call" && r.params?.name === "resume").every(r => !Object.hasOwn(r.params.arguments, "response")));
  } finally { await t.harness.lifecycle.dispose(); }
});

test("a same-name tool description change refreshes registration once", async () => {
  const t = await setup();
  try {
    await t.connect("Model", "c_model");
    await t.reload();
    const before = t.reloads();
    t.executor.setExecuteDescription("Updated execute instructions.");
    await t.reload();
    for (let i = 0; i < 200 && t.reloads() === before; i++) await new Promise(resolve => setTimeout(resolve, 2));
    assert.equal(t.reloads(), before + 1);
    await t.reload();
    assert.equal(t.harness.inspection.registrations.agentTools.find(tool => tool.name === "executor_execute")?.description, "Updated execute instructions.");
    assert.equal(t.reloads(), before + 1);
  } finally { await t.harness.lifecycle.dispose(); }
});


test("schema-only and instruction-only changes reload the matching registration", async () => {
  const t = await setup();
  try {
    await t.connect("Model", "c_model");
    await t.reload();
    for (const change of ["schema", "instructions"] as const) {
      const before = t.reloads();
      if (change === "schema") t.executor.addExecuteField();
      else t.executor.setInstructions("Updated server-only instructions.");
      await t.reload();
      for (let i = 0; i < 200 && t.reloads() === before; i++) await new Promise(resolve => setTimeout(resolve, 2));
      assert.equal(t.reloads(), before + 1);
      await t.reload();
      if (change === "schema") {
        const schema = t.harness.inspection.registrations.agentTools.find(tool => tool.name === "executor_execute")?.inputSchema as {properties: Record<string, unknown>};
        assert.ok(Object.hasOwn(schema.properties, "label"));
      } else {
        const configuration = await t.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext());
        assert.match(configuration.instructions ?? "", /executor_skills/);
      }
    }
  } finally { await t.harness.lifecycle.dispose(); }
});

test("a failed browser refresh keeps cached browser tools and refreshed model tools", async () => {
  const t = await setup();
  try {
    await t.connect("Model", "c_model");
    const browser = await t.connect("Browser", "c_browser", "browser");
    await t.reload();
    t.executor.setBrowserOffline();
    t.executor.setExecuteDescription("Refreshed while browser is unavailable.");
    const before = t.reloads();
    await t.reload();
    for (let i = 0; i < 200 && t.reloads() === before; i++) await new Promise(resolve => setTimeout(resolve, 2));
    assert.equal(t.reloads(), before + 1);
    await t.reload();
    assert.equal(await t.whoami("model"), "c_model");
    assert.equal(t.harness.inspection.registrations.agentTools.find(tool => tool.name === "executor_execute")?.description, "Refreshed while browser is unavailable.");
    await t.rpc("setThreadChoice", {threadId: "browser", choice: {kind: "connection", id: browser}});
    assert.ok((await t.tools("browser")).includes("executor_browser_resume"));
  } finally { await t.harness.lifecycle.dispose(); }
});

test("a 401 that persists after token refresh marks the connection signed-out with reauth health and error", async () => {
  const t = await setup();
  try {
    const id = await t.connect("Cloudflare", "c_cf");
    await t.reload();
    t.executor.setRejectMcp(true);
    const result = await t.harness.behavior.callAgentTool("executor_whoami", {}, { threadId: "thread-cf" });
    assert.ok(typeof result !== "string" && result.isError);
    assert.match((result.content[0] as { text: string }).text, /rejected the sign-in/);
    const state = await t.state();
    const conn = state.connections.find((c) => c.id === id);
    assert.equal(conn?.status, "signed-out");
    assert.equal(conn?.health.state, "reauth");
    assert.match(state.errors[id] ?? "", /rejected this sign-in/);
  } finally { await t.harness.lifecycle.dispose(); }
});

test("invalid_client on refresh revokes the grant, forgets the stale client and allows fresh browser sign-in", async () => {
  const t = await setup();
  try {
    const id = await t.connect("Ops", "c_ops");
    await t.reload();
    t.executor.expireAccessTokens();
    t.executor.setInvalidClientOnRefresh(true);
    const failed = await t.harness.behavior.callAgentTool("executor_whoami", {}, { threadId: "thread-ops" });
    assert.ok(typeof failed !== "string" && failed.isError);
    const afterFail = await t.state();
    assert.equal(afterFail.connections.find((c) => c.id === id)?.status, "signed-out");
    assert.equal(afterFail.connections.find((c) => c.id === id)?.health.state, "reauth");
    // Next sign-in registers a new client cleanly instead of reusing the forgotten one.
    const clientsBefore = t.executor.clients.size;
    t.executor.setInvalidClientOnRefresh(false);
    await t.rpc("signIn", { id, method: "browser" });
    const page = await t.approveInBrowser(id);
    assert.equal(page.status, 200);
    await t.waitFor((s) => s.connections.find((c) => c.id === id)?.status === "signed-in");
    assert.equal(t.executor.clients.size, clientsBefore + 1);
  } finally { await t.harness.lifecycle.dispose(); }
});

test("checkAll verifies auth, discovers apps and accounts, flags unavailableApps as degraded, and keeps grant when offline", async () => {
  const t = await setup();
  try {
    const id = await t.connect("Cloudflare", "c_cf");
    t.executor.setSearchInventory({
      namespaces: [
        { path: 'tools["cloudflare-mcp"]', app: "Cloudflare MCP", accounts: "service: acc_1 (Alex (Read only))" },
        { path: "tools.notion", app: "Notion", accounts: "oauth: acc_2 (Team)" },
      ],
      unavailableApps: [],
      remaining: 99,
    });
    await t.rpc("checkAll", { force: true });
    const okState = (await t.state()).connections.find((c) => c.id === id);
    assert.equal(okState?.health.state, "ok");
    assert.equal(okState?.health.toolCount, 100);
    assert.deepEqual(okState?.health.apps, [
      { app: "Cloudflare MCP", account: "Alex (Read only)", ok: true, reason: null },
      { app: "Notion", account: "Team", ok: true, reason: null },
    ]);

    // Non-forced checkAll within TTL skips redundant MCP calls.
    const requestsBefore = t.executor.requests.length;
    await t.rpc("checkAll", { force: false });
    assert.equal(t.executor.requests.length, requestsBefore);

    // Forced check detects an unavailable app as degraded.
    t.executor.setSearchInventory({
      namespaces: [{ path: "tools.notion", app: "Notion", accounts: "oauth: acc_2 (Team)" }],
      unavailableApps: [{ app: "Notion", reason: "Re-authenticate in Executor" }],
      remaining: 10,
    });
    await t.rpc("check", { id, force: true });
    const degraded = (await t.state()).connections.find((c) => c.id === id);
    assert.equal(degraded?.health.state, "degraded");
    assert.equal(degraded?.health.apps[0]?.ok, false);
    assert.equal(degraded?.health.apps[0]?.reason, "Re-authenticate in Executor");

    // Offline server marks unreachable without deleting the saved grant.
    t.executor.setOffline(true);
    await t.rpc("check", { id, force: true });
    const offline = (await t.state()).connections.find((c) => c.id === id);
    assert.equal(offline?.status, "signed-in");
    assert.equal(offline?.health.state, "unreachable");

    // Recovers cleanly when the server comes back.
    t.executor.setOffline(false);
    t.executor.setSearchInventory({ namespaces: [{ path: "tools.notion", app: "Notion" }], unavailableApps: [], remaining: 5 });
    await t.rpc("check", { id, force: true });
    const back = (await t.state()).connections.find((c) => c.id === id);
    assert.equal(back?.health.state, "ok");
    assert.equal(back?.health.apps[0]?.ok, true);
  } finally { await t.harness.lifecycle.dispose(); }
});

test("an app that needs reconnecting links to its Accounts tab, and the organisation is looked up once", async () => {
  const t = await setup();
  try {
    const id = await t.connect("Northwind", "c_northwind");
    const appId = "app_33333333-3333-3333-3333-333333333333";
    const broken = (code: string) => t.executor.setSearchInventory({
      namespaces: [], remaining: 1,
      unavailableApps: [{ app: appId, name: "Mail", reason: JSON.stringify({ code, status: 409, message: "Broken." }) }],
    });
    const check = async () => {
      await t.rpc("check", { id, force: true });
      const connection = (await t.state()).connections.find((c) => c.id === id);
      return { connection, app: connection?.health.apps.find((a) => a.app === "Mail") };
    };

    // Without the Executor app there is no lookup, so there is no link.
    broken("OAuthReconnectRequired");
    assert.equal((await check()).app?.accountsUrl, undefined);

    t.executor.setOrganization("northwind");
    const linked = await check();
    assert.equal(linked.connection?.health.state, "degraded");
    assert.equal(linked.app?.accountsUrl, `${linked.connection?.webUrl}/org/northwind/apps/${appId}?view=accounts`);

    // The slug is remembered: a later lookup would answer with the new name.
    t.executor.setOrganization("renamed");
    assert.equal((await check()).app?.accountsUrl, linked.app?.accountsUrl);

    // Reconnecting would not fix any other failure.
    broken("AppEvaluationFailed");
    assert.equal((await check()).app?.accountsUrl, undefined);
  } finally { await t.harness.lifecycle.dispose(); }
});

test("checkAll merges skills({}) apps with search({ limit: 1 }) apps so multi-app connections list every app", async () => {
  const t = await setup();
  try {
    t.executor.setSkillsInventory({
      skills: [
        { name: "tools", app: { id: "app_11111111-1111-1111-1111-111111111111", name: "FreeAgent", slug: "freeagent" } },
        { name: "tools", app: { id: "app_22222222-2222-2222-2222-222222222222", name: "PostHog", slug: "posthog" } },
      ],
      unavailableApps: [],
    });
    t.executor.setSearchInventory({
      namespaces: [{ path: 'tools["cloudflare-mcp"]', app: "Cloudflare MCP", accounts: "service: acc_1 (Read only)" }],
      unavailableApps: [],
      remaining: 99,
    });
    const id = await t.connect("Northwind", "c_northwind");
    await t.rpc("check", { id, force: true });
    const conn = (await t.state()).connections.find((c) => c.id === id);
    assert.equal(conn?.health.state, "ok");
    assert.equal(conn?.health.toolCount, 100);
    assert.deepEqual(conn?.health.apps.map((a) => a.app), ["Cloudflare MCP", "FreeAgent", "PostHog"]);
  } finally { await t.harness.lifecycle.dispose(); }
});

test("project defaults override global default, support off, survive reload, and inherit into child/workflow threads", async () => {
  const t = await setup();
  try {
    await t.connect("Northwind", "c_northwind");
    const acme = await t.connect("Acme", "c_acme");
    const cf = await t.connect("Cloudflare", "c_cf");
    await t.reload();

    // Set Acme project default to Acme connection, and Untrusted project default to Off.
    await t.rpc("setProjectChoice", { projectId: "proj-acme", choice: { kind: "connection", id: acme } });
    await t.rpc("setProjectChoice", { projectId: "proj-untrusted", choice: { kind: "off" } });

    const callWhoami = async (threadId: string, projectId: string) => {
      const result = await t.harness.behavior.callAgentTool("executor_whoami", {}, { threadId, projectId });
      assert.ok(typeof result !== "string" && !result.isError, JSON.stringify(result));
      return JSON.parse((result.content[0] as { text: string }).text).connection as string;
    };

    assert.equal(await callWhoami("thr-a1", "proj-acme"), "c_acme");
    assert.equal(await callWhoami("thr-other", "proj-other"), "c_northwind");
    const untrustedRes = await t.harness.behavior.callAgentTool("executor_whoami", {}, { threadId: "thr-u1", projectId: "proj-untrusted" });
    assert.ok(typeof untrustedRes !== "string" && untrustedRes.isError);

    // A workflow worker inherits its origin thread's explicit pick (Cloudflare), even over the project default.
    await t.rpc("setThreadChoice", { threadId: "thr-parent", choice: { kind: "connection", id: cf } });
    const hook = t.harness.inspection.registrations.hooks["message.dispatch"];
    assert.ok(hook);
    await hook(makeMessageDispatchHookContext({
      thread: { id: "thr-worker", parentThreadId: null, originPluginId: "workflows", lifecycleOwnerThreadId: "thr-parent" } as never,
      project: { id: "proj-acme" } as never,
    }));
    assert.equal(await callWhoami("thr-worker", "proj-acme"), "c_cf");
    assert.deepEqual(await t.rpc("threadOwner", { threadId: "thr-worker", projectId: "proj-acme" }), { kind: "connection", id: cf });

    // Global default can be set to Off while project defaults still resolve.
    await t.rpc("setDefault", { choice: { kind: "off" } });
    await t.reload();
    assert.equal(await callWhoami("thr-a1", "proj-acme"), "c_acme");
    assert.equal(await callWhoami("thr-worker", "proj-acme"), "c_cf");
    const otherRes = await t.harness.behavior.callAgentTool("executor_whoami", {}, { threadId: "thr-other", projectId: "proj-other" });
    assert.ok(typeof otherRes !== "string" && otherRes.isError);
  } finally { await t.harness.lifecycle.dispose(); }
});

async function waitForInteraction(harness: Awaited<ReturnType<typeof setup>>["harness"]) {
  for (let i = 0; i < 200; i++) {
    const pending = harness.inspection.pendingInteractions[0];
    if (pending) return pending;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.fail("Expected a pending BB interaction card");
}

test("model-mode approvals open an inline BB card, remember grants, survive reload, and revoke cleanly", async () => {
  const t = await setup();
  try {
    t.executor.setSkillsInventory({
      skills: [{ name: "mail", app: { id: "app_mail", name: "Google", slug: "google" } }],
      unavailableApps: [],
    });
    const work = await t.connect("Work", "c_work");
    await t.reload();
    await t.rpc("check", { id: work, force: true });

    // 1. Allow once prompts and resumes with accept, without remembering for next call.
    const first = t.harness.behavior.callAgentTool("executor_execute", { code: "model-approval:app_mail:gmail.draft:First" }, { threadId: "thr-1" });
    const card1 = await waitForInteraction(t.harness);
    assert.equal(card1.rendererId, "executor-approval");
    assert.equal(card1.title, "Allow Google / gmail.draft?");
    assert.equal((card1.payload as { appName: string }).appName, "Google");
    t.harness.behavior.submitInteraction(card1.id, { action: "allow-once" });
    const res1 = await first;
    assert.ok(typeof res1 !== "string" && !res1.isError);
    assert.equal(t.executor.effects(), 1);

    // 2. Always allow tool saves grant in state and skips prompts on subsequent calls & after reload.
    const second = t.harness.behavior.callAgentTool("executor_execute", { code: "model-approval:app_mail:gmail.draft:Second" }, { threadId: "thr-1" });
    const card2 = await waitForInteraction(t.harness);
    t.harness.behavior.submitInteraction(card2.id, { action: "always-allow", scope: "tool" });
    const res2 = await second;
    assert.ok(typeof res2 !== "string" && !res2.isError);
    assert.equal(t.executor.effects(), 2);

    const grants = (await t.state()).grants;
    assert.equal(grants.length, 1);
    assert.equal(grants[0]?.appName, "Google");
    assert.equal(grants[0]?.tool, "gmail.draft");

    // Auto-resumes without prompting, even on a different thread and after reload.
    await t.reload();
    const third = await t.harness.behavior.callAgentTool("executor_execute", { code: "model-approval:app_mail:gmail.draft:Third" }, { threadId: "thr-2" });
    assert.ok(typeof third !== "string" && !third.isError);
    assert.equal(t.harness.inspection.pendingInteractions.length, 0);
    assert.equal(t.executor.effects(), 3);

    // Revoking the grant restores prompting.
    await t.rpc("revokeGrant", { connectionId: work, key: grants[0]!.key });
    assert.equal((await t.state()).grants.length, 0);
    const fourth = t.harness.behavior.callAgentTool("executor_execute", { code: "model-approval:app_mail:gmail.draft:Fourth" }, { threadId: "thr-2" });
    const card4 = await waitForInteraction(t.harness);
    t.harness.behavior.submitInteraction(card4.id, { action: "allow-once" });
    await fourth;
    assert.equal(t.executor.effects(), 4);
  } finally { await t.harness.lifecycle.dispose(); }
});

test("multi-step execute auto-resumes granted tools and still prompts on ungranted tools", async () => {
  const t = await setup();
  try {
    await t.connect("Work", "c_work");
    await t.reload();

    // Grant gmail.draft for this thread, leaving gmail.send ungranted.
    const setupCall = t.harness.behavior.callAgentTool("executor_execute", { code: "model-approval:app_mail:gmail.draft:Seed" }, { threadId: "thr-multi" });
    const seedCard = await waitForInteraction(t.harness);
    t.harness.behavior.submitInteraction(seedCard.id, { action: "allow-thread", scope: "tool" });
    await setupCall;

    // Multi-step pauses on gmail.draft (auto-accepted) then gmail.send (prompts inline).
    const multi = t.harness.behavior.callAgentTool("executor_execute", { code: "model-multi" }, { threadId: "thr-multi" });
    const sendCard = await waitForInteraction(t.harness);
    assert.equal((sendCard.payload as { tool: string }).tool, "gmail.send");
    t.harness.behavior.submitInteraction(sendCard.id, { action: "allow-once" });
    const multiRes = await multi;
    assert.ok(typeof multiRes !== "string" && !multiRes.isError);
    assert.equal(t.executor.effects(), 3);
  } finally { await t.harness.lifecycle.dispose(); }
});

test("parallel approvals coalesce when the first grants always-allow", async () => {
  const t = await setup();
  try {
    await t.connect("Work", "c_work");
    await t.reload();

    const p1 = t.harness.behavior.callAgentTool("executor_execute", { code: "model-approval:app_mail:gmail.draft:A" }, { threadId: "thr-par" });
    const p2 = t.harness.behavior.callAgentTool("executor_execute", { code: "model-approval:app_mail:gmail.draft:B" }, { threadId: "thr-par" });

    const firstCard = await waitForInteraction(t.harness);
    t.harness.behavior.submitInteraction(firstCard.id, { action: "always-allow", scope: "tool" });

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.ok(typeof r1 !== "string" && !r1.isError);
    assert.ok(typeof r2 !== "string" && !r2.isError);
    assert.equal(t.executor.effects(), 2);
    assert.equal(t.harness.inspection.pendingInteractions.length, 0);
  } finally { await t.harness.lifecycle.dispose(); }
});

test("denying with a note and cancelling send decline/cancel to Executor with zero effects", async () => {
  const t = await setup();
  try {
    await t.connect("Work", "c_work");
    await t.reload();

    const denied = t.harness.behavior.callAgentTool("executor_execute", { code: "model-approval:app_mail:gmail.send:Nope" }, { threadId: "thr-deny" });
    const denyCard = await waitForInteraction(t.harness);
    t.harness.behavior.submitInteraction(denyCard.id, { action: "deny", note: "Save as a draft instead" });
    const denyRes = await denied;
    assert.ok(typeof denyRes !== "string" && !denyRes.isError);
    const denyJson = JSON.parse((denyRes.content[0] as { text: string }).text);
    assert.equal(denyJson.status, "denied");
    assert.equal(denyJson.note, "Save as a draft instead");
    assert.equal(t.executor.effects(), 0);
    assert.equal(t.executor.resumeActions().at(-1)?.action, "decline");

    const cancelled = t.harness.behavior.callAgentTool("executor_execute", { code: "model-approval:app_mail:gmail.send:Cancel" }, { threadId: "thr-deny" });
    const cancelCard = await waitForInteraction(t.harness);
    t.harness.behavior.cancelInteraction(cancelCard.id);
    const cancelRes = await cancelled;
    assert.ok(typeof cancelRes !== "string" && !cancelRes.isError);
    const cancelJson = JSON.parse((cancelRes.content[0] as { text: string }).text);
    assert.equal(cancelJson.status, "cancelled");
    assert.equal(t.executor.effects(), 0);
    assert.equal(t.executor.resumeActions().at(-1)?.action, "cancel");
  } finally { await t.harness.lifecycle.dispose(); }
});

test("input-required opens a form card and forwards submitted content to resume", async () => {
  const t = await setup();
  try {
    await t.connect("Work", "c_work");
    await t.reload();

    const call = t.harness.behavior.callAgentTool("executor_execute", { code: "model-input" }, { threadId: "thr-form" });
    const formCard = await waitForInteraction(t.harness);
    const payload = formCard.payload as { kind: string; fields: Array<{ name: string }> };
    assert.equal(payload.kind, "input");
    assert.deepEqual(payload.fields.map((f) => f.name), ["reason", "notify"]);

    t.harness.behavior.submitInteraction(formCard.id, { action: "submit", content: { reason: "duplicate", notify: false } });
    const res = await call;
    assert.ok(typeof res !== "string" && !res.isError);
    const body = JSON.parse((res.content[0] as { text: string }).text);
    assert.equal(body.status, "completed");
    assert.deepEqual(body.execution.result, { reason: "duplicate", notify: false });
  } finally { await t.harness.lifecycle.dispose(); }
});

test("remote browser sign-in completes via pasted callback URL without hitting loopback HTTP", async () => {
  const t = await setup({ guardDevice: true });
  try {
    const added = await t.rpc<{ ok: true; id: string }>("add", { name: "Self-hosted", url: connectionUrl("c_remote") });
    await t.rpc("signIn", { id: added.id, method: "browser", browserOrigin: "https://relay.northwind.test" });
    const pending = await t.waitFor((s) => s.signIns.some((x) => x.id === added.id && x.kind === "browser"));
    const signIn = pending.signIns.find((x) => x.id === added.id);
    assert.ok(signIn?.kind === "browser");
    assert.equal(signIn.redirectMode, "loopback");
    assert.equal(new URL(signIn.url).searchParams.get("redirect_uri"), "http://127.0.0.1:38886/api/v1/plugins/executor/http/oauth/callback");

    // Malformed paste must not burn the pending sign-in state.
    const bad = await t.rpc<{ ok: boolean; message?: string }>("completeBrowserSignIn", { id: added.id, callbackUrl: "not-a-url" });
    assert.equal(bad.ok, false);
    assert.equal((await t.state()).signIns.length, 1);

    const callbackUrl = t.executor.authorize(signIn.url, "approve");
    const done = await t.rpc<{ ok: boolean }>("completeBrowserSignIn", { id: added.id, callbackUrl });
    assert.deepEqual(done, { ok: true });
    const after = await t.waitFor((s) => s.connections.find((c) => c.id === added.id)?.status === "signed-in" && s.toolsReady);
    assert.equal(after.signIns.length, 0);
    assert.equal(t.reloads(), 1);
  } finally { await t.harness.lifecycle.dispose(); }
});

test("browser sign-in uses matched HTTPS BB_APP_URL and falls back to loopback when origins differ", async () => {
  const t = await setup({ appUrl: "https://mini.northwind.test/" });
  try {
    const tailscale = await t.rpc<{ ok: true; id: string }>("add", { name: "Tailscale", url: connectionUrl("c_ts") });
    const relay = await t.rpc<{ ok: true; id: string }>("add", { name: "Relay", url: connectionUrl("c_relay") });

    // Matching origin gets app-url redirect; mismatched origin stays on loopback.
    await t.rpc("signIn", { id: tailscale.id, method: "browser", browserOrigin: "https://mini.northwind.test" });
    await t.rpc("signIn", { id: relay.id, method: "browser", browserOrigin: "https://relay.northwind.test" });

    const pending = await t.waitFor((s) => s.signIns.length === 2);
    const tsSignIn = pending.signIns.find((x) => x.id === tailscale.id);
    const relaySignIn = pending.signIns.find((x) => x.id === relay.id);
    assert.ok(tsSignIn?.kind === "browser" && relaySignIn?.kind === "browser");
    assert.equal(tsSignIn.redirectMode, "app-url");
    assert.equal(new URL(tsSignIn.url).searchParams.get("redirect_uri"), "https://mini.northwind.test/api/v1/plugins/executor/http/oauth/callback");
    assert.equal(relaySignIn.redirectMode, "loopback");
    assert.equal(new URL(relaySignIn.url).searchParams.get("redirect_uri"), "http://127.0.0.1:38886/api/v1/plugins/executor/http/oauth/callback");

    // Pasting Tailscale's callback into Relay must fail without consuming either pending sign-in.
    const tsCallback = t.executor.authorize(tsSignIn.url, "approve");
    const wrongConn = await t.rpc<{ ok: boolean; message?: string }>("completeBrowserSignIn", { id: relay.id, callbackUrl: tsCallback });
    assert.equal(wrongConn.ok, false);
    assert.match(wrongConn.message ?? "", /Tailscale.*Relay/);
    assert.equal((await t.state()).signIns.length, 2);

    // Tailscale finishes via HTTP callback with its stored app-url redirect_uri; Relay finishes via paste-back.
    const tsBack = new URL(tsCallback);
    const page = await t.harness.behavior.fetchHttp("GET", `/oauth/callback${tsBack.search}`);
    assert.equal(page.status, 200);
    await t.waitFor((s) => s.connections.find((c) => c.id === tailscale.id)?.status === "signed-in");

    const relayCallback = t.executor.authorize(relaySignIn.url, "approve");
    const pasted = await t.rpc<{ ok: boolean }>("completeBrowserSignIn", { id: relay.id, callbackUrl: relayCallback });
    assert.deepEqual(pasted, { ok: true });
    await t.waitFor((s) => s.connections.find((c) => c.id === relay.id)?.status === "signed-in");
  } finally { await t.harness.lifecycle.dispose(); }
});

test("pasted callback enforces issuer check, surfaces denial, and treats already-completed sign-in as ok", async () => {
  const t = await setup();
  try {
    const forgedConn = await t.rpc<{ ok: true; id: string }>("add", { name: "Forged", url: connectionUrl("c_forged") });
    await t.rpc("signIn", { id: forgedConn.id, method: "browser" });
    const forgedPending = (await t.state()).signIns.find((x) => x.id === forgedConn.id);
    assert.ok(forgedPending?.kind === "browser");
    const forgedUrl = t.executor.authorize(forgedPending.url, "approve", "https://evil.test/api/auth");
    const forgedRes = await t.rpc<{ ok: boolean; message?: string }>("completeBrowserSignIn", { id: forgedConn.id, callbackUrl: forgedUrl });
    assert.equal(forgedRes.ok, false);
    assert.match(forgedRes.message ?? "", /different server/);
    assert.equal((await t.state()).connections.find((c) => c.id === forgedConn.id)?.status, "signed-out");

    const deniedConn = await t.rpc<{ ok: true; id: string }>("add", { name: "Denied", url: connectionUrl("c_denied") });
    await t.rpc("signIn", { id: deniedConn.id, method: "browser" });
    const deniedPending = (await t.state()).signIns.find((x) => x.id === deniedConn.id);
    assert.ok(deniedPending?.kind === "browser");
    const deniedUrl = t.executor.authorize(deniedPending.url, "deny");
    const deniedRes = await t.rpc<{ ok: boolean; message?: string }>("completeBrowserSignIn", { id: deniedConn.id, callbackUrl: deniedUrl });
    assert.equal(deniedRes.ok, false);
    assert.match(deniedRes.message ?? "", /declined/);

    // Auto-callback finishes first; a subsequent paste on that connection returns ok cleanly.
    const raced = await t.rpc<{ ok: true; id: string }>("add", { name: "Raced", url: connectionUrl("c_raced") });
    await t.rpc("signIn", { id: raced.id, method: "browser" });
    const racedPending = (await t.state()).signIns.find((x) => x.id === raced.id);
    assert.ok(racedPending?.kind === "browser");
    const racedUrl = t.executor.authorize(racedPending.url, "approve");
    const page = await t.harness.behavior.fetchHttp("GET", `/oauth/callback${new URL(racedUrl).search}`);
    assert.equal(page.status, 200);
    const latePaste = await t.rpc<{ ok: boolean }>("completeBrowserSignIn", { id: raced.id, callbackUrl: racedUrl });
    assert.deepEqual(latePaste, { ok: true });
    await t.waitFor((s) => s.connections.find((c) => c.id === raced.id)?.status === "signed-in");

    const missing = await t.rpc<{ ok: boolean; message?: string }>("completeBrowserSignIn", { id: "missing", callbackUrl: racedUrl });
    assert.deepEqual(missing, { ok: false, message: "No such connection." });
  } finally { await t.harness.lifecycle.dispose(); }
});

test("Executor repairs search before MCP validation and returns a scoped disclosure", async (t) => {
  const rig = await setup();
  t.after(() => rig.harness.lifecycle.dispose());
  await rig.connect("Example","demo");
  await rig.reload();
  const result = await rig.harness.behavior.callAgentTool("executor_search",{limit:"3"},{threadId:"demo-thread"});
  assert.ok(typeof result !== "string" && !result.isError);
  const text = result.content.map(part => part.type === "text" ? part.text : "").join("\n");
  assert.match(text,/^<tool-repair>.*limit/);
  const id = /::executor-view\{id="([^"]+)"/.exec(text)?.[1];
  assert.ok(id);
  assert.equal(await rig.rpc("view",{id,threadId:"other"}),null);
  const view = await rig.rpc<{repair:{after:unknown}}>("view",{id,threadId:"demo-thread"});
  assert.deepEqual(view.repair.after,{limit:3});
});

test("MCP App resources stay attached to their issuing connection and cannot resume tools", async (t) => {
  const rig = await setup();
  t.after(() => rig.harness.lifecycle.dispose());
  await rig.connect("Example","sample");
  await rig.reload();
  const threadId = "example-thread";
  const result = await rig.harness.behavior.callAgentTool("executor_execute",{code:"sample-view"},{threadId});
  assert.ok(typeof result !== "string" && !result.isError);
  const text = result.content.map(part => part.type === "text" ? part.text : "").join("\n");
  const id = /::executor-view\{id="([^"]+)"/.exec(text)?.[1];
  assert.ok(id);
  const view = await rig.rpc<{apps:{id:string;uri:string}[]}>("view",{id,threadId});
  assert.equal(view.apps[0]?.uri,"ui://sample/list");
  const second=view.apps[1];
  assert.ok(second);
  assert.deepEqual(await rig.rpc("appRequest",{threadId,id:second.id,method:"resources/read",params:{uri:second.uri}}),
    {contents:[{uri:"ui://sample/remote",mimeType:"text/html",text:"<strong>Remote</strong>"}]});
  const request = (method:string, params:unknown) => rig.rpc("appRequest",{id,threadId,method,params});
  await assert.rejects(request("tools/call",{name:"resume",arguments:{}}));
  await assert.rejects(request("resources/read",{uri:"ui://other"}));
  assert.deepEqual(await request("resources/read",{uri:"ui://sample/list"}),{contents:[{uri:"ui://sample/list",mimeType:"text/html",text:"<p>Sample</p>"}]});
  await rig.rpc("setThreadChoice",{threadId,choice:{kind:"off"}});
  await assert.rejects(request("resources/read",{uri:"ui://sample/list"}));
});

test("parameterless tools accept absent or null arguments", async (t) => {
  const rig = await setup();
  t.after(() => rig.harness.lifecycle.dispose());
  await rig.connect("Example", "sample");
  await rig.reload();
  for (const args of [null, undefined]) {
    const result = await rig.harness.behavior.callAgentTool("executor_whoami", args);
    assert.deepEqual(result, { content: [{ type: "text", text: JSON.stringify({ connection: "sample" }) }] });
  }
});

test("MCP Apps negotiate inline delivery and restrict follow-ups to the selected connection's app tools", async (t) => {
  const rig = await setup();
  t.after(() => rig.harness.lifecycle.dispose());
  await rig.connect("Example", "sample");
  const other = await rig.connect("Other", "other");
  await rig.reload();
  const threadId = "sample-thread";
  const tools = await rig.tools(threadId);
  assert.ok(tools.includes("executor_create-artifact"));
  assert.ok(!tools.includes("executor_execute-action"));

  const create = async () => {
    const input = { code: "function App() { return null }", title: "Sample" };
    const result = await rig.harness.behavior.callAgentTool("executor_create-artifact", { ...input, title: [input.title] }, { threadId });
    assert.ok(typeof result !== "string" && !result.isError);
    const text = result.content.map(part => part.type === "text" ? part.text : "").join("\n");
    const id = /::executor-view\{id="([^"]+)"/.exec(text)?.[1];
    assert.ok(id);
    const view = await rig.rpc<View>("view", { id, threadId });
    const [app] = view.apps;
    assert.equal(app.uri, "ui://sample/shell.html");
    assert.deepEqual(app.input, input);
    assert.partialDeepStrictEqual(app.result, { structuredContent: { code: input.code, artifactId: "sample" } });
    return app;
  };

  const app = await create();
  assert.deepEqual(app.tools, ["execute-action"]);
  const { id, uri } = app;
  assert.deepEqual(await rig.rpc("appRequest", { threadId, id, method: "resources/read", params: { uri } }), {
    contents: [{ uri, mimeType: "text/html;profile=mcp-app", text: "<p>Example shell</p>" }],
  });

  const args = { code: "return 3", artifactId: "sample" };
  const call = (name: string, appId = id) =>
    rig.rpc("appRequest", { threadId, id: appId, method: "tools/call", params: { name, arguments: args } });
  await assert.rejects(call("create-artifact"), /outside this app/);
  await assert.rejects(call("search"), /outside this app/);
  assert.equal(rig.harness.inspection.pendingInteractions.length, 0);
  const pending = call("execute-action");
  const prompt = await waitForInteraction(rig.harness);
  assert.partialDeepStrictEqual(prompt.payload, { onceOnly: true, tool: "execute-action", arguments: args });
  assert.equal(rig.executor.effects(), 0);
  rig.harness.behavior.submitInteraction(prompt.id, { action: "allow-once" });
  assert.partialDeepStrictEqual(await pending, { structuredContent: { ...args, connection: "sample" } });
  assert.equal(rig.executor.effects(), 1);

  const repeated = call("execute-action");
  const next = await waitForInteraction(rig.harness);
  await rig.rpc("setThreadChoice", { threadId, choice: { kind: "connection", id: other } });
  rig.harness.behavior.submitInteraction(next.id, { action: "allow-once" });
  await assert.rejects(repeated, /connection changed/);
  const second = await create();
  assert.deepEqual(second.tools, []);
  await assert.rejects(call("execute-action", second.id), /outside this app/);
  assert.equal(rig.executor.effects(), 1);
});
