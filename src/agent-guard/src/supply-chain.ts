// Package-manager policies.
//
// prefer_pnpm (deny): AGENTS.md says never npm/npx. Dependency-mutating npm
// verbs and npx are denied with the pnpm equivalent, so the agent retries.
// An `NPM_OK=1` prefix is the deliberate opt-out for npm-locked projects.
// Read-only and script verbs (run, test, ls, view, ...) pass.
//
// supply_chain_bypass (ask): every package manager carries a 4-day age-gate
// and blocks install scripts. Flags that re-enable scripts or zero the gate
// ask for confirmation, so a documented one-off still works. Only segments
// whose command is a package manager are inspected, so `echo` and commit
// messages that mention a flag pass.

import { commandName } from "./shell.ts";
import { isBypassed } from "./secret-paths.ts";
import type { Ask, Deny } from "./policy.ts";

export const NPM_BYPASS_VAR = "NPM_OK";

const NUDGE_NPM_VERBS: ReadonlyMap<string, string> = new Map([
  ["install", "pnpm install"],
  ["i", "pnpm add"],
  ["add", "pnpm add"],
  ["ci", "pnpm install --frozen-lockfile"],
  ["update", "pnpm update"],
  ["up", "pnpm update"],
  ["exec", "pnpm exec / pnpm dlx"],
  ["dedupe", "pnpm dedupe"],
]);

const PNPM_TAIL =
  ". If this project is genuinely npm-locked (no pnpm lockfile), re-run the command with an "
  + `\`${NPM_BYPASS_VAR}=1\` prefix to bypass.`;

export function checkPreferPnpm(argv: readonly string[], env: ReadonlyMap<string, string>): Deny | undefined {
  const name = commandName(argv[0]);
  if (name !== "npm" && name !== "npx") return undefined;
  if (isBypassed(env, NPM_BYPASS_VAR)) return undefined;
  let reason: string | undefined;
  if (name === "npx") reason = "Prefer `pnpm dlx` over npx (AGENTS.md)";
  else {
    const verb = argv.slice(1).find((arg) => !arg.startsWith("-"));
    const pnpm = verb === undefined ? undefined : NUDGE_NPM_VERBS.get(verb);
    if (pnpm) reason = `Prefer pnpm over npm (AGENTS.md): use \`${pnpm}\``;
  }
  return reason ? { kind: "deny", policy: "prefer_pnpm", reason: reason + PNPM_TAIL, bypass: NPM_BYPASS_VAR } : undefined;
}

const PACKAGE_TOOLS: ReadonlySet<string> = new Set([
  "npm", "pnpm", "bun", "bunx", "yarn", "npx", "deno", "mise", "uv", "pip", "pip3", "corepack",
]);

const AGE_FLAGS: ReadonlySet<string> = new Set([
  "--min-release-age",
  "--minimum-release-age",
  "--minimumreleaseage",
  "--minimum-dependency-age",
  "--before",
]);

const ZERO_RE = /^0[a-z]*$/i;
const ENV_IGNORE_SCRIPTS_RE = /^[A-Za-z0-9_]*ignore_scripts=false$/i;
const ENV_AGE_RE = /^[A-Za-z0-9_]*(?:min_release_age|minimum_release_age|minimum_dependency_age)=0[a-z]*$/i;

function ask(detail: string): Ask {
  return {
    kind: "ask",
    policy: "supply_chain_bypass",
    tier: 3,
    reason: `This command ${detail}. Supply-chain protections are deliberate (AGENTS.md). Confirm only if this bypass is intended.`,
  };
}

function flagValue(argv: readonly string[], i: number): string | undefined {
  const arg = argv[i]!;
  const eq = arg.indexOf("=");
  return eq === -1 ? argv[i + 1] : arg.slice(eq + 1);
}

/** `words` is every word of the segment; env-style overrides count anywhere in it. */
export function checkSupplyChain(argv: readonly string[], words: readonly string[]): Ask | undefined {
  for (const word of words) {
    if (ENV_IGNORE_SCRIPTS_RE.test(word)) return ask("re-enables install scripts via env (ignore_scripts=false)");
    if (ENV_AGE_RE.test(word)) return ask("zeroes the package age-gate via env");
  }
  const tool = commandName(argv[0]);
  if (!PACKAGE_TOOLS.has(tool)) return undefined;
  if (tool === "bun" && argv[1] === "pm" && argv[2] === "trust") {
    return ask("trusts a package to run lifecycle scripts (bun pm trust)");
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const eq = arg.indexOf("=");
    const name = (eq === -1 ? arg : arg.slice(0, eq)).toLowerCase();
    if (name === "--ignore-scripts" && (flagValue(argv, i) ?? "").toLowerCase() === "false") {
      return ask("re-enables install scripts (--ignore-scripts=false)");
    }
    if (name === "--no-ignore-scripts") return ask("re-enables install scripts (--no-ignore-scripts)");
    if (AGE_FLAGS.has(name)) {
      const value = flagValue(argv, i);
      if (value !== undefined && ZERO_RE.test(value)) {
        return ask("zeroes the package age-gate (e.g. --min-release-age=0 / --before 0d)");
      }
    }
    if (tool === "deno" && name === "--allow-scripts") {
      return ask("enables npm lifecycle scripts in Deno (--allow-scripts)");
    }
  }
  return undefined;
}

const RAW_SUPPLY_RES: ReadonlyArray<readonly [RegExp, string]> = [
  [/--ignore-scripts=false\b/i, "re-enables install scripts (--ignore-scripts=false)"],
  [/--no-ignore-scripts\b/i, "re-enables install scripts (--no-ignore-scripts)"],
  [/--(?:min(?:imum)?-release-age|minimumreleaseage|minimum-dependency-age)=0[a-z]*\b/i, "zeroes the package age-gate"],
];

/** Raw-text scan for commands the lexer could not close: unambiguous `=`-glued forms only. */
export function scanRawSupplyChain(command: string): Ask | undefined {
  for (const [pattern, detail] of RAW_SUPPLY_RES) if (pattern.test(command)) return ask(detail);
  return undefined;
}
