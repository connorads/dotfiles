// Codex prompt handoff.
//
// Codex hooks cannot ask, but Codex execpolicy rules can: a `prefix_rule` with
// `decision = "prompt"` makes Codex ask the user before it runs a command
// whose leading words match. When agent-guard would ask, the command is a
// plain one that a rule below matches, and the live ask.rules file matches
// this table, the Codex adapter stays silent and the rule prompts. Any other
// ask denies.
//
// `renderCodexAskRules()` writes ~/.codex/rules/ask.rules; both a unit test
// and the secret-path-parity hook keep the file in step with this table.

import { readFileSync } from "node:fs";
import { join } from "node:path";

const TIER_3 = "agent-guard: only the user can approve this. Approve only if they asked for it in this conversation.";
const TIER_2 = "agent-guard: this discards uncommitted or stashed work. Approve only if losing it is intended.";

export const CODEX_PROMPT_PREFIXES: ReadonlyArray<readonly [readonly string[], string]> = [
  [["gh", "pr", "merge"], TIER_3],
  [["gh", "stack", "merge"], TIER_3],
  [["gh", "repo", "edit"], TIER_3],
  [["cloudflared", "tunnel", "--url"], TIER_3],
  [["bun", "pm", "trust"], TIER_3],
  [["git", "reset", "--hard"], TIER_2],
  [["git", "reset", "--merge"], TIER_2],
  [["git", "stash", "drop"], TIER_2],
  [["git", "stash", "clear"], TIER_2],
  [["git", "checkout", "--", "."], TIER_2],
  [["git", "checkout", "-f"], TIER_2],
  [["git", "restore", "."], TIER_2],
];

/** True when a rule in ask.rules matches these words, so Codex itself prompts. */
export function matchesCodexPromptPrefix(argv: readonly string[]): boolean {
  return CODEX_PROMPT_PREFIXES.some(([pattern]) => pattern.every((word, i) => argv[i] === word));
}

export function codexAskRulesPath(
  home: string,
  env: Readonly<Record<string, string | undefined>> = {},
): string {
  const codexHome = env["CODEX_HOME"]?.trim();
  return join(codexHome || join(home, ".codex"), "rules/ask.rules");
}

/** True when the live ask.rules on disk matches the rendered table. */
export function hasCurrentCodexAskRules(
  home: string,
  env: Readonly<Record<string, string | undefined>> = {},
): boolean {
  try {
    return readFileSync(codexAskRulesPath(home, env), "utf8") === renderCodexAskRules();
  } catch {
    return false;
  }
}

export function renderCodexAskRules(): string {
  const rules = CODEX_PROMPT_PREFIXES.map(([pattern, justification]) =>
    [
      "prefix_rule(",
      `    pattern = [${pattern.map((word) => JSON.stringify(word)).join(", ")}],`,
      '    decision = "prompt",',
      `    justification = ${JSON.stringify(justification)},`,
      ")",
    ].join("\n"),
  );
  return [
    "# Generated from ~/src/agent-guard/src/codex-rules.ts by renderCodexAskRules(); edit the table there.",
    "",
    rules.join("\n\n"),
    "",
  ].join("\n");
}
