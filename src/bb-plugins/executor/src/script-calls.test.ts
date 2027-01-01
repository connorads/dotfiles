import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type { ScriptCallOutcome } from "../contracts.ts";
import { createPlugin } from "../server.ts";
import type { ParsedPendingInteraction } from "./approval.ts";
import { connectionUrl, fakeExecutor } from "./fake-executor.ts";
import { ScriptCalls } from "./script-calls.ts";
import type { InteractionDecision } from "./service.ts";

const CODEMODE = { kind: "plugin", pluginId: "bb-codemode" } as const;

const instant = async (_ms: number, signal: AbortSignal) => {
  if (signal.aborted) throw signal.reason;
  await new Promise((resolve) => setImmediate(resolve));
};

async function setup(options: { holdMs?: number; idleMs?: number; browser?: boolean } = {}) {
  const executor = fakeExecutor();
  const host = createFakePluginHost({ pluginId: "executor", loopbackBaseUrl: "http://127.0.0.1:38886" });
  await createPlugin({
    fetch: executor.fetch,
    sleep: instant,
    reload: () => undefined,
    scriptCalls: { holdMs: options.holdMs ?? 5_000, ...(options.idleMs ? { idleMs: options.idleMs } : {}) },
  })(host.bb);
  const harness = host.harness;
  const rpc = <T>(method: string, input: unknown, caller: { kind: "plugin"; pluginId: string } | { kind: "client" } = CODEMODE) =>
    harness.behavior.callRpc(method, input, { experimental_caller: caller }) as Promise<T>;

  const added = await rpc<{ ok: true; id: string }>("add", {
    name: "Work",
    url: connectionUrl("c_work") + (options.browser ? "&elicitation_mode=browser" : ""),
  });
  await rpc("signIn", { id: added.id, method: "browser" });
  let signIn: { url: string } | undefined;
  for (let i = 0; i < 200 && !signIn; i++) {
    const state = await rpc<{ signIns: Array<{ kind: string; url: string }> }>("state", null);
    signIn = state.signIns.find((s) => s.kind === "browser");
    if (!signIn) await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.ok(signIn);
  const back = new URL(executor.authorize(signIn.url));
  assert.equal((await harness.behavior.fetchHttp("GET", `/oauth/callback${back.search}`)).status, 200);
  for (let i = 0; i < 200; i++) {
    const state = await rpc<{ connections: Array<{ status: string }>; toolsReady: boolean }>("state", null);
    if (state.connections[0]?.status === "signed-in" && state.toolsReady) break;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }

  const start = (args: Record<string, unknown>, threadId = "thr-script", toolName = "execute") =>
    rpc<ScriptCallOutcome>("scriptCallStart", { threadId, projectId: null, toolName, args });
  const respond = (callId: string, decision: unknown, caller?: { kind: "plugin"; pluginId: string }) =>
    rpc<ScriptCallOutcome>("scriptCallRespond", { callId, decision }, caller);
  const wait = (callId: string) => rpc<ScriptCallOutcome>("scriptCallWait", { callId });
  const cancel = (callId: string) => rpc<{ cancelled: boolean }>("scriptCallCancel", { callId });
  return { executor, harness, rpc, start, respond, wait, cancel };
}

function needsInput(outcome: ScriptCallOutcome) {
  assert.equal(outcome.status, "needs-input", JSON.stringify(outcome));
  assert.ok(outcome.status === "needs-input");
  return outcome;
}

function done(outcome: ScriptCallOutcome) {
  assert.equal(outcome.status, "done", JSON.stringify(outcome));
  assert.ok(outcome.status === "done");
  return outcome;
}

test("a call that needs no approval returns done with its structured value", async () => {
  const t = await setup();
  try {
    const executed = done(await t.start({ code: "hello" }));
    assert.deepEqual(executed, { status: "done", ok: true, value: { status: "completed", execution: { ok: true, result: "hello" } } });
    const searched = done(await t.start({ query: "issues" }, "thr-script", "search"));
    assert.ok(searched.ok);
    assert.deepEqual(searched.value, { items: [{ path: "tools.linear.issues" }] });
    const failed = done(await t.start({ code: "fail" }));
    assert.deepEqual(failed, { status: "done", ok: false, error: "boom" });
    assert.equal(t.harness.inspection.pendingInteractions.length, 0);
  } finally { await t.harness.lifecycle.dispose(); }
});

test("an approval returns needs-input at once and an approve resumes it to done", async () => {
  const t = await setup({ holdMs: 60_000 });
  try {
    const started = Date.now();
    const paused = needsInput(await t.start({ code: "model-approval:app_mail:gmail.draft:First" }));
    assert.ok(Date.now() - started < 5_000, "start must not wait for a person");
    assert.equal(t.harness.inspection.pendingInteractions.length, 0, "no bb.ui.requestInput card inside the RPC");
    assert.equal(t.executor.effects(), 0);
    assert.equal(paused.interaction.kind, "approval");
    assert.equal(paused.interaction.rendererId, "executor-approval");
    assert.equal(paused.interaction.title, "Allow app_mail / gmail.draft?");
    assert.ok(paused.interaction.timeoutMs > 0 && paused.interaction.timeoutMs <= 15 * 60_000);
    const payload = paused.interaction.payload;
    assert.ok(payload.kind === "approval");
    assert.equal(payload.connectionId, "work");
    assert.equal(payload.tool, "gmail.draft");
    assert.deepEqual(payload.accounts, ["sam@northwind.test"]);
    assert.deepEqual(payload.arguments, { to: ["alex@northwind.test"], body: "First" });

    assert.deepEqual(await t.wait(paused.callId), paused, "wait repeats the shown interaction");

    const result = done(await t.respond(paused.callId, { kind: "approve", scope: "once" }));
    assert.ok(result.ok);
    assert.deepEqual(result.value, { status: "completed", execution: { ok: true, result: { tool: "gmail.draft", input: { to: ["alex@northwind.test"], body: "First" } } } });
    assert.equal(t.executor.effects(), 1);
    assert.equal(t.executor.resumeActions().at(-1)?.action, "accept");

    const again = done(await t.respond(paused.callId, { kind: "approve", scope: "once" }));
    assert.equal(again.ok, false, "a finished call cannot be answered twice");
    assert.equal(t.executor.effects(), 1);

    // Approve once leaves the next call prompting.
    const next = needsInput(await t.start({ code: "model-approval:app_mail:gmail.draft:Second" }));
    assert.equal((await t.cancel(next.callId)).cancelled, true);
  } finally { await t.harness.lifecycle.dispose(); }
});

test("deny resumes with decline and returns Executor's outcome with zero effects", async () => {
  const t = await setup();
  try {
    const paused = needsInput(await t.start({ code: "model-approval:app_mail:gmail.send:Nope" }));
    const result = done(await t.respond(paused.callId, { kind: "deny" }));
    assert.ok(result.ok);
    assert.deepEqual(result.value, { status: "completed", execution: { ok: false, error: { kind: "ApprovalDenied", message: "Declined by user" } } });
    assert.equal(t.executor.effects(), 0);
    assert.equal(t.executor.resumeActions().at(-1)?.action, "decline");
  } finally { await t.harness.lifecycle.dispose(); }
});

test("approve for the session grants the tool for that thread only", async () => {
  const t = await setup();
  try {
    const paused = needsInput(await t.start({ code: "model-approval:app_mail:gmail.draft:A" }, "thr-session"));
    assert.ok(done(await t.respond(paused.callId, { kind: "approve", scope: "session" })).ok);
    assert.ok(done(await t.start({ code: "model-approval:app_mail:gmail.draft:B" }, "thr-session")).ok, "granted tool skips the prompt");
    assert.equal(t.executor.effects(), 2);
    const other = needsInput(await t.start({ code: "model-approval:app_mail:gmail.draft:C" }, "thr-other"));
    await t.cancel(other.callId);
  } finally { await t.harness.lifecycle.dispose(); }
});

test("a second pause in the same call comes back as another needs-input", async () => {
  const t = await setup();
  try {
    const first = needsInput(await t.start({ code: "model-multi" }));
    assert.equal(first.interaction.payload.tool, "gmail.draft");
    const second = needsInput(await t.respond(first.callId, { kind: "approve", scope: "once" }));
    assert.equal(second.callId, first.callId);
    assert.equal(second.interaction.payload.tool, "gmail.send");
    const result = done(await t.respond(second.callId, { kind: "approve", scope: "once" }));
    assert.ok(result.ok);
    assert.equal(t.executor.effects(), 2);
  } finally { await t.harness.lifecycle.dispose(); }
});

test("an input form returns its fields and forwards submitted values; bad values leave it answerable", async () => {
  const t = await setup();
  try {
    const paused = needsInput(await t.start({ code: "model-input" }));
    assert.equal(paused.interaction.kind, "input");
    assert.equal(paused.interaction.title, "Input needed for app_billing / refund.create");
    const payload = paused.interaction.payload;
    assert.ok(payload.kind === "input");
    assert.deepEqual(payload.fields.map((f) => f.name), ["reason", "notify"]);

    await assert.rejects(t.respond(paused.callId, { kind: "submit", values: { reason: { nested: true } } }), /must be a string, number or boolean/);
    const result = done(await t.respond(paused.callId, { kind: "submit", values: { reason: "duplicate", notify: false } }));
    assert.ok(result.ok);
    assert.deepEqual(result.value, { status: "completed", execution: { ok: true, result: { reason: "duplicate", notify: false } } });
  } finally { await t.harness.lifecycle.dispose(); }
});

test("cancel ends a paused call, tells Executor, and the call is gone", async () => {
  const t = await setup();
  try {
    const paused = needsInput(await t.start({ code: "model-approval:app_mail:gmail.send:Cancel" }));
    assert.deepEqual(await t.cancel(paused.callId), { cancelled: true });
    for (let i = 0; i < 200 && t.executor.resumeActions().at(-1)?.action !== "cancel"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.equal(t.executor.resumeActions().at(-1)?.action, "cancel");
    assert.equal(t.executor.effects(), 0);
    assert.deepEqual(await t.cancel(paused.callId), { cancelled: false });
    const late = done(await t.respond(paused.callId, { kind: "approve", scope: "once" }));
    assert.equal(late.ok, false);
    assert.equal(t.executor.effects(), 0);
    assert.deepEqual(await t.cancel("no-such-call"), { cancelled: false });
  } finally { await t.harness.lifecycle.dispose(); }
});

test("a call still working after the hold window answers running, then wait or cancel", async () => {
  const t = await setup({ holdMs: 20 });
  try {
    const running = await t.start({ code: "hang" });
    assert.equal(running.status, "running");
    assert.ok(running.status === "running");
    assert.equal((await t.wait(running.callId)).status, "running");
    assert.deepEqual(await t.cancel(running.callId), { cancelled: true });
    assert.equal(done(await t.wait(running.callId)).ok, false);
  } finally { await t.harness.lifecycle.dispose(); }
});

test("a call queued behind another approval on the same thread answers running, then needs-input", async () => {
  const t = await setup({ holdMs: 50 });
  try {
    const first = needsInput(await t.start({ code: "model-approval:app_mail:gmail.draft:A" }, "thr-queue"));
    const second = await t.start({ code: "model-approval:app_mail:gmail.send:B" }, "thr-queue");
    assert.equal(second.status, "running", "the approval queue holds the second prompt");
    assert.ok(second.status === "running");
    assert.ok(done(await t.respond(first.callId, { kind: "approve", scope: "once" })).ok);
    const paused = needsInput(await t.wait(second.callId));
    assert.equal(paused.interaction.payload.tool, "gmail.send");
    assert.ok(done(await t.respond(second.callId, { kind: "approve", scope: "once" })).ok);
    assert.equal(t.executor.effects(), 2);
  } finally { await t.harness.lifecycle.dispose(); }
});

test("only the plugin that started a call can drive it, and clients cannot start one", async () => {
  const t = await setup();
  try {
    await assert.rejects(
      t.rpc("scriptCallStart", { threadId: "thr-x", projectId: null, toolName: "execute", args: { code: "hello" } }, { kind: "client" }),
      /only available to BB plugins/,
    );
    const paused = needsInput(await t.start({ code: "model-approval:app_mail:gmail.send:Mine" }));
    await assert.rejects(t.respond(paused.callId, { kind: "approve", scope: "once" }, { kind: "client" } as never), /only available to BB plugins/);
    const stranger = done(await t.respond(paused.callId, { kind: "approve", scope: "once" }, { kind: "plugin", pluginId: "other" }));
    assert.equal(stranger.ok, false);
    assert.equal(t.executor.effects(), 0);
    assert.ok(done(await t.respond(paused.callId, { kind: "deny" })).ok);
  } finally { await t.harness.lifecycle.dispose(); }
});

test("a browser-approval connection is refused with a clear error", async () => {
  const t = await setup({ browser: true });
  try {
    const result = done(await t.start({ code: "hello" }));
    assert.equal(result.ok, false);
    assert.ok(!result.ok);
    assert.match(result.error, /approves in BB/);
  } finally { await t.harness.lifecycle.dispose(); }
});

test("disposing the plugin ends paused script calls", async () => {
  const t = await setup();
  const paused = needsInput(await t.start({ code: "model-approval:app_mail:gmail.send:Reload" }));
  await t.harness.lifecycle.dispose();
  assert.equal(t.executor.effects(), 0);
  assert.ok(paused.callId);
});

const pending: ParsedPendingInteraction = {
  kind: "approval", requestId: "apr_1", appId: "app_mail", tool: "gmail.send", input: { body: "Hi" }, accounts: [],
};
const meta = { connectionId: "work", connectionName: "Work", appName: "Google" };

function parkedCall(calls: ScriptCalls) {
  let decision: InteractionDecision | undefined;
  let signal: AbortSignal | undefined;
  const outcome = calls.start("bb-codemode", async (hooks) => {
    signal = hooks.signal;
    decision = await hooks.onInteraction(pending, meta);
    return { status: "done", ok: true, value: decision };
  });
  return { outcome, decision: () => decision, signal: () => signal };
}

test("ScriptCalls.dispose answers parked waiters with cancel and aborts their signal", async () => {
  const calls = new ScriptCalls({ holdMs: 1_000 });
  const call = parkedCall(calls);
  needsInput(await call.outcome);
  assert.equal(calls.size, 1);
  calls.dispose();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(call.decision(), { action: "cancel" });
  assert.equal(call.signal()?.aborted, true);
  assert.equal(calls.size, 0);
  const after = done(await calls.start("bb-codemode", async () => ({ status: "done", ok: true, value: 1 })));
  assert.equal(after.ok, false, "no new calls after dispose");
});

test("ScriptCalls cancels a call left idle past its TTL", async () => {
  const calls = new ScriptCalls({ holdMs: 1_000, idleMs: 20 });
  const call = parkedCall(calls);
  const paused = needsInput(await call.outcome);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(call.decision(), { action: "cancel" });
  assert.equal(calls.size, 0);
  assert.equal(done(await calls.respond("bb-codemode", paused.callId, { kind: "approve", scope: "once" })).ok, false);
});

test("script receipts preserve app metadata without exposing HTML to QuickJS and require a human for follow-ups", async () => {
  const rig = await setup();
  try {
    const threadId = "sample";
    const run = done(await rig.start({code:"sample-view"},threadId));
    assert.ok(run.ok && run.view?.apps[0]);
    assert.doesNotMatch(JSON.stringify(run.value), /<p>Sample/);
    const id = run.view.apps[0].id;
    const call = () => rig.rpc("appRequest",{threadId,id,method:"tools/call",params:{name:"execute",arguments:{code:"next"}}});
    const pending = call();
    for(let i=0;i<100 && !rig.harness.inspection.pendingInteractions.length;i++) await new Promise(resolve=>setImmediate(resolve));
    const prompt = rig.harness.inspection.pendingInteractions[0];
    assert.ok(prompt);
    rig.harness.behavior.submitInteraction(prompt.id,{action:"allow-once"});
    const result = await pending;
    assert.match(JSON.stringify(result),/next/);
  } finally {await rig.harness.lifecycle.dispose();}
});
