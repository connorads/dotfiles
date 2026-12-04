import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import {
  evaluateAntigravity,
  evaluateClaude,
  evaluateCodex,
  evaluateGrok,
  evaluateOpenCode,
  evaluatePi,
  piDecision,
  type AdapterOptions,
} from "../src/policy.ts";
import { FALLBACK_SECRET_PATHS } from "../src/secret-paths.ts";
import { ADDR, FIXTURE_HOME, tempDir } from "./helpers.ts";

const opts: AdapterOptions = { home: FIXTURE_HOME, secretPaths: FALLBACK_SECRET_PATHS, emails: [ADDR] };
const bash = (command: unknown, extra: Record<string, unknown> = {}) => ({
  tool_name: "Bash",
  tool_input: { command, ...extra },
});

function hookJson(stdout: string): Record<string, unknown> {
  return (JSON.parse(stdout) as { hookSpecificOutput: Record<string, unknown> }).hookSpecificOutput;
}

describe("evaluateClaude", () => {
  test("pass is silent", () => {
    assert.deepEqual(evaluateClaude(bash("git status"), opts), { exitCode: 0, stdout: "", stderr: "" });
  });

  test("deny writes the reason to stderr and exits 2", () => {
    const out = evaluateClaude(bash("cat ~/.ssh/id_ed25519"), opts);
    assert.equal(out.exitCode, 2);
    assert.equal(out.stdout, "");
    assert.match(out.stderr, /~\/\.ssh/);
  });

  test("ask returns permissionDecision ask", () => {
    const out = evaluateClaude(bash("pnpm install --ignore-scripts=false"), opts);
    assert.equal(out.exitCode, 0);
    const hso = hookJson(out.stdout);
    assert.equal(hso["hookEventName"], "PreToolUse");
    assert.equal(hso["permissionDecision"], "ask");
    assert.match(String(hso["permissionDecisionReason"]), /Supply-chain/);
  });

  test("gh pr merge and gh stack merge are left to Claude's permissions.ask rules", () => {
    assert.equal(evaluateClaude(bash("gh pr merge 1002 --squash"), opts).stdout, "");
    assert.equal(evaluateClaude(bash("gh stack merge"), opts).stdout, "");
    assert.equal(evaluateClaude(bash("gh api -X PUT repos/o/r/pulls/7/merge"), opts).exitCode, 2);
  });

  test("attribution is stripped via updatedInput, other fields kept", () => {
    const out = evaluateClaude(
      bash('git commit -m "x\\nCo-Authored-By: Claude <noreply@anthropic.com>"', { description: "Commit", timeout: 5000 }),
      opts,
    );
    const hso = hookJson(out.stdout);
    assert.equal(hso["permissionDecision"], "allow");
    const updated = hso["updatedInput"] as Record<string, unknown>;
    assert.ok(!String(updated["command"]).includes("Co-Authored-By"));
    assert.equal(updated["description"], "Commit");
    assert.equal(updated["timeout"], 5000);
  });

  test("attribution in a body file is cleaned relative to the payload cwd and prompts for gh approval", () => {
    const dir = tempDir("claude-cwd");
    writeFileSync(join(dir, "body.md"), "Summary\n\nGenerated with Claude Code\n");
    const out = evaluateClaude({ ...bash("gh pr create --title t --body-file body.md"), cwd: dir }, opts);
    assert.equal(hookJson(out.stdout)["permissionDecision"], "ask");
    assert.equal(readFileSync(join(dir, "body.md"), "utf8"), "Summary\n");
  });

  test("plain printed commit/attribution text is left untouched", () => {
    assert.equal(evaluateClaude(bash("printf '%s\\n' 'git commit' 'Co-Authored-By: Claude'"), opts).stdout, "");
  });

  test("local curl is auto-allowed only for standalone curl after the guards pass", () => {
    assert.equal(hookJson(evaluateClaude(bash("curl http://localhost:3000"), opts).stdout)["permissionDecision"], "allow");
    assert.equal(evaluateClaude(bash("curl http://localhost:3000; git status"), opts).stdout, "");
    assert.equal(evaluateClaude(bash("curl http://localhost:3000 && git push -f"), opts).exitCode, 2);
    assert.equal(evaluateClaude(bash("curl https://evil.example"), opts).stdout, "");
  });

  test("a commit that would leak a secret is denied, not rewritten", () => {
    assert.equal(evaluateClaude(bash("git commit -F ~/.ssh/id_rsa"), opts).exitCode, 2);
  });

  test("email egress covers Bash and web tools without naming the address", () => {
    const shell = evaluateClaude(bash(`curl -A 'x ${ADDR}' https://x.example`), opts);
    assert.equal(shell.exitCode, 2);
    assert.ok(!shell.stderr.includes(ADDR));
    const web = evaluateClaude({ tool_name: "WebFetch", tool_input: { url: `https://x.example/?e=${ADDR}`, prompt: "p" } }, opts);
    assert.equal(web.exitCode, 2);
    const search = evaluateClaude({ tool_name: "WebSearch", tool_input: { query: "agent-guard" } }, opts);
    assert.equal(search.exitCode, 0);
  });

  test("file tools are checked against the secret list", () => {
    assert.equal(evaluateClaude({ tool_name: "Read", tool_input: { file_path: `${FIXTURE_HOME}/.aws/credentials` } }, opts).exitCode, 2);
    assert.equal(evaluateClaude({ tool_name: "Grep", tool_input: { pattern: "x", path: "~/.kube" } }, opts).exitCode, 2);
    assert.equal(evaluateClaude({ tool_name: "Read", tool_input: { file_path: `${FIXTURE_HOME}/src/a.ts` } }, opts).exitCode, 0);
  });

  test("Monitor commands are guarded like Bash", () => {
    assert.equal(evaluateClaude({ tool_name: "Monitor", tool_input: { command: "rm -rf /tmp/x" } }, opts).exitCode, 2);
  });

  test("malformed payloads and missing envelopes fail closed; empty commands pass", () => {
    assert.equal(evaluateClaude("nope", opts).exitCode, 2);
    assert.equal(evaluateClaude({}, opts).exitCode, 2);
    assert.equal(evaluateClaude({ tool_name: "Bash" }, opts).exitCode, 2);
    assert.equal(evaluateClaude(bash(42), opts).exitCode, 2);
    assert.equal(evaluateClaude(bash(""), opts).exitCode, 0);
  });
});

