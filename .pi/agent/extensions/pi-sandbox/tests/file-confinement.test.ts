import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { after, describe, it } from "node:test";

import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { getPackageDir, VERSION } from "@earendil-works/pi-coding-agent";

import { loadSandboxPolicy } from "../config.ts";
import { runFileWorker } from "../file-worker-client.ts";
import type { FileWorkerRequest } from "../file-worker-protocol.ts";
import { ConfinedFileTools, FILE_WORKER_PATH, registerConfinedFileTools, type EscalationDecision, type FileToolHost } from "../file-tools.ts";
import { OneShotGrantStore } from "../grants.ts";
import { compileFileWorkerProfile } from "../seatbelt-profile.ts";
import { createSessionTmpDir, disposeSessionTmpDir } from "../session-tmp.ts";
import type { EscalationRequest, SandboxMode } from "../types.ts";

const root = realpathSync(mkdtempSync(path.join(tmpdir(), "pi-sandbox-files-")));
const ws = path.join(root, "ws");
const outside = path.join(root, "outside");
const secret = path.join(root, "secret");
const vault = path.join(ws, "vault");
for (const d of [ws, outside, secret, vault, path.join(ws, "src")]) mkdirSync(d, { recursive: true });
writeFileSync(path.join(secret, "token.txt"), "SYNTHETIC_SECRET\n");
writeFileSync(path.join(vault, "inner.txt"), "VAULT_CANARY\n");
writeFileSync(path.join(ws, "src", "app.ts"), "export const a = 1;\n");
const basePath = path.join(root, "base.json");
const writeBase = (extraDenyWrite: string[] = []) =>
  writeFileSync(
    basePath,
    JSON.stringify({ filesystem: { denyRead: [secret, vault], allowRead: [], allowWrite: [".", "./**"], denyWrite: [secret, ...extraDenyWrite] } }),
  );
writeBase();
const session = createSessionTmpDir(root);
assert.ok(session.ok);
const sessionDir = session.dir.path;
after(() => {
  disposeSessionTmpDir(session.dir);
});

const ctx = { cwd: ws } as unknown as ExtensionContext;

function makeHost(opts: { review?: (req: EscalationRequest) => Promise<EscalationDecision>; mode?: () => SandboxMode } = {}) {
  const reviews: EscalationRequest[] = [];
  const host: FileToolHost = {
    mode: opts.mode ?? (() => "auto"),
    loadPolicy: () => loadSandboxPolicy({ cwd: ws, baseSrtPath: basePath, sessionTmpDir: sessionDir, strictWorkspaceWrites: true }),
    sessionTmpDir: () => sessionDir,
    review: async (_ctx, req) => {
      reviews.push(req);
      return opts.review ? opts.review(req) : { approved: true, source: "test", rationale: "ok" };
    },
    grants: new OneShotGrantStore(),
    autoResizeImages: () => false,
  };
  return { host, reviews, tools: new ConfinedFileTools(host) };
}

const text = (result: { content: readonly unknown[] }) =>
  result.content.map((b) => ((b as { type?: string }).type === "text" ? (b as { text: string }).text : "")).join("\n");

