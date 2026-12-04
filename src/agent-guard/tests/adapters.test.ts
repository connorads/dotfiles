import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import { renderCodexAskRules } from "../src/codex-rules.ts";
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

// An empty env and fixed probes keep the host's real BB session and process tree out of these tests.
const opts: AdapterOptions = {
  home: FIXTURE_HOME,
  secretPaths: FALLBACK_SECRET_PATHS,
  emails: [ADDR],
  env: {},
  claudeFullAccessApprovals: () => assert.fail("probe runs only for an ask in BB bypassPermissions"),
  antigravityPromptable: () => false,
};
const BB_ENV = { BB_THREAD_ID: "thr_example" };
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
    const out = evaluateClaude(bash("rm -rf /tmp/x"), opts);
    assert.equal(out.exitCode, 2);
    assert.equal(out.stdout, "");
    assert.match(out.stderr, /trash/);
  });

  test("ask returns permissionDecision ask", () => {
    const out = evaluateClaude(bash("pnpm install --ignore-scripts=false"), opts);
    assert.equal(out.exitCode, 0);
    const hso = hookJson(out.stdout);
    assert.equal(hso["hookEventName"], "PreToolUse");
    assert.equal(hso["permissionDecision"], "ask");
    assert.match(String(hso["permissionDecisionReason"]), /Supply-chain/);
  });

  test("gh pr merge and gh stack merge ask when run alone, and deny when chained or wrapped", () => {
    for (const command of ["gh pr merge 1002 --squash", "gh stack merge", "gh -R o/r pr merge 7"]) {
      assert.equal(hookJson(evaluateClaude(bash(command), opts).stdout)["permissionDecision"], "ask", command);
    }
    for (const command of [
      "sh -c 'gh pr merge 1'",
      "gh pr view 1 && gh pr merge 1",
      "gh pr merge $(cat n)",
      "gh pr merge 1 > log",
      "xargs -a prs.txt gh pr merge",
    ]) {
      const out = evaluateClaude(bash(command), opts);
      assert.equal(out.exitCode, 2, command);
      assert.match(out.stderr, /run alone/, command);
    }
    assert.equal(evaluateClaude(bash("gh api -X PUT repos/o/r/pulls/7/merge"), opts).exitCode, 2);
  });

  test("shell secret access asks; SECRETS_OK changes nothing", () => {
    for (const command of ["cat ~/.ssh/known_hosts", "SECRETS_OK=1 cat ~/.ssh/known_hosts"]) {
      assert.equal(hookJson(evaluateClaude(bash(command), opts).stdout)["permissionDecision"], "ask", command);
    }
  });

  test("bypassPermissions under BB asks only when BB routes approvals to the user", () => {
    const merge = { ...bash("gh pr merge 1"), permission_mode: "bypassPermissions" };
    const routed = { ...opts, env: BB_ENV, claudeFullAccessApprovals: () => true };
    assert.equal(hookJson(evaluateClaude(merge, routed).stdout)["permissionDecision"], "ask");
    const unrouted = evaluateClaude(merge, { ...opts, env: BB_ENV, claudeFullAccessApprovals: () => false });
    assert.equal(unrouted.exitCode, 2);
    assert.match(unrouted.stderr, /explicit approval/);
    assert.equal(hookJson(evaluateClaude(merge, opts).stdout)["permissionDecision"], "ask");
    assert.equal(evaluateClaude({ ...bash("git status"), permission_mode: "bypassPermissions" }, { ...opts, env: BB_ENV }).stdout, "");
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

  test("a commit that would leak a secret asks, and is not rewritten", () => {
    const hso = hookJson(evaluateClaude(bash("git commit -F ~/.ssh/id_rsa"), opts).stdout);
    assert.equal(hso["permissionDecision"], "ask");
    assert.equal(hso["updatedInput"], undefined);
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
  const codexHomeWithRules = (content: string): AdapterOptions => {
    const dir = tempDir("codex-rules");
    mkdirSync(join(dir, ".codex/rules"), { recursive: true });
    writeFileSync(join(dir, ".codex/rules/ask.rules"), content);
    return { ...opts, home: dir };
  };
  const liveCodex = codexHomeWithRules(renderCodexAskRules());

  test("pass is silent", () => {
    assert.deepEqual(evaluateCodex(bash("git status"), liveCodex), { exitCode: 0, stdout: "", stderr: "" });
    assert.deepEqual(evaluateCodex(bash("cloudflared tunnel list"), liveCodex), { exitCode: 0, stdout: "", stderr: "" });
    assert.deepEqual(evaluateCodex(bash("git clean -f -n"), liveCodex), { exitCode: 0, stdout: "", stderr: "" });
  });

  const SILENT = { exitCode: 0, stdout: "", stderr: "" };

  test("own token passes; another agent's token is an ask Codex has no prompt rule for", () => {
    assert.equal(evaluateCodex(bash("cat ~/.codex/auth.json"), liveCodex).exitCode, 0);
    const out = evaluateCodex(bash("cat ~/.pi/agent/auth.json"), liveCodex);
    assert.equal(out.exitCode, 2);
    assert.match(out.stderr, /~\/\.pi\/agent\/auth\.json/);
    assert.match(out.stderr, /ask\.rules/);
  });

  test("standalone Codex hands a plain prefixed ask to live ask.rules", () => {
    for (const command of [
      "gh pr merge 1002 --squash",
      "gh stack merge",
      "cloudflared tunnel --url http://localhost:3000",
      "bun pm trust esbuild",
      "git reset --hard HEAD~1",
    ]) {
      assert.deepEqual(evaluateCodex(bash(command), liveCodex), SILENT, command);
    }
    for (const command of ["MUTATE_OK=1 gh stack merge", "gh -R o/r pr merge 7", "git clean -df", "gh pr merge $PR"]) {
      const out = evaluateCodex(bash(command), liveCodex);
      assert.equal(out.exitCode, 2, command);
      assert.match(out.stderr, /ask\.rules/, command);
    }
    const chained = evaluateCodex(bash("git status && git reset --hard"), liveCodex);
    assert.equal(chained.exitCode, 2);
    assert.match(chained.stderr, /run alone/);
  });

  test("absent or stale ask.rules fails closed instead of deferring", () => {
    const stale = codexHomeWithRules("# stale\n");
    for (const target of [opts, stale]) {
      for (const command of ["gh pr merge 1002 --squash", "git reset --hard HEAD~1"]) {
        const out = evaluateCodex(bash(command), target);
        assert.equal(out.exitCode, 2, command);
        assert.match(out.stderr, /ask\.rules/, command);
      }
    }
  });

  test("inside BB the reviewer may approve tier 2 only", () => {
    const bb = { ...liveCodex, env: { BB_SERVER_URL: "http://127.0.0.1:1" } };
    assert.deepEqual(evaluateCodex(bash("git reset --hard"), bb), SILENT);
    for (const command of ["gh pr merge 1", "bun pm trust esbuild"]) {
      const out = evaluateCodex(bash(command), bb);
      assert.equal(out.exitCode, 2, command);
      assert.match(out.stderr, /explicit approval/, command);
    }
  });

  test("bypassPermissions has no approver", () => {
    const out = evaluateCodex({ ...bash("git reset --hard"), permission_mode: "bypassPermissions" }, opts);
    assert.equal(out.exitCode, 2);
    assert.match(out.stderr, /WIPE_OK=1/);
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

  test("allow and deny replies (ask fails closed without an interactive agy)", () => {
    assert.deepEqual(run("run_command", { CommandLine: "git status -sb" }), { decision: "allow" });
    assert.equal(run("run_command", { CommandLine: "rm -rf /tmp/foo" })["decision"], "deny");
    assert.equal(run("run_command", { CommandLine: "git push --force origin main" })["decision"], "deny");
    for (const command of ["bun pm trust esbuild", "cat ~/.ssh/id_ed25519", "SECRETS_OK=1 cat ~/.ssh/id_ed25519", "gh pr merge 1"]) {
      const ask = run("run_command", { CommandLine: command });
      assert.equal(ask["decision"], "deny", command);
      assert.match(String(ask["reason"]), /explicit approval/, command);
    }
  });

  test("an interactive agy gets force_ask for a lone command", () => {
    const promptable = { ...opts, antigravityPromptable: () => true };
    const reply = (command: string) =>
      JSON.parse(evaluateAntigravity({ toolCall: { name: "run_command", args: { CommandLine: command } } }, promptable).stdout) as Record<string, unknown>;
    const ask = reply("gh pr merge 1");
    assert.equal(ask["decision"], "force_ask");
    assert.match(String(ask["reason"]), /Merging a PR/);
    assert.equal(reply("gh pr merge 1; ls")["decision"], "deny");
    assert.deepEqual(reply("ls"), { decision: "allow" });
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
    assert.equal(evaluateOpenCode({ action: "shell", resources: ["pwd", "rm -rf /tmp/x"] }, opts).kind, "deny");
    assert.equal(evaluateOpenCode({ action: "shell", resources: ["pwd", "bun pm trust x"] }, opts).kind, "ask");
    assert.equal(evaluateOpenCode({ action: "shell", resources: ["pwd", "cat ~/.ssh/id_example"] }, opts).kind, "ask");
    assert.equal(evaluateOpenCode({ action: "shell", resources: ["pwd"] }, opts).kind, "pass");
  });

  test("ask needs a lone command and a human approver", () => {
    assert.equal(evaluateOpenCode({ action: "shell", resources: ["bun pm trust x && ls"] }, opts).kind, "deny");
    assert.equal(evaluateOpenCode({ action: "shell", resources: ["xargs -a prs.txt gh pr merge"] }, opts).kind, "deny");
    assert.equal(evaluateOpenCode({ action: "shell", resources: ["bun pm trust x"] }, { ...opts, promptSignal: "none" }).kind, "deny");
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

  test("gh pr merge asks", () => {
    const d = evaluateOpenCode({ action: "shell", resources: ["gh pr merge 1"] }, opts);
    assert.ok(d.kind === "ask" && d.policy === "github_merge");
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
  test("keeps ask for a lone command on a host that can prompt", () => {
    const d = piDecision("bash", { command: "bun pm trust x" }, opts);
    assert.ok(d.kind === "ask" && d.policy === "supply_chain_bypass");
    const chained = piDecision("bash", { command: "ls; bun pm trust x" }, opts);
    assert.ok(chained.kind === "deny" && /run alone/.test(chained.reason));
    const xargs = piDecision("bash", { command: "xargs -a prs.txt gh pr merge" }, opts);
    assert.ok(xargs.kind === "deny" && /run alone/.test(xargs.reason));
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
    assert.equal(JSON.parse(evaluateGrok(cmd("cat ~/.ssh/id_ed25519"), opts).stdout).decision, "ask");
    assert.equal(evaluateGrok(cmd("rm -rf ./build"), opts).exitCode, 2);
    assert.equal(evaluateGrok(cmd("git push --force origin main"), opts).exitCode, 2);
    assert.equal(JSON.parse(evaluateGrok(cmd("gh stack merge"), opts).stdout).decision, "ask");
    assert.equal(evaluateGrok(cmd("gh stack merge && ls"), opts).exitCode, 2);
    assert.equal(evaluateGrok(cmd("cat ~/.grok/auth.json"), opts).exitCode, 0);
    assert.equal(JSON.parse(evaluateGrok(cmd("cat ~/.codex/auth.json"), opts).stdout).decision, "ask");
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