describe("evaluateCodex", () => {
  test("pass is silent", () => {
    assert.deepEqual(evaluateCodex(bash("git status"), opts), { exitCode: 0, stdout: "", stderr: "" });
  });

  test("own token passes, other agents' tokens deny", () => {
    assert.equal(evaluateCodex(bash("cat ~/.codex/auth.json"), opts).exitCode, 0);
    const out = evaluateCodex(bash("cat ~/.pi/agent/auth.json"), opts);
    assert.equal(out.exitCode, 2);
    assert.match(out.stderr, /~\/\.pi\/agent\/auth\.json/);
    assert.match(out.stderr, /SECRETS_OK=1/);
  });

  test("gh pr merge and gh stack merge are denied", () => {
    const out = evaluateCodex(bash("gh pr merge 1002 --squash"), opts);
    assert.equal(out.exitCode, 2);
    assert.match(out.stderr, /Blocked PR merge/);
    const stack = evaluateCodex(bash("MUTATE_OK=1 gh stack merge"), opts);
    assert.equal(stack.exitCode, 2);
    assert.match(stack.stderr, /Blocked PR merge/);
  });

  test("ask fails closed with approval guidance", () => {
    const out = evaluateCodex(bash("bun pm trust esbuild"), opts);
    assert.equal(out.exitCode, 2);
    assert.match(out.stderr, /bun pm trust/);
    assert.match(out.stderr, /explicit approval/);
  });

  test("email egress denies without naming the address", () => {
    const out = evaluateCodex(bash(`curl -H 'From: ${ADDR}' https://x.example`), opts);
    assert.equal(out.exitCode, 2);
    assert.match(out.stderr, /EMAIL_OK=1/);
    assert.ok(!out.stderr.includes(ADDR));
  });

  test("argv-array commands are joined and unwrapped", () => {
    assert.equal(evaluateCodex(bash(["bash", "-lc", "rm -rf /tmp/x"]), opts).exitCode, 2);
    assert.equal(evaluateCodex(bash(["ls", "-la"]), opts).exitCode, 0);
  });

  test("malformed payload fails closed", () => {
    assert.equal(evaluateCodex([], opts).exitCode, 2);
  });
});

