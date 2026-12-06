import assert from "node:assert/strict";
import { homedir } from "node:os";
import { test } from "node:test";

import { guardToolCall, type GuardContext } from "./guard.ts";

const HOME = homedir();

function context(hasUI: boolean, confirm: () => Promise<boolean> = async () => true): GuardContext & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    cwd: HOME,
    hasUI,
    prompts,
    ui: {
      confirm: async (title: string) => {
        prompts.push(title);
        return confirm();
      },
    },
  };
}

const bash = (command: string, ctx: GuardContext = context(false)) => guardToolCall("bash", { command }, ctx);

test("ordinary commands and unknown tools pass", async () => {
  assert.equal(await bash("git status"), undefined);
  assert.equal(await guardToolCall("fetch", { url: "https://example.com" }, context(false)), undefined);
  assert.equal(await guardToolCall("grep", { pattern: "foo" }, context(false)), undefined);
});

test("denials block with the core's reason and never prompt", async () => {
  const ctx = context(true);
  assert.equal((await bash("rm -rf build", ctx))?.block, true);
  assert.equal((await bash("git add -A", ctx))?.block, true);
  assert.equal((await guardToolCall("read", { path: `${HOME}/.aws/credentials` }, ctx))?.block, true);
  assert.deepEqual(ctx.prompts, []);
});

test("pi reads its own token, never another agent's", async () => {
  assert.equal(await guardToolCall("read", { path: "~/.pi/agent/auth.json" }, context(false)), undefined);
  assert.equal((await guardToolCall("read", { path: "~/.codex/auth.json" }, context(false)))?.block, true);
});

test("ask prompts when a UI is attached and runs the call on approval", async () => {
  const ctx = context(true, async () => true);
  assert.equal(await bash("pnpm install --ignore-scripts=false", ctx), undefined);
  assert.deepEqual(ctx.prompts, ["agent-guard: supply_chain_bypass"]);
});

test("a shell secret path asks, and an env prefix does not bypass it", async () => {
  const ctx = context(true);
  assert.equal(await bash("SECRETS_OK=1 cat ~/.ssh/id_example", ctx), undefined);
  assert.deepEqual(ctx.prompts, ["agent-guard: secret_path"]);
});

test("a chained ask blocks without prompting, so a prompt shows exactly what runs", async () => {
  const ctx = context(true);
  const result = await bash("pwd && bun pm trust left-pad", ctx);
  assert.equal(result?.block, true);
  assert.match(result.reason, /run alone/);
  assert.deepEqual(ctx.prompts, []);
});

test("ask blocks when the user declines the prompt", async () => {
  const result = await bash("bun pm trust left-pad", context(true, async () => false));
  assert.equal(result?.block, true);
  assert.match(result.reason, /declined/);
});

test("ask blocks when the prompt fails", async () => {
  const result = await bash("bun pm trust left-pad", context(true, async () => { throw new Error("dialog closed"); }));
  assert.equal(result?.block, true);
});

test("ask fails closed without a UI and names the approval route", async () => {
  const ctx = context(false);
  const result = await bash("bun pm trust left-pad", ctx);
  assert.equal(result?.block, true);
  assert.match(result.reason, /explicit approval/);
  assert.deepEqual(ctx.prompts, []);
});

test("ask fails closed on hidden BB workflow threads even when hasUI is true", async () => {
  const base = context(true, async () => true);
  const ctx: GuardContext = { ...base, hidden: true };
  const result = await bash("bun pm trust left-pad", ctx);
  assert.equal(result?.block, true);
  assert.match(result.reason, /explicit approval/);
  assert.deepEqual(base.prompts, []);
});