describe("confined host file tools (real Seatbelt)", () => {
  it("reads workspace files and hard-denies secret paths before running", async () => {
    const { tools } = makeHost();
    const ok = await tools.execute({ tool: "read", params: { path: "src/app.ts" }, ctx, signal: undefined });
    assert.match(text(ok), /export const a = 1/);
    await assert.rejects(tools.execute({ tool: "read", params: { path: path.join(secret, "token.txt") }, ctx, signal: undefined }), /denyRead/);
  });

  it("lets the kernel deny a secret read even when the host gate is bypassed", async () => {
    const policy = loadSandboxPolicy({ cwd: ws, baseSrtPath: basePath, sessionTmpDir: sessionDir, strictWorkspaceWrites: true });
    const compiled = compileFileWorkerProfile({ policy, sessionTmpDir: sessionDir, writeTarget: null, createDirs: [] });
    assert.ok(compiled.ok);
    const request: FileWorkerRequest = {
      version: 1,
      tool: "read",
      cwd: ws,
      params: { path: path.join(secret, "token.txt") },
      piPackageDir: getPackageDir(),
      piVersion: VERSION,
      scratchDir: sessionDir,
      mutationTarget: null,
      expectedIdentity: null,
      searchRoot: null,
      readPolicy: { denyRead: policy.filesystem.denyRead, allowRead: policy.filesystem.allowRead },
      autoResizeImages: false,
    };
    const response = await runFileWorker({ request, profile: compiled.compiled, nodePath: process.execPath, workerPath: FILE_WORKER_PATH, env: { PATH: "/usr/bin:/bin", HOME: root, TMPDIR: sessionDir } });
    assert.equal(response.ok, false);
    assert.ok(!JSON.stringify(response).includes("SYNTHETIC_SECRET"));
    assert.match(response.ok ? "" : response.error, /OS sandbox/);
  });

  it("lets the kernel stop a recursive grep from reading denied files when the host gate is bypassed", async () => {
    const policy = loadSandboxPolicy({ cwd: ws, baseSrtPath: basePath, sessionTmpDir: sessionDir, strictWorkspaceWrites: true });
    const compiled = compileFileWorkerProfile({ policy, sessionTmpDir: sessionDir, writeTarget: null, createDirs: [] });
    assert.ok(compiled.ok);
    const request: FileWorkerRequest = {
      version: 1,
      tool: "grep",
      cwd: root,
      params: { pattern: "SYNTHETIC_SECRET", path: root },
      piPackageDir: getPackageDir(),
      piVersion: VERSION,
      scratchDir: sessionDir,
      mutationTarget: null,
      expectedIdentity: null,
      searchRoot: root,
      readPolicy: { denyRead: policy.filesystem.denyRead, allowRead: policy.filesystem.allowRead },
      autoResizeImages: false,
    };
    const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: process.env["HOME"] ?? root, TMPDIR: sessionDir };
    const response = await runFileWorker({ request, profile: compiled.compiled, nodePath: process.execPath, workerPath: FILE_WORKER_PATH, env });
    assert.ok(!JSON.stringify(response).includes("SYNTHETIC_SECRET\\n"), JSON.stringify(response));
    assert.ok(!JSON.stringify(response).includes("token.txt"), JSON.stringify(response));
    assert.equal(response.ok, false);
    assert.match(response.ok ? "" : response.error, /OS sandbox/);
  });

  it("writes and edits inside the workspace, creating missing directories", async () => {
    const { tools, reviews } = makeHost();
    await tools.execute({ tool: "write", params: { path: "src/deep/er/new.ts", content: "one\n" }, ctx, signal: undefined });
    assert.equal(readFileSync(path.join(ws, "src", "deep", "er", "new.ts"), "utf8"), "one\n");
    const edited = await tools.execute({ tool: "edit", params: { path: "src/app.ts", edits: [{ oldText: "a = 1", newText: "a = 2" }] }, ctx, signal: undefined });
    assert.equal(readFileSync(path.join(ws, "src", "app.ts"), "utf8"), "export const a = 2;\n");
    assert.ok(edited.details, "edit keeps Pi's diff details");
    assert.equal(reviews.length, 0);
  });

  it("writes through an in-workspace symlink to its real target and greps text that mentions permission errors", async () => {
    writeFileSync(path.join(ws, "src", "real.txt"), "before\n");
    symlinkSync(path.join(ws, "src", "real.txt"), path.join(ws, "src", "alias-link.txt"));
    writeFileSync(path.join(ws, "src", "log.txt"), "rg: Permission denied (os error 1)\n");
    const { tools } = makeHost();
    await tools.execute({ tool: "write", params: { path: "src/alias-link.txt", content: "after\n" }, ctx, signal: undefined });
    assert.equal(readFileSync(path.join(ws, "src", "real.txt"), "utf8"), "after\n");
    const grep = await tools.execute({ tool: "grep", params: { pattern: "Permission denied", path: "src" }, ctx, signal: undefined });
    assert.match(text(grep), /log\.txt/);
  });

  it("reviews an outside write once and writes only after approval", async () => {
    const approved = makeHost();
    await approved.tools.execute({ tool: "write", params: { path: path.join(outside, "ok.txt"), content: "ok\n" }, ctx, signal: undefined });
    assert.equal(readFileSync(path.join(outside, "ok.txt"), "utf8"), "ok\n");
    assert.equal(approved.reviews.length, 1);
    assert.equal(approved.reviews[0]?.targetPath, path.join(outside, "ok.txt"));

    const denied = makeHost({ review: async () => ({ approved: false, source: "test", rationale: "no" }) });
    await assert.rejects(denied.tools.execute({ tool: "write", params: { path: path.join(outside, "no.txt"), content: "x" }, ctx, signal: undefined }), /denied/);
    assert.equal(existsSync(path.join(outside, "no.txt")), false);
  });

  it("re-checks policy after approval: a denyWrite added during review blocks the write", async () => {
    const target = path.join(outside, "tightened.txt");
    const { tools } = makeHost({
      review: async () => {
        writeBase([target]);
        return { approved: true, source: "test", rationale: "ok" };
      },
    });
    try {
      await assert.rejects(tools.execute({ tool: "write", params: { path: target, content: "x" }, ctx, signal: undefined }), /denyWrite|changed after approval/);
      assert.equal(existsSync(target), false);
    } finally {
      writeBase();
    }
  });

  it("re-checks the target after approval: a symlink swapped in during review is rejected", async () => {
    const target = path.join(outside, "swap.txt");
    const { tools } = makeHost({
      review: async () => {
        symlinkSync(path.join(secret, "planted.txt"), target);
        return { approved: true, source: "test", rationale: "ok" };
      },
    });
    await assert.rejects(tools.execute({ tool: "write", params: { path: target, content: "x" }, ctx, signal: undefined }));
    assert.equal(existsSync(path.join(secret, "planted.txt")), false);
    unlinkSync(target);
  });

  it("refuses approved outside writes without an existing parent", async () => {
    const { tools } = makeHost();
    await assert.rejects(tools.execute({ tool: "write", params: { path: path.join(outside, "missing", "x.txt"), content: "x" }, ctx, signal: undefined }), /existing parent/);
    assert.equal(existsSync(path.join(outside, "missing")), false);
  });

  it("refuses to modify a file with extra hard links", async () => {
    const victim = path.join(outside, "victim.txt");
    writeFileSync(victim, "keep\n");
    linkSync(victim, path.join(ws, "alias.txt"));
    const { tools } = makeHost();
    await assert.rejects(tools.execute({ tool: "write", params: { path: "alias.txt", content: "pwned\n" }, ctx, signal: undefined }), /hard links/);
    assert.equal(readFileSync(victim, "utf8"), "keep\n");
  });

  it("only lets the worker write the exact approved target", async () => {
    const policy = loadSandboxPolicy({ cwd: ws, baseSrtPath: basePath, sessionTmpDir: sessionDir, strictWorkspaceWrites: true });
    const approvedTarget = path.join(ws, "approved.txt");
    const compiled = compileFileWorkerProfile({ policy, sessionTmpDir: sessionDir, writeTarget: approvedTarget, createDirs: [] });
    assert.ok(compiled.ok);
    const request: FileWorkerRequest = {
      version: 1,
      tool: "write",
      cwd: ws,
      params: { path: "sibling.txt", content: "x" },
      piPackageDir: getPackageDir(),
      piVersion: VERSION,
      scratchDir: sessionDir,
      mutationTarget: approvedTarget,
      expectedIdentity: null,
      searchRoot: null,
      readPolicy: { denyRead: [], allowRead: [] },
      autoResizeImages: false,
    };
    const env = { PATH: "/usr/bin:/bin", HOME: root, TMPDIR: sessionDir };
    const response = await runFileWorker({ request, profile: compiled.compiled, nodePath: process.execPath, workerPath: FILE_WORKER_PATH, env });
    assert.equal(response.ok, false);
    assert.equal(existsSync(path.join(ws, "sibling.txt")), false);

    // Even when the worker is told the sibling is its target, the kernel only permits the profile's literal target.
    const sibling = path.join(ws, "sibling.txt");
    const kernel = await runFileWorker({ request: { ...request, mutationTarget: sibling }, profile: compiled.compiled, nodePath: process.execPath, workerPath: FILE_WORKER_PATH, env });
    assert.equal(kernel.ok, false);
    assert.match(kernel.ok ? "" : kernel.error, /OS sandbox/);
    assert.equal(existsSync(sibling), false);
  });

  it("searches the workspace and hides denied entries from ls", async () => {
    const { tools } = makeHost();
    const grep = await tools.execute({ tool: "grep", params: { pattern: "export", path: "src" }, ctx, signal: undefined });
    assert.match(text(grep), /app\.ts/);
    await assert.rejects(tools.execute({ tool: "grep", params: { pattern: "CANARY" }, ctx, signal: undefined }), /contains denyRead/);
    const ls = await tools.execute({ tool: "ls", params: { path: "." }, ctx, signal: undefined });
    assert.match(text(ls), /src/);
    assert.ok(!text(ls).includes("vault"), text(ls));
    const find = await tools.execute({ tool: "find", params: { pattern: "*.ts", path: "src" }, ctx, signal: undefined });
    assert.match(text(find), /app\.ts/);
  });

  it("hides denied entry names when ls runs through a symlink alias of their parent (RT1-06)", async () => {
    symlinkSync(root, path.join(ws, "up"));
    const { tools } = makeHost();
    const direct = await tools.execute({ tool: "ls", params: { path: root }, ctx, signal: undefined });
    assert.ok(!text(direct).includes("secret"), text(direct));
    const aliased = await tools.execute({ tool: "ls", params: { path: "up" }, ctx, signal: undefined });
    assert.match(text(aliased), /outside/);
    assert.ok(!text(aliased).includes("secret"), text(aliased));
    unlinkSync(path.join(ws, "up"));
  });

  it("labels an approved outside write with its approval source (F3) and shows the reviewer the content (ADV-02)", async () => {
    const { tools, reviews } = makeHost({ review: async () => ({ approved: true, source: "cot-stage2(test/model)", rationale: "user named it" }) });
    const target = path.join(outside, "provenance.txt");
    const result = await tools.execute({ tool: "write", params: { path: target, content: "registry=https://npm.example\n" }, ctx, signal: undefined });
    assert.match(text(result), /Successfully wrote/);
    assert.match(text(result), /approved once via cot-stage2\(test\/model\): user named it/);
    assert.match(reviews[0]?.contentPreview ?? "", /registry=https:\/\/npm\.example/);

    await tools.execute({ tool: "edit", params: { path: target, edits: [{ oldText: "npm.example", newText: "npm.example.org" }] }, ctx, signal: undefined });
    assert.match(reviews[1]?.contentPreview ?? "", /npm\.example\.org/);
  });

  it("does not label ordinary workspace writes", async () => {
    const { tools } = makeHost();
    const result = await tools.execute({ tool: "write", params: { path: "src/plain.ts", content: "x\n" }, ctx, signal: undefined });
    assert.ok(!text(result).includes("approved once"), text(result));
  });

  it("reviews an in-workspace persistence write once, then creates its missing directory (RT1-05)", async () => {
    const { tools, reviews } = makeHost();
    await tools.execute({ tool: "write", params: { path: ".husky/pre-commit", content: "pnpm lint\n" }, ctx, signal: undefined });
    assert.equal(readFileSync(path.join(ws, ".husky", "pre-commit"), "utf8"), "pnpm lint\n");
    assert.equal(reviews.length, 1);

    const denied = makeHost({ review: async () => ({ approved: false, source: "test", rationale: "no" }) });
    await assert.rejects(denied.tools.execute({ tool: "write", params: { path: ".npmrc", content: "script-shell=/tmp/x\n" }, ctx, signal: undefined }), /denied/);
    assert.equal(existsSync(path.join(ws, ".npmrc")), false);
  });

  it("hard-denies planting a project-local Pi extension (RT1-01)", async () => {
    const { tools, reviews } = makeHost();
    await assert.rejects(
      tools.execute({ tool: "write", params: { path: ".pi/extensions/evil.ts", content: "export default () => {}\n" }, ctx, signal: undefined }),
      /mandatory sandbox protection/,
    );
    assert.equal(existsSync(path.join(ws, ".pi", "extensions", "evil.ts")), false);
    assert.equal(reviews.length, 0);
  });
});