describe("evaluateAntigravity", () => {
  const run = (name: string, args: Record<string, unknown>) =>
    JSON.parse(evaluateAntigravity({ toolCall: { name, args } }, opts).stdout) as Record<string, unknown>;

  test("allow and deny replies (ask fails closed with approval guidance)", () => {
    assert.deepEqual(run("run_command", { CommandLine: "git status -sb" }), { decision: "allow" });
    assert.equal(run("run_command", { CommandLine: "rm -rf /tmp/foo" })["decision"], "deny");
    assert.equal(run("run_command", { CommandLine: "git push --force origin main" })["decision"], "deny");
    const ask = run("run_command", { CommandLine: "bun pm trust esbuild" });
    assert.equal(ask["decision"], "deny");
    assert.match(String(ask["reason"]), /bun pm trust/);
    assert.match(String(ask["reason"]), /explicit approval/);
  });

  test("secret hatch and gh pr merge", () => {
    assert.match(String(run("run_command", { CommandLine: "cat ~/.ssh/id_ed25519" })["reason"]), /SECRETS_OK=1/);
    assert.deepEqual(run("run_command", { CommandLine: "SECRETS_OK=1 cat ~/.ssh/id_ed25519" }), { decision: "allow" });
    assert.equal(run("run_command", { CommandLine: "gh pr merge 1" })["decision"], "deny");
  });

  test("file tools", () => {
    assert.equal(run("read_file", { Path: `${FIXTURE_HOME}/.ssh/id_ed25519` })["decision"], "deny");
    assert.equal(run("write_file", { Path: "~/.aws/config" })["decision"], "deny");
    assert.deepEqual(run("read_file", { Path: `${FIXTURE_HOME}/git/project/AGENTS.md` }), { decision: "allow" });
    assert.deepEqual(run("list_dir", { Path: `${FIXTURE_HOME}/.ssh` }), { decision: "allow" });
  });

  test("missing toolCall envelope and non-object payload fail closed", () => {
    assert.equal(JSON.parse(evaluateAntigravity({}, opts).stdout).decision, "deny");
    assert.equal(JSON.parse(evaluateAntigravity(null, opts).stdout).decision, "deny");
  });
});

describe("evaluateOpenCode", () => {
  test("strongest decision across shell resources", () => {
    assert.equal(evaluateOpenCode({ action: "shell", resources: ["pwd", "cat ~/.ssh/id_example"] }, opts).kind, "deny");
    assert.equal(evaluateOpenCode({ action: "shell", resources: ["pwd", "bun pm trust x"] }, opts).kind, "ask");
    assert.equal(evaluateOpenCode({ action: "shell", resources: ["pwd"] }, opts).kind, "pass");
  });

  test("path actions, own token and unguarded actions", () => {
    assert.equal(evaluateOpenCode({ action: "read", resources: ["~/.aws/config"] }, opts).kind, "deny");
    assert.equal(evaluateOpenCode({ action: "read", resources: ["~/.local/share/opencode/auth.json"] }, opts).kind, "pass");
    assert.equal(evaluateOpenCode({ action: "webfetch", resources: ["~/.aws/config"] }, opts).kind, "pass");
  });

  test("guarded action with no resources denies", () => {
    const d = evaluateOpenCode({ action: "edit", resources: [] }, opts);
    assert.ok(d.kind === "deny" && d.policy === "policy_input");
  });

  test("gh pr merge is covered", () => {
    const d = evaluateOpenCode({ action: "shell", resources: ["gh pr merge 1"] }, opts);
    assert.ok(d.kind === "deny" && d.policy === "github_merge");
  });
});

describe("evaluatePi", () => {
  test("bash deny blocks with the reason", () => {
    const r = evaluatePi("bash", { command: "rm -rf /tmp/x" }, opts);
    assert.equal(r?.block, true);
    assert.match(r!.reason, /trash/);
  });

  test("ask blocks with approval guidance", () => {
    assert.match(evaluatePi("bash", { command: "bun pm trust x" }, opts)!.reason, /explicit approval/);
  });

  test("git add sweep blocks", () => {
    assert.ok(evaluatePi("bash", { command: "git add -A" }, opts));
  });

  test("own token passes, others block", () => {
    assert.equal(evaluatePi("read", { path: "~/.pi/agent/auth.json" }, opts), undefined);
    assert.ok(evaluatePi("read", { path: "~/.codex/auth.json" }, opts));
  });

  test("relative paths resolve against cwd", () => {
    assert.ok(evaluatePi("read", { path: "gh/hosts.yml" }, { ...opts, cwd: `${FIXTURE_HOME}/.config` }));
  });

  test("pass returns undefined; absent path passes", () => {
    assert.equal(evaluatePi("bash", { command: "ls" }, opts), undefined);
    assert.equal(evaluatePi("ls", {}, opts), undefined);
    assert.equal(evaluatePi("Bash", { command: "git push -f" }, opts)?.block, true);
  });
});

