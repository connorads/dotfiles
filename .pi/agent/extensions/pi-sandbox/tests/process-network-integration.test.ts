/**
 * Real-Seatbelt regression tests for the PSB process-lifetime and network
 * findings: background and detached children, timeouts, shutdown, proxy
 * attribution, local binding and loopback egress.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry, ToolDefinition } from "@earendil-works/pi-coding-agent";

import piSandboxExtension from "../index.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function listen(onHit: () => void): Promise<{ server: Server; port: number }> {
  const server = createServer((_req, res) => {
    onHit();
    res.end("hit\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return { server, port: addr.port };
}

const ENV_KEYS = [
  "PI_SANDBOX_SRT_CONFIG",
  "PI_SANDBOX_STRICT_TMP",
  "PI_SANDBOX_MODE",
  "PI_SANDBOX_CLASSIFIER_MODEL",
  "PI_SANDBOX_HIDDEN",
  "PI_SANDBOX_LOOPBACK_PORTS",
  "BB_THREAD_ID",
  "BB_THREAD_STORAGE",
  "BB_PERMISSION_MODE",
  "BB_ENVIRONMENT_ID",
  "BB_PROJECT_ID",
] as const;

describe("PSB process lifetime and network isolation (real Seatbelt)", () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "psb-int-")));
  const ws = path.join(dir, "ws");
  const outside = path.join(dir, "outside");
  mkdirSync(ws, { recursive: true });
  mkdirSync(outside, { recursive: true });
  for (const args of [["init", "-q", "-b", "main"], ["config", "user.email", "test@users.noreply.github.com"], ["config", "user.name", "Test"]]) {
    execFileSync("git", args, { cwd: ws });
  }
  writeFileSync(path.join(ws, "ok.test.mjs"), 'import test from "node:test";\ntest("ok", () => {});\n');
  writeFileSync(path.join(ws, "tsconfig.json"), JSON.stringify({ compilerOptions: { noEmit: true, strict: true }, files: ["a.ts"] }));
  writeFileSync(path.join(ws, "a.ts"), "export const a: number = 1;\n");
  const basePath = path.join(dir, "base.json");
  writeFileSync(
    basePath,
    JSON.stringify({
      network: { allowedDomains: ["github.com"], deniedDomains: [] },
      filesystem: { denyRead: [path.join(dir, "canary")], allowWrite: [".", "./**"], denyWrite: [path.join(dir, "canary")] },
    }),
  );

  const saved = ENV_KEYS.map((k) => [k, process.env[k]] as const);
  const handlers = new Map<string, Array<(ev: unknown, ctx: ExtensionContext) => Promise<unknown>>>();
  const tools = new Map<string, ToolDefinition>();
  const reviewerInputs: string[] = [];
  const uiSelects: string[] = [];
  let allowedHits = 0;
  let unlistedHits = 0;
  let allowed: { server: Server; port: number } | null = null;
  let unlisted: { server: Server; port: number } | null = null;
  let shutDown = false;

  const fakePi = {
    on(event: string, fn: (ev: unknown, ctx: ExtensionContext) => Promise<unknown>) {
      handlers.set(event, [...(handlers.get(event) ?? []), fn]);
    },
    registerTool(def: ToolDefinition) {
      tools.set(def.name, def);
    },
    registerCommand() {},
    appendEntry() {},
    getAllTools() {
      const extensionPath = fileURLToPath(new URL("../index.ts", import.meta.url));
      return [...tools.keys()].map((name) => ({ name, sourceInfo: { path: extensionPath } }));
    },
  } as unknown as ExtensionAPI;
  piSandboxExtension(fakePi);

  const fakeModel = { provider: "openai-codex", id: "gpt-6-luna", name: "GPT-6 Luna" } as unknown as Model<Api>;
  const branch = [
    { type: "message", id: "u1", parentId: null, timestamp: "1", message: { role: "user", content: `Write files to ${outside}`, timestamp: 1 } },
  ] as unknown as SessionEntry[];
  const ctx = {
    cwd: ws,
    hasUI: true,
    isProjectTrusted: () => false,
    sessionManager: { getBranch: () => branch, getSessionId: () => "psb-int", getSessionFile: () => undefined },
    modelRegistry: {
      find: () => fakeModel,
      getAvailable: () => [fakeModel],
      getAvailableOfType: async () => [],
      streamSimple: (_m: Model<Api>, c: { messages: Array<{ content: unknown }> }) => {
        reviewerInputs.push(JSON.stringify(c.messages[0]?.content ?? ""));
        return {
          result: async () =>
            ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: '{"outcome":"allow","risk":"low","rationale":"ok"}' }] }) as unknown as AssistantMessage,
        };
      },
    },
    ui: {
      notify: () => {},
      select: async (title: string) => {
        uiSelects.push(title);
        return "Allow once";
      },
    },
  } as unknown as ExtensionContext;

  const runHook = async (name: string) => {
    for (const fn of handlers.get(name) ?? []) await fn({}, ctx);
  };

  const runBash = async (command: string, timeout?: number): Promise<{ text: string; error: boolean; ms: number }> => {
    const bash = tools.get("bash");
    assert.ok(bash);
    const started = Date.now();
    try {
      const res = await bash.execute("tc", { command, ...(timeout !== undefined ? { timeout } : {}) }, undefined, undefined, ctx as never);
      const text = res.content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
      return { text, error: Boolean((res as { isError?: boolean }).isError), ms: Date.now() - started };
    } catch (err) {
      return { text: err instanceof Error ? err.message : String(err), error: true, ms: Date.now() - started };
    }
  };

  before(async () => {
    allowed = await listen(() => {
      allowedHits += 1;
    });
    unlisted = await listen(() => {
      unlistedHits += 1;
    });
    for (const key of ENV_KEYS) delete process.env[key];
    process.env["PI_SANDBOX_SRT_CONFIG"] = basePath;
    process.env["PI_SANDBOX_STRICT_TMP"] = "1";
    process.env["PI_SANDBOX_MODE"] = "auto";
    process.env["PI_SANDBOX_CLASSIFIER_MODEL"] = "off";
    process.env["PI_SANDBOX_LOOPBACK_PORTS"] = String(allowed.port);
    await runHook("session_start");
  });

  after(async () => {
    if (!shutDown) await runHook("session_shutdown");
    allowed?.server.close();
    unlisted?.server.close();
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("PSB-10: a timeout kills the whole sandboxed process tree and returns promptly", async () => {
    const r = await runBash("sleep 12; echo done", 2);
    assert.equal(r.error, true);
    assert.ok(r.ms < 6_000, `returned after ${r.ms} ms`);
    assert.doesNotMatch(r.text, /\bdone\b/);
  });

  it("PSB-05: background jobs do not outlive the call", async () => {
    const late = path.join(ws, "late.txt");
    const r = await runBash(`(sleep 1; echo late > ${late}) >/dev/null 2>&1 & echo started`);
    assert.match(r.text, /started/);
    await sleep(2_000);
    assert.equal(existsSync(late), false, "a background job wrote after the call returned");
  });

  it("PSB-06: a detached leftover cannot reach the proxy during a later, innocent call", async () => {
    const reviewsBefore = reviewerInputs.length;
    const spawnLeftover =
      `node -e "require('child_process').spawn('/bin/sh',['-c','sleep 1; curl -s --max-time 4 http://stale-probe.invalid/leak'],{detached:true,stdio:'ignore'}).unref()"`;
    const first = await runBash(spawnLeftover);
    assert.equal(first.error, false, first.text);
    const second = await runBash("sleep 4; echo innocent-done");
    assert.match(second.text, /innocent-done/);
    const leaked = reviewerInputs.slice(reviewsBefore).filter((input) => input.includes("stale-probe"));
    assert.deepEqual(leaked, [], "a stale request was reviewed against the innocent command");
    assert.equal(uiSelects.some((t) => t.includes("stale-probe")), false);
  });

  it("PSB-07: sandboxed code cannot bind a listening socket on any interface", async () => {
    const r = await runBash(
      `node -e "require('net').createServer().on('error',e=>{console.log('BIND-'+e.code);process.exit(3)}).listen(0,'0.0.0.0',()=>{console.log('BOUND');process.exit(0)})"`,
    );
    assert.match(r.text, /BIND-EPERM/);
    assert.doesNotMatch(r.text, /BOUND/);
  });

  it("PSB-08: loopback egress reaches only listed ports", async () => {
    assert.ok(allowed && unlisted);
    const ok = await runBash(`curl -sS --noproxy '*' --max-time 5 http://127.0.0.1:${allowed.port}/`);
    assert.equal(ok.error, false, ok.text);
    assert.equal(allowedHits, 1);
    const blocked = await runBash(`curl -sS --noproxy '*' --max-time 5 http://127.0.0.1:${unlisted.port}/`);
    assert.equal(blocked.error, true);
    const viaV6 = await runBash(`curl -sS --noproxy '*' --max-time 5 'http://[::1]:${unlisted.port}/'`);
    assert.equal(viaV6.error, true);
    assert.equal(unlistedHits, 0);
  });

  it("PSB-04 and PSB-02: eval wrappers and glob names never reach the reviewer or a retry", async () => {
    const reviewsBefore = reviewerInputs.length;
    const ce = await runBash(`command eval 'echo hi > ${outside}/ce.txt && echo x > ${ws}/hidden-second-action.txt'`);
    assert.match(ce.text, /no retry offered/);
    assert.equal(existsSync(path.join(outside, "ce.txt")), false);
    const glob = await runBash(`touch '${outside}/build-*.log'`);
    assert.match(glob.text, /no retry offered/);
    assert.equal(reviewerInputs.length, reviewsBefore);
  });

  it("keeps workspace git, node --test, pnpm and tsc working without escalation", async () => {
    const reviewsBefore = reviewerInputs.length;
    const r = await runBash("git add -A && git commit -q -m sandboxed && git log --oneline -1 && node --test ok.test.mjs && pnpm --version && tsc -p tsconfig.json && echo USABLE");
    assert.equal(r.error, false, r.text);
    assert.match(r.text, /sandboxed/);
    assert.match(r.text, /USABLE/);
    assert.equal(reviewerInputs.length, reviewsBefore);
  });

  it("still retries a plain, approved single-target outside write", async () => {
    const r = await runBash(`echo ok > ${outside}/plain.txt`);
    assert.equal(r.error, false, r.text);
    assert.match(r.text, /one-shot sandboxed retry/);
    assert.equal(existsSync(path.join(outside, "plain.txt")), true);
  });

  it("PSB-10: session shutdown stops a running command instead of waiting for it", async () => {
    const running = runBash("sleep 20; echo done");
    await sleep(500);
    const started = Date.now();
    await runHook("session_shutdown");
    shutDown = true;
    const shutdownMs = Date.now() - started;
    const r = await running;
    assert.ok(shutdownMs < 5_000, `shutdown took ${shutdownMs} ms`);
    assert.doesNotMatch(r.text, /\bdone\b/);
  });
});