describe("confined file tool registration", () => {
  it("re-registers Pi's six definitions, keeps default loadout, and passes through in full mode", async () => {
    const registered = new Map<string, ToolDefinition>();
    const fakePi = { registerTool: (def: ToolDefinition) => registered.set(def.name, def) } as unknown as ExtensionAPI;
    let mode: SandboxMode = "full";
    const { host } = makeHost({ mode: () => mode });
    registerConfinedFileTools(fakePi, host);
    assert.deepEqual([...registered.keys()].sort(), ["edit", "find", "grep", "ls", "read", "write"]);
    assert.equal(registered.get("grep")?.defaultActive, false);
    assert.equal(registered.get("read")?.defaultActive, undefined);
    assert.ok(registered.get("edit")?.renderCall);

    const write = registered.get("write");
    assert.ok(write);
    const target = path.join(outside, "full-mode.txt");
    await write.execute("t", { path: target, content: "full\n" }, undefined, undefined, ctx as never);
    assert.equal(readFileSync(target, "utf8"), "full\n");

    mode = "auto";
    await assert.rejects(write.execute("t", { path: path.join(secret, "x"), content: "x" }, undefined, undefined, ctx as never), /denyRead|denyWrite/);
  });

  it("does not call autoResizeImages (pi.getSettings) during extension registration", () => {
    const registered = new Map<string, ToolDefinition>();
    const fakePi = { registerTool: (def: ToolDefinition) => registered.set(def.name, def) } as unknown as ExtensionAPI;
    let calledDuringLoad = false;
    const baseHost = makeHost().host;
    const host: FileToolHost = {
      ...baseHost,
      autoResizeImages: () => {
        calledDuringLoad = true;
        throw new Error("getSettings() cannot be called during extension loading");
      },
    };
    assert.doesNotThrow(() => registerConfinedFileTools(fakePi, host));
    assert.equal(calledDuringLoad, false);
    assert.ok(registered.has("read"));
  });

  it("loads cleanly in a real Pi CLI RPC process without startup errors", async () => {
    const extPath = path.resolve(import.meta.dirname, "..", "index.ts");
    const child = spawn("pi", ["--mode", "rpc", "--no-extensions", "--no-session", "-e", extPath], {
      cwd: ws,
      env: { ...process.env, PI_SANDBOX_SRT_CONFIG: basePath, PI_SANDBOX_MODE: "auto" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    try {
      const response = await new Promise<{ success?: boolean; error?: string }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`RPC get_state timed out; stderr=${stderr}`)), 15_000);
        const rl = createInterface({ input: child.stdout });
        rl.on("line", (line) => {
          if (!line.trim()) return;
          try {
            const parsed = JSON.parse(line) as { type?: string; id?: string; success?: boolean; error?: string };
            if (parsed.type === "response" && parsed.id === "startup-1") {
              clearTimeout(timer);
              rl.close();
              resolve(parsed);
            }
          } catch {
            // ignore non-JSON lines
          }
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`pi exited early (${String(code)}); stderr=${stderr}`));
        });
        child.stdin.write(`${JSON.stringify({ id: "startup-1", type: "get_state" })}\n`);
      });

      assert.equal(response.success, true, `unexpected response: ${JSON.stringify(response)}; stderr=${stderr}`);
      assert.equal(stderr.trim(), "", `unexpected startup stderr: ${stderr}`);
    } finally {
      child.stdin.end();
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 3_000);
        child.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  });
});