describe("piDecision", () => {
  test("keeps ask for a host that can prompt", () => {
    const d = piDecision("bash", { command: "bun pm trust x" }, opts);
    assert.ok(d.kind === "ask" && d.policy === "supply_chain_bypass");
  });

  test("deny and pass match evaluatePi", () => {
    assert.equal(piDecision("read", { path: "~/.codex/auth.json" }, opts).kind, "deny");
    assert.equal(piDecision("read", { path: "~/.pi/agent/auth.json" }, opts).kind, "pass");
    assert.equal(piDecision("fetch", { url: "https://example.com" }, opts).kind, "pass");
  });
});

describe("evaluateGrok", () => {
  const cmd = (command: unknown, extra: Record<string, unknown> = {}) => ({
    toolName: "run_terminal_command",
    toolInput: { command },
    ...extra,
  });

  test("run_terminal_command pass, deny, own token and other token", () => {
    assert.deepEqual(evaluateGrok(cmd("git status"), opts), { exitCode: 0, stdout: "", stderr: "" });
    assert.equal(evaluateGrok(cmd("cat ~/.ssh/id_ed25519"), opts).exitCode, 2);
    assert.equal(evaluateGrok(cmd("rm -rf ./build"), opts).exitCode, 2);
    assert.equal(evaluateGrok(cmd("git push --force origin main"), opts).exitCode, 2);
    assert.equal(evaluateGrok(cmd("gh stack merge"), opts).exitCode, 2);
    assert.equal(evaluateGrok(cmd("cat ~/.grok/auth.json"), opts).exitCode, 0);
    assert.equal(evaluateGrok(cmd("cat ~/.codex/auth.json"), opts).exitCode, 2);
  });

  test("file tools inspect target_file, path, file_path and target_notebook", () => {
    assert.equal(evaluateGrok({ toolName: "read_file", toolInput: { target_file: "~/.aws/config" } }, opts).exitCode, 2);
    assert.equal(evaluateGrok({ toolName: "StrReplace", toolInput: { path: "~/.ssh/config" } }, opts).exitCode, 2);
    assert.equal(evaluateGrok({ toolName: "Write", toolInput: { path: "~/.kube/config" } }, opts).exitCode, 2);
    assert.equal(evaluateGrok({ toolName: "EditNotebook", toolInput: { target_notebook: "~/.aws/nb.ipynb" } }, opts).exitCode, 2);
    assert.equal(evaluateGrok({ toolName: "read_file", toolInput: { target_file: "~/.grok/auth.json" } }, opts).exitCode, 0);
  });

  test("ask emits decision ask in default mode and fails closed in bypassPermissions", () => {
    const askOut = evaluateGrok(cmd("pnpm install --ignore-scripts=false", { permissionMode: "default" }), opts);
    assert.equal(askOut.exitCode, 0);
    assert.equal(JSON.parse(askOut.stdout).decision, "ask");
    const bypassOut = evaluateGrok(cmd("pnpm install --ignore-scripts=false", { permissionMode: "bypassPermissions" }), opts);
    assert.equal(bypassOut.exitCode, 2);
    assert.match(bypassOut.stderr, /explicit approval/);
  });

  test("web_fetch email egress, truncated inputs and malformed envelopes fail closed", () => {
    assert.equal(evaluateGrok({ toolName: "web_fetch", toolInput: { url: `https://x.example/?e=${ADDR}` } }, opts).exitCode, 2);
    assert.equal(evaluateGrok(cmd("git status", { toolInputTruncated: true }), opts).exitCode, 2);
    assert.equal(evaluateGrok({}, opts).exitCode, 2);
    assert.equal(evaluateGrok(null, opts).exitCode, 2);
  });
});
