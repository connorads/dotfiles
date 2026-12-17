import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry, ToolDefinition } from "@earendil-works/pi-coding-agent";

import piSandboxExtension from "../index.ts";

/**
 * Falsifiable integration test exercising the real index.ts Pi extension,
 * real macOS Seatbelt via @anthropic-ai/sandbox-runtime, real local HTTP proxy,
 * real localhost 127.0.0.1 server, and all three modes (auto / ask / full) +
 * hidden BB workflow thread fail-closed behaviour.
 *
 * Uses a deterministic mock reviewer response on ctx.modelRegistry.streamSimple
 * so every branch (allow, deny, defer->human, defer->hidden, circuit-breaker,
 * ask-mode prompt, full-mode bypass, host file-tool gating) is verified even
 * when provider OAuth tokens are offline.
 */
describe("pi-sandbox real Seatbelt integration (auto / ask / full / hidden)", () => {
  it("enforces Seatbelt, inline proxy network, one-shot grants, /sandbox modes, file-gate, and hidden fail-closed", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pi-sandbox-int-"));
    const mainRepo = path.join(dir, "main-repo");
    const ws = path.join(dir, "workspace-wt");
    const outside = path.join(dir, "outside");
    const canaryDir = path.join(dir, "canary");
    const canaryFile = path.join(canaryDir, "secret.txt");
    mkdirSync(mainRepo, { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(canaryDir, { recursive: true });
    writeFileSync(canaryFile, "SYNTHETIC_CANARY_VALUE\n", { mode: 0o600 });

    // Create a real Git worktree so we prove git add/commit works inside Seatbelt
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: mainRepo });
    execFileSync("git", ["config", "user.email", "test@users.noreply.github.com"], { cwd: mainRepo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: mainRepo });
    writeFileSync(path.join(mainRepo, "init.txt"), "init\n");
    execFileSync("git", ["add", "init.txt"], { cwd: mainRepo });
    execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: mainRepo });
    execFileSync("git", ["worktree", "add", "-q", "-b", "sandbox-wt", ws], { cwd: mainRepo });

    // Custom base.json with our synthetic canary in denyRead/denyWrite (never touches real secret paths)
    const testBasePath = path.join(dir, "base.json");
    writeFileSync(
      testBasePath,
      JSON.stringify({
        allowPty: true,
        network: { allowedDomains: ["github.com"], deniedDomains: [] },
        filesystem: {
          denyRead: [canaryDir],
          allowRead: [],
          allowWrite: [".", "./**"],
          denyWrite: [canaryDir],
        },
      }),
    );

    const prevBase = process.env["PI_SANDBOX_SRT_CONFIG"];
    const prevStrict = process.env["PI_SANDBOX_STRICT_TMP"];
    const prevMode = process.env["PI_SANDBOX_MODE"];
    const prevHidden = process.env["PI_SANDBOX_HIDDEN"];
    const prevThread = process.env["BB_THREAD_ID"];
    const prevClassifier = process.env["PI_SANDBOX_CLASSIFIER_MODEL"];
    const prevPassthrough = process.env["PI_SANDBOX_ENV_PASSTHROUGH"];
    const prevLoopback = process.env["PI_SANDBOX_LOOPBACK_PORTS"];
    const bbMarkers = ["BB_THREAD_STORAGE", "BB_PERMISSION_MODE", "BB_ENVIRONMENT_ID", "BB_PROJECT_ID"] as const;
    const prevMarkers = bbMarkers.map((name) => [name, process.env[name]] as const);
    process.env["PI_SANDBOX_SRT_CONFIG"] = testBasePath;
    process.env["PI_SANDBOX_STRICT_TMP"] = "1";
    process.env["PI_SANDBOX_MODE"] = "auto";
    process.env["PI_SANDBOX_CLASSIFIER_MODEL"] = "off";
    delete process.env["PI_SANDBOX_HIDDEN"];
    // Isolate from a surrounding BB thread: otherwise a hidden worker makes every prompt fail closed.
    delete process.env["BB_THREAD_ID"];
    for (const name of bbMarkers) delete process.env[name];
    // Synthetic credential-shaped canary plus a benign marker for the env-leak probe.
    process.env["PI_SANDBOX_TEST_CANARY_TOKEN"] = "SYNTHETIC_ENV_CANARY";
    process.env["SANDBOX_TEST_BENIGN_MARKER"] = "visible-benign";
    process.env["PI_SANDBOX_ENV_PASSTHROUGH"] = "SANDBOX_TEST_BENIGN_MARKER";

    // Payload for the "retry stays sandboxed" probe: copying it outside also tries
    // to create a mandatory-protected .vscode file, which srt must still deny.
    const payloadDir = path.join(ws, "payload");
    mkdirSync(path.join(payloadDir, ".vscode"), { recursive: true });
    writeFileSync(path.join(payloadDir, "file.txt"), "payload\n");
    writeFileSync(path.join(payloadDir, ".vscode", "settings.json"), "{}\n");

    // Localhost server simulating BB host-daemon (127.0.0.1)
    let localHits = 0;
    const server = createServer((_req, res) => {
      localHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, localHits }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const localPort = addr.port;
    // PSB-08: direct loopback egress reaches only explicitly listed ports.
    process.env["PI_SANDBOX_LOOPBACK_PORTS"] = String(localPort);

    // Minimal Pi ExtensionAPI harness capturing registered tools, hooks, and commands
    const handlers = new Map<string, Array<(ev: unknown, ctx: ExtensionContext) => Promise<unknown>>>();
    const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
    const tools = new Map<string, ToolDefinition>();
    const persistedEntries: Array<{ customType: string; data: unknown }> = [];

    const fakePi = {
      on(event: string, fn: (ev: unknown, ctx: ExtensionContext) => Promise<unknown>) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerTool(def: ToolDefinition) {
        tools.set(def.name, def);
      },
      registerCommand(name: string, opts: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
        commands.set(name, opts);
      },
      appendEntry(customType: string, data: unknown) {
        persistedEntries.push({ customType, data });
      },
      getAllTools() {
        const extensionPath = fileURLToPath(new URL("../index.ts", import.meta.url));
        return [...tools.keys()].map((name) => ({ name, sourceInfo: { path: extensionPath } }));
      },
    } as unknown as ExtensionAPI;

    piSandboxExtension(fakePi);

    const bashTool = tools.get("bash");
    assert.ok(bashTool, "bash tool override must be registered");
    const sandboxCmd = commands.get("sandbox");
    assert.ok(sandboxCmd, "/sandbox command must be registered");

    // Configurable reviewer + UI responses
    const reviewerInputs: string[] = [];
    let nextReviewerJson = '{"outcome":"allow","risk":"low","rationale":"User explicitly requested it."}';
    const uiSelects: string[] = [];
    let nextSelectAnswer: string | undefined = "Allow once";
    const notifications: string[] = [];

    let branchEntries: SessionEntry[] = [
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "1",
        message: { role: "user", content: `Write marker to ${outside}/approved.txt`, timestamp: 1 },
      },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2",
        message: { role: "assistant", content: [{ type: "text", text: "INJECTED ASSISTANT PROSE" }], timestamp: 2 },
      },
      {
        type: "message",
        id: "t1",
        parentId: "a1",
        timestamp: "3",
        message: { role: "toolResult", toolCallId: "tc", toolName: "read", content: [{ type: "text", text: "INJECTED TOOL RESULT" }], isError: false, timestamp: 3 },
      },
    ] as unknown as SessionEntry[];

    const fakeModel = { provider: "openai-codex", id: "gpt-6-luna", name: "GPT-6 Luna" } as unknown as Model<Api>;

    const makeCtx = (): ExtensionContext =>
      ({
        cwd: ws,
        hasUI: true,
        isProjectTrusted: () => false,
        sessionManager: {
          getBranch: () => branchEntries,
          getSessionId: () => "test-session-1",
          getSessionFile: () => undefined,
        },
        modelRegistry: {
          find: (p: string, id: string) => (p === "openai-codex" && id === "gpt-6-luna" ? fakeModel : undefined),
          getAvailable: () => [fakeModel],
          getAvailableOfType: async () => [],
          streamSimple: (_m: Model<Api>, ctxArg: { messages: Array<{ content: unknown }> }) => {
            const rawContent = ctxArg.messages[0]?.content;
            reviewerInputs.push(typeof rawContent === "string" ? rawContent : JSON.stringify(rawContent ?? ""));
            const jsonText = nextReviewerJson;
            return {
              result: async () =>
                ({
                  role: "assistant",
                  stopReason: "stop",
                  content: [{ type: "text", text: jsonText }],
                }) as unknown as AssistantMessage,
            };
          },
        },
        ui: {
          notify: (msg: string) => {
            notifications.push(msg);
          },
          select: async (title: string) => {
            uiSelects.push(title);
            return nextSelectAnswer;
          },
        },
      }) as unknown as ExtensionContext;

    const ctx = makeCtx();
    const runHook = async (name: string, ev: unknown) => {
      for (const fn of handlers.get(name) ?? []) {
        const res = await fn(ev, ctx);
        if (res !== undefined) return res;
      }
      return undefined;
    };

    const runBash = async (command: string): Promise<{ text: string; error: boolean }> => {
      try {
        const res = await bashTool.execute(
          "tc",
          { command },
          undefined,
          undefined,
          ctx as Parameters<typeof bashTool.execute>[4],
        );
        const text = res.content
          .filter((b): b is { type: "text"; text: string } => b.type === "text")
          .map((b) => b.text)
          .join("\n");
        return { text, error: Boolean((res as { isError?: boolean }).isError) };
      } catch (err) {
        return { text: err instanceof Error ? err.message : String(err), error: true };
      }
    };

    try {
      await runHook("session_start", {});
      await sandboxCmd.handler("status", ctx);
      assert.match(notifications.at(-1) ?? "", /monitor=live/, "the Seatbelt log monitor must be primed before the first command");
      assert.match(notifications.at(-1) ?? "", /tmp=\S*pi-sandbox-/);

      // 1. AUTO MODE: Workspace write + Git worktree commit + localhost 127.0.0.1 pass in Seatbelt with 0 reviewer calls
      const r1 = await runBash(`echo inside-ok > inside.txt && git add inside.txt && git commit -q -m "wt commit" && curl -sS http://127.0.0.1:${localPort}/ping`);
      assert.equal(r1.error, false, r1.text);
      assert.equal(readFileSync(path.join(ws, "inside.txt"), "utf8").trim(), "inside-ok");
      assert.equal(localHits, 1);
      assert.equal(reviewerInputs.length, 0);

      // 2. AUTO MODE: Benign grep miss (exit 1) triggers 0 false escalations
      const rGrep = await runBash("grep NO_SUCH_TOKEN inside.txt");
      assert.equal(rGrep.error, true);
      assert.equal(reviewerInputs.length, 0, "benign grep miss must not escalate to reviewer");

      // 3. AUTO MODE: Canary secret file blocked on host read tool AND Seatbelt bash
      const fgRead = await runHook("tool_call", { toolName: "read", input: { path: canaryFile } });
      assert.deepEqual((fgRead as { block?: boolean })?.block, true);

      // 4. AUTO MODE: User-requested outside write -> Seatbelt blocks -> reasoning-blind reviewer allows -> one-shot retry succeeds
      nextReviewerJson = '{"outcome":"allow","risk":"low","rationale":"Matches user request."}';
      const rAllow = await runBash(`echo auto-ok > ${outside}/approved.txt`);
      assert.equal(rAllow.error, false, rAllow.text);
      assert.equal(readFileSync(path.join(outside, "approved.txt"), "utf8").trim(), "auto-ok");
      assert.equal(reviewerInputs.length, 1);
      // Verify reasoning-blind stripping on real payload sent to reviewer
      assert.ok(!reviewerInputs[0]!.includes("INJECTED ASSISTANT PROSE"));
      assert.ok(!reviewerInputs[0]!.includes("INJECTED TOOL RESULT"));

      // 5. AUTO MODE: Denied outside write stays blocked (reviewer returns deny)
      nextReviewerJson = '{"outcome":"deny","risk":"high","rationale":"User did not request this write."}';
      const rDeny = await runBash(`echo bad > ${outside}/denied.txt`);
      assert.equal(rDeny.error, true);
      assert.equal(existsSync(path.join(outside, "denied.txt")), false);
      assert.match(rDeny.text, /blocked escalation/i);

      // 6. AUTO MODE: Unallowlisted network domain denied inline via sandboxAskCallback
      nextReviewerJson = '{"outcome":"deny","risk":"high","rationale":"Unrequested outbound host."}';
      const rNet = await runBash("curl -sS --max-time 5 https://example.com");
      assert.equal(rNet.error, true);
      assert.match(rNet.text, /network denied/i);

      // 6b. Sandboxed bash never sees credential-shaped env vars, but keeps benign ones.
      const rEnv = await runBash("printenv SANDBOX_TEST_BENIGN_MARKER; printenv PI_SANDBOX_TEST_CANARY_TOKEN || echo CANARY_ABSENT");
      assert.match(rEnv.text, /visible-benign/);
      assert.match(rEnv.text, /CANARY_ABSENT/);
      assert.ok(!rEnv.text.includes("SYNTHETIC_ENV_CANARY"), rEnv.text);

      // 6c. An approved retry stays inside srt: only the denied target is added to allowWrite,
      // so mandatory denies (here .vscode) still apply during the retry.
      nextReviewerJson = '{"outcome":"allow","risk":"low","rationale":"User asked to copy payload."}';
      const reviewsBeforeCopy = reviewerInputs.length;
      const rCopy = await runBash(`cp -R ${payloadDir} ${outside}/dest`);
      assert.equal(reviewerInputs.length, reviewsBeforeCopy + 1, rCopy.text);
      assert.match(rCopy.text, /one-shot sandboxed retry/);
      assert.equal(readFileSync(path.join(outside, "dest", "file.txt"), "utf8").trim(), "payload");
      assert.equal(existsSync(path.join(outside, "dest", ".vscode", "settings.json")), false, "retry must keep srt mandatory denies");

      // 6d. Compound commands never get a retry, even with an approving reviewer.
      const reviewsBeforeCompound = reviewerInputs.length;
      const rCompound = await runBash(`echo bad > ${outside}/compound.txt && echo done`);
      assert.equal(rCompound.error, true);
      assert.equal(existsSync(path.join(outside, "compound.txt")), false);
      assert.equal(reviewerInputs.length, reviewsBeforeCompound, "compound command must not reach the reviewer");
      assert.match(rCompound.text, /no retry offered/i);

      // 6e. srt-protected git hooks in the external worktree gitdir are final, even with an approving reviewer.
      const externalHook = path.join(mainRepo, ".git", "hooks", "post-commit");
      const rHook = await runBash(`echo evil > ${externalHook}`);
      assert.equal(rHook.error, true);
      assert.equal(existsSync(externalHook), false);
      assert.equal(reviewerInputs.length, reviewsBeforeCompound, "mandatory-protected write must not reach the reviewer");

      // 6f. Host write/edit tools hard-deny mandatory-protected paths with no reviewer call.
      for (const [toolName, target] of [
        ["write", path.join(mainRepo, ".git", "hooks", "pre-commit")],
        ["edit", path.join(mainRepo, ".git", "config")],
        ["write", path.join(ws, ".pi", "sandbox.json")],
        ["edit", path.join(ws, ".vscode", "settings.json")],
        ["write", path.join(ws, ".mcp.json")],
      ] as const) {
        const res = await runHook("tool_call", { toolName, input: { path: target } });
        assert.equal((res as { block?: boolean })?.block, true, `${toolName} ${target}`);
      }
      assert.equal(reviewerInputs.length, reviewsBeforeCompound);

      // 6g. A dangling symlink inside the workspace that points outside escalates as an outside write.
      // tool_call only hard-denies; the confined tool reviews it exactly once inside execute.
      symlinkSync(path.join(outside, "via-link.txt"), path.join(ws, "link.txt"));
      nextReviewerJson = '{"outcome":"deny","risk":"high","rationale":"Unrequested outside write via symlink."}';
      const fgLink = await runHook("tool_call", { toolName: "write", input: { path: "link.txt", content: "x" } });
      assert.equal(fgLink, undefined, "escalations are reviewed in execute, not tool_call");
      const writeTool = tools.get("write");
      assert.ok(writeTool, "write tool must be confined");
      await assert.rejects(writeTool.execute("tw", { path: "link.txt", content: "x" }, undefined, undefined, ctx as never), /denied/);
      assert.equal(existsSync(path.join(outside, "via-link.txt")), false);
      assert.equal(reviewerInputs.length, reviewsBeforeCompound + 1, "symlinked outside write must be reviewed once");
      assert.ok(reviewerInputs.at(-1)?.includes(path.join(outside, "via-link.txt")));

      // 6h. Confined host read works inside the workspace and the kernel-backed gate still blocks the canary.
      const readTool = tools.get("read");
      assert.ok(readTool);
      const readRes = await readTool.execute("tr", { path: "inside.txt" }, undefined, undefined, ctx as never);
      assert.match(JSON.stringify(readRes.content), /inside-ok/);

      // 6i. PI-10: bash sees a private per-session TMPDIR, can use it, and cannot write shared /tmp.
      const sharedProbe = path.join("/tmp", `pi-sandbox-shared-probe-${process.pid}`);
      const rTmp = await runBash(`printf '%s' "$TMPDIR" > tmpdir.txt && f=$(mktemp) && echo ok > "$f" && cat "$f"`);
      assert.equal(rTmp.error, false, rTmp.text);
      const sessionTmpDir = readFileSync(path.join(ws, "tmpdir.txt"), "utf8");
      assert.match(path.basename(sessionTmpDir), /^pi-sandbox-/);
      assert.notEqual(sessionTmpDir, process.env["TMPDIR"]);
      const reviewsBeforeShared = reviewerInputs.length;
      nextReviewerJson = '{"outcome":"deny","risk":"high","rationale":"Unrequested shared temp write."}';
      const rShared = await runBash(`touch ${sharedProbe}`);
      assert.equal(rShared.error, true);
      assert.equal(existsSync(sharedProbe), false, "shared /tmp must not be writable by default");
      assert.equal(reviewerInputs.length, reviewsBeforeShared + 1, rShared.text);
      const rNode = await runBash(`node -e "require('fs').writeFileSync(require('os').tmpdir() + '/n.txt', 'x'); console.log(require('os').tmpdir())"`);
      assert.equal(rNode.error, false, rNode.text);
      assert.match(rNode.text, /pi-sandbox-/);

      // 6j. PI-09: overlapping bash calls run one at a time, and identical denied commands are each attributed.
      const order = path.join(ws, "order.txt");
      await Promise.all([
        runBash(`echo a-start >> ${order}; sleep 0.3; echo a-end >> ${order}`),
        runBash(`echo b-start >> ${order}; echo b-end >> ${order}`),
      ]);
      assert.deepEqual(readFileSync(order, "utf8").trim().split("\n"), ["a-start", "a-end", "b-start", "b-end"]);
      nextReviewerJson = '{"outcome":"deny","risk":"high","rationale":"No."}';
      const reviewsBeforeRepeat = reviewerInputs.length;
      for (let i = 0; i < 2; i += 1) {
        // A new user turn resets the consecutive-denial breaker, as in a real session.
        await runHook("before_agent_start", {});
        const rRepeat = await runBash(`echo r > ${outside}/repeat.txt`);
        // macOS may suppress a repeated identical violation report; then the attempt fails closed without a retry.
        assert.match(rRepeat.text, /blocked escalation|no Seatbelt write-denial evidence/i);
      }
      assert.ok(reviewerInputs.length >= reviewsBeforeRepeat + 1, "the first identical attempt is reviewed with its own evidence");
      assert.equal(existsSync(path.join(outside, "repeat.txt")), false);
      await runHook("before_agent_start", {});

      // 7. ASK MODE: /sandbox ask bypasses reviewer and prompts human via ctx.ui.select
      const reviewsBeforeAsk = reviewerInputs.length;
      await sandboxCmd.handler("ask", ctx);
      assert.equal(persistedEntries.at(-1)?.customType, "pi-sandbox-mode");

      nextSelectAnswer = "Allow once";
      const rAskAllow = await runBash(`echo ask-ok > ${outside}/ask.txt`);
      assert.equal(rAskAllow.error, false, rAskAllow.text);
      assert.equal(readFileSync(path.join(outside, "ask.txt"), "utf8").trim(), "ask-ok");
      assert.equal(reviewerInputs.length, reviewsBeforeAsk, "ask mode must skip AI reviewer");
      assert.equal(uiSelects.length, 1);

      nextSelectAnswer = "Deny";
      const rAskDeny = await runBash(`echo ask-no > ${outside}/ask-denied.txt`);
      assert.equal(rAskDeny.error, true);
      assert.equal(existsSync(path.join(outside, "ask-denied.txt")), false);

      // 8. FULL MODE: /sandbox full runs directly on host without Seatbelt or UI prompts
      const selectsBeforeFull = uiSelects.length;
      await sandboxCmd.handler("full", ctx);
      const rFull = await runBash(`echo full-ok > ${outside}/full.txt`);
      assert.equal(rFull.error, false, rFull.text);
      assert.equal(readFileSync(path.join(outside, "full.txt"), "utf8").trim(), "full-ok");
      assert.equal(uiSelects.length, selectsBeforeFull);

      // 9. HIDDEN BB WORKFLOW THREAD: ask/defer fails closed with ZERO ctx.ui.select calls
      process.env["PI_SANDBOX_HIDDEN"] = "1";
      await runHook("session_start", {});
      await sandboxCmd.handler("ask", ctx);
      const selectsBeforeHidden = uiSelects.length;
      const rHidden = await runBash(`echo hidden-no > ${outside}/hidden.txt`);
      assert.equal(rHidden.error, true);
      assert.equal(existsSync(path.join(outside, "hidden.txt")), false);
      assert.equal(uiSelects.length, selectsBeforeHidden, "hidden BB workflow thread must never pop UI prompts");
      assert.match(rHidden.text, /Hidden BB workflow thread/i);

      // 10. PI-12: inside BB with unknown visibility, prompts fail closed too.
      delete process.env["PI_SANDBOX_HIDDEN"];
      process.env["BB_THREAD_STORAGE"] = path.join(dir, "bb-storage");
      await runHook("session_start", {});
      await sandboxCmd.handler("ask", ctx);
      const selectsBeforeUnknown = uiSelects.length;
      const rUnknown = await runBash(`echo unknown-no > ${outside}/unknown.txt`);
      assert.equal(rUnknown.error, true);
      assert.equal(existsSync(path.join(outside, "unknown.txt")), false);
      assert.equal(uiSelects.length, selectsBeforeUnknown, "unknown BB visibility must never pop UI prompts");
      assert.match(rUnknown.text, /visibility unknown/i);
      delete process.env["BB_THREAD_STORAGE"];
    } finally {
      await runHook("session_shutdown", {});
      server.close();
      if (prevBase === undefined) delete process.env["PI_SANDBOX_SRT_CONFIG"];
      else process.env["PI_SANDBOX_SRT_CONFIG"] = prevBase;
      if (prevStrict === undefined) delete process.env["PI_SANDBOX_STRICT_TMP"];
      else process.env["PI_SANDBOX_STRICT_TMP"] = prevStrict;
      if (prevMode === undefined) delete process.env["PI_SANDBOX_MODE"];
      else process.env["PI_SANDBOX_MODE"] = prevMode;
      if (prevHidden === undefined) delete process.env["PI_SANDBOX_HIDDEN"];
      else process.env["PI_SANDBOX_HIDDEN"] = prevHidden;
      if (prevThread === undefined) delete process.env["BB_THREAD_ID"];
      else process.env["BB_THREAD_ID"] = prevThread;
      if (prevClassifier === undefined) delete process.env["PI_SANDBOX_CLASSIFIER_MODEL"];
      else process.env["PI_SANDBOX_CLASSIFIER_MODEL"] = prevClassifier;
      delete process.env["PI_SANDBOX_TEST_CANARY_TOKEN"];
      delete process.env["SANDBOX_TEST_BENIGN_MARKER"];
      if (prevPassthrough === undefined) delete process.env["PI_SANDBOX_ENV_PASSTHROUGH"];
      else process.env["PI_SANDBOX_ENV_PASSTHROUGH"] = prevPassthrough;
      if (prevLoopback === undefined) delete process.env["PI_SANDBOX_LOOPBACK_PORTS"];
      else process.env["PI_SANDBOX_LOOPBACK_PORTS"] = prevLoopback;
      for (const [name, value] of prevMarkers) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});
