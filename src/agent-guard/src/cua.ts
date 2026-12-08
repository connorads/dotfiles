// Desktop automation policy (`cua_automation`).
//
// `cua-driver` drives the user's live macOS desktop (launching apps, clicking,
// typing, reading windows). Driving the live GUI requires explicit user consent
// in the current conversation and must never be used to work around a denied
// secret path, missing API or disabled connector.
//
// Read-only introspection (`list-tools`, `describe`, `status`, `doctor`,
// `permissions status`, ...), the embedded guide (`call get_guide`) and
// session cleanup (`call end_session`) pass without a prefix.
// `cua-driver stop` hard-denies with no bypass (AGENTS.md: never stop the
// shared daemon). Any other live GUI action denies unless prefixed with
// `CUA_OK=1`.

import { isBypassed } from "./secret-paths.ts";
import { commandName } from "./shell.ts";
import type { Deny } from "./policy.ts";

export const CUA_BYPASS_VAR = "CUA_OK";

const HELP_OR_VERSION_FLAGS: ReadonlySet<string> = new Set(["--help", "-h", "--version", "-v"]);

const READ_ONLY_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "help",
  "list-tools",
  "describe",
  "status",
  "doctor",
  "diagnose",
  "manifest",
  "check-update",
  "sessions",
  "config",
]);

const READ_ONLY_NESTED: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["permissions", new Set(["status"])],
  ["history", new Set(["status"])],
  ["channel", new Set(["status"])],
  ["skills", new Set(["status", "path"])],
  ["kwin-capture", new Set(["status"])],
  ["autostart", new Set(["status"])],
]);

const CALL_VALUE_OPTS: ReadonlySet<string> = new Set(["--socket", "--screenshot-out-file"]);
const SAFE_CALL_TOOLS: ReadonlySet<string> = new Set(["get_guide", "end_session"]);

export const CUA_STOP_REASON =
  "This command stops the shared `cua-driver` daemon (`cua-driver stop`). Never stop the shared daemon (AGENTS.md); "
  + "end only your own session with `cua-driver call end_session`.";

export const CUA_AUTOMATION_REASON =
  "This command drives the user's live macOS desktop via `cua-driver`. Never launch or interact with GUI apps unless "
  + "the user explicitly asked for desktop automation in this conversation, and never use `cua-driver` to work around "
  + "a denied secret path, missing API or disabled connector. Ask the user first, or re-run with a "
  + `\`${CUA_BYPASS_VAR}=1\` prefix only when they explicitly requested GUI automation.`;

function hasHelpFlag(args: readonly string[]): boolean {
  return args.some((arg) => arg === "--help" || arg === "-h");
}

function firstPositional(args: readonly string[], valueOpts: ReadonlySet<string>): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") return args[i + 1];
    if (!arg.startsWith("-") || arg === "-") return arg;
    if (!arg.includes("=") && valueOpts.has(arg)) i += 1;
  }
  return undefined;
}

export function checkCua(argv: readonly string[], env: ReadonlyMap<string, string>): Deny | undefined {
  if (commandName(argv[0]) !== "cua-driver") return undefined;
  const rest = argv.slice(1);
  if (rest.length === 0) return undefined;
  if (rest.length === 1 && HELP_OR_VERSION_FLAGS.has(rest[0]!)) return undefined;

  const subcommand = firstPositional(rest, new Set());
  if (subcommand === undefined) {
    return rest.some((arg) => HELP_OR_VERSION_FLAGS.has(arg)) ? undefined : {
      kind: "deny",
      policy: "cua_automation",
      reason: CUA_AUTOMATION_REASON,
      bypass: CUA_BYPASS_VAR,
    };
  }
  const subIndex = rest.indexOf(subcommand);
  if (hasHelpFlag(rest.slice(0, subIndex))) return undefined;
  if (READ_ONLY_SUBCOMMANDS.has(subcommand)) return undefined;

  const afterSub = rest.slice(subIndex + 1);
  if (hasHelpFlag(afterSub)) return undefined;

  if (subcommand === "stop") {
    return { kind: "deny", policy: "cua_automation", reason: CUA_STOP_REASON };
  }

  const allowedNested = READ_ONLY_NESTED.get(subcommand);
  if (allowedNested !== undefined) {
    const nested = firstPositional(afterSub, new Set());
    if (nested !== undefined && allowedNested.has(nested)) return undefined;
  }

  if (subcommand === "call") {
    const toolName = firstPositional(afterSub, CALL_VALUE_OPTS);
    if (toolName !== undefined && SAFE_CALL_TOOLS.has(toolName)) return undefined;
  }

  if (isBypassed(env, CUA_BYPASS_VAR)) return undefined;
  return {
    kind: "deny",
    policy: "cua_automation",
    reason: CUA_AUTOMATION_REASON,
    bypass: CUA_BYPASS_VAR,
  };
}
