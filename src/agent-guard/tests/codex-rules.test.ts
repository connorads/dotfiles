import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import { CODEX_PROMPT_PREFIXES, matchesCodexPromptPrefix, renderCodexAskRules } from "../src/codex-rules.ts";
import { parseCommand } from "../src/shell.ts";
import { PACKAGE_ROOT } from "./helpers.ts";

const TRACKED = join(PACKAGE_ROOT, "../../.codex/rules/ask.rules");
const words = (command: string): readonly string[] => parseCommand(command).segments[0]!.words;

// Commands on both sides of every prefix: Codex and agent-guard must agree on each.
const PROMPTED = [
  ...CODEX_PROMPT_PREFIXES.map(([pattern]) => pattern.join(" ")),
  "gh pr merge 12 --squash",
  "cloudflared tunnel --url http://localhost:3000",
  "git reset --hard HEAD~1",
  "git checkout -f main",
];
const UNPROMPTED = [
  "gh pr view 12",
  "gh -R o/r pr merge 12",
  "cloudflared tunnel list",
  "git reset --soft HEAD~1",
  "git clean -n",
  "git clean -f -n",
  "git clean -fd -n",
  "git clean -df",
  "git checkout -- src/a.ts",
  "git stash pop",
  "git restore src/a.ts",
  "bun pm ls",
];

describe("codex prompt prefixes", () => {
  test("match only the listed leading words", () => {
    for (const command of PROMPTED) assert.ok(matchesCodexPromptPrefix(words(command)), command);
    for (const command of UNPROMPTED) assert.ok(!matchesCodexPromptPrefix(words(command)), command);
  });

  test("the tracked ask.rules is the rendered table", () => {
    assert.equal(readFileSync(TRACKED, "utf8"), renderCodexAskRules());
  });

  const codex = spawnSync("codex", ["--version"], { encoding: "utf8" });
  test("codex execpolicy agrees with matchesCodexPromptPrefix", { skip: codex.status !== 0 }, () => {
    for (const command of [...PROMPTED, ...UNPROMPTED]) {
      const r = spawnSync("codex", ["execpolicy", "check", "--rules", TRACKED, ...words(command)], { encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      const decision = (JSON.parse(r.stdout) as { decision?: string }).decision;
      assert.equal(decision === "prompt", matchesCodexPromptPrefix(words(command)), command);
    }
  });
});
