// Structural destructive-command checks, read from a resolved argv.
//
// Static prefix rules miss `git -C . push --force`, `git -c a=b push -f` and
// `rm -r -f x`. These checks skip git's global options to reach the
// subcommand and read flags in any order or grouping.
//
// - git/dotfiles push with --force, --force-with-lease, -f (alone or grouped,
//   -uf) or a +refspec.
// - rm with recursive (-r, -R, --recursive) and force (-f, --force).
// - git/dotfiles add sweeps (-A, --all, `.`), which stage unintended changes.
// - `bb thread interactions approve|grant|respond`, which would let an agent
//   resolve its own approval prompt.

import { BB_COMMANDS, commandName } from "./shell.ts";
import { rawHttpWriteUrls } from "./github.ts";
import { isBypassed } from "./secret-paths.ts";
import type { Ask, Decision, Deny } from "./policy.ts";

export { BB_COMMANDS };

export const WIPE_BYPASS_VAR = "WIPE_OK";

const GIT_COMMANDS: ReadonlySet<string> = new Set(["git", "dotfiles"]);
const HOOK_ENV_COMMANDS: ReadonlySet<string> = new Set(["git", "dotfiles", "hk", "dhk", "lefthook", "pre-commit"]);
const SKIP_ENV_COMMANDS: ReadonlySet<string> = new Set(["git", "dotfiles", "pre-commit"]);

// git global options that take the next word as their value.
const GIT_VALUE_OPTS: ReadonlySet<string> = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
  "--exec-path",
]);

const COMMIT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-m",
  "--message",
  "-F",
  "--file",
  "-C",
  "--reuse-message",
  "-c",
  "--reedit-message",
  "--fixup",
  "--squash",
  "-t",
  "--template",
  "--author",
  "--date",
  "--cleanup",
  "-u",
  "--untracked-files",
  "--trailer",
  "-S",
  "--gpg-sign",
  "--pathspec-from-file",
]);
const COMMIT_VALUE_SHORTS: ReadonlySet<string> = new Set(["m", "F", "C", "c", "t", "u", "S"]);
const NO_VERIFY_SUBCOMMANDS: ReadonlySet<string> = new Set(["push", "merge", "cherry-pick", "am", "rebase"]);
const CONFIG_MUTATE_FLAGS: ReadonlySet<string> = new Set([
  "--unset",
  "--unset-all",
  "--replace-all",
  "--add",
  "--remove-section",
]);
const CONFIG_MUTATE_SUBCOMMANDS: ReadonlySet<string> = new Set(["set", "unset"]);
const CONFIG_READ_SUBCOMMANDS: ReadonlySet<string> = new Set(["get", "list"]);
const CONFIG_VALUE_FLAGS: ReadonlySet<string> = new Set(["-f", "--file", "--blob", "--type", "--value"]);

export const FORCE_PUSH_REASON =
  "force-pushes, which rewrites remote history. Ask the user to run the push.";
export const RM_REASON =
  "is a recursive force delete. Outside temporary directories, move the target with `trash`; inside them, leave it for system cleanup.";
export const ADD_SWEEP_REASON =
  "stages sweepingly (git add -A/--all/.), which picks up unintended changes. Stage explicit paths, or stage hunks with `git hunks add`.";
export const HOOK_BYPASS_REASON =
  "bypasses git/hk/lefthook/husky/pre-commit hooks (--no-verify, hook skip env, core.hooksPath override, or commit-tree). Fix the underlying check instead of skipping gates.";
export const DOTFILES_CLEAN_REASON =
  "runs `dotfiles clean` with -f/-x against the home-directory work-tree (~), which deletes untracked or ignored files across $HOME. Use `dotfiles clean -n` to inspect, or `trash` explicit paths.";
export const APPROVAL_BYPASS_REASON =
  "resolves a pending BB approval (bb thread interactions approve/grant/respond). Approvals are the user's; ask them to resolve it in BB.";
export const WORKTREE_WIPE_REASON =
  `discards uncommitted or stashed work (reset --hard/--merge, clean -f/-x, tree-wide checkout/restore, or stash drop/clear). Confirm before discarding, or prefix with \`${WIPE_BYPASS_VAR}=1\` if the user explicitly asked to wipe it.`;

/** Subcommand and its args after git's global options, or undefined. */
export function gitSubcommand(args: readonly string[]): readonly [string, readonly string[]] | undefined {
  let i = 0;
  while (i < args.length && args[i]!.startsWith("-")) i += GIT_VALUE_OPTS.has(args[i]!) ? 2 : 1;
  if (i >= args.length) return undefined;
  return [args[i]!, args.slice(i + 1)];
}

export function isGitCommand(argv: readonly string[]): boolean {
  return GIT_COMMANDS.has(commandName(argv[0]));
}

/** `git commit` / `dotfiles commit` after global options. */
export function isCommit(argv: readonly string[]): boolean {
  if (!isGitCommand(argv)) return false;
  return gitSubcommand(argv.slice(1))?.[0] === "commit";
}

const FORCE_PUSH_FLAGS: ReadonlySet<string> = new Set(["--force", "--force-with-lease"]);

function isForcePush(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === "--") break;
    if (FORCE_PUSH_FLAGS.has(arg.split("=", 1)[0]!)) return true;
    if (arg.startsWith("-") && !arg.startsWith("--") && arg.slice(1).includes("f")) return true;
  }
  return args.some((arg) => arg !== "--" && arg.startsWith("+"));
}

const APPROVAL_VERBS: ReadonlySet<string> = new Set(["approve", "grant", "respond"]);
const BB_INTERACTION_API_RE = /(?:^|\/)api\/v1\/threads\/[^/]+\/interactions(?:\/|$)/i;

/** `bb [global flags] thread interactions approve|grant|respond ...` */
function isApprovalBypass(argv: readonly string[]): boolean {
  const positionals = argv.slice(1).filter((arg) => !arg.startsWith("-"));
  const thread = positionals.indexOf("thread");
  return thread !== -1 && positionals[thread + 1] === "interactions" && APPROVAL_VERBS.has(positionals[thread + 2] ?? "");
}

function isRawHttpInteractionBypass(argv: readonly string[]): boolean {
  return rawHttpWriteUrls(argv).some((url) => BB_INTERACTION_API_RE.test(url));
}

function isRecursiveForceRm(args: readonly string[]): boolean {
  let recursive = false;
  let force = false;
  for (const arg of args) {
    if (arg === "--") break;
    if (arg === "--recursive") recursive = true;
    else if (arg === "--force") force = true;
    else if (arg.startsWith("-") && !arg.startsWith("--")) {
      if (arg.includes("r") || arg.includes("R")) recursive = true;
      if (arg.includes("f")) force = true;
    }
  }
  return recursive && force;
}

function isAddSweep(args: readonly string[]): boolean {
  let options = true;
  for (const arg of args) {
    if (options && arg === "--") options = false;
    else if (arg === "." || arg === "./") return true;
    else if (options && arg === "--all") return true;
    else if (options && arg.startsWith("-") && !arg.startsWith("--") && arg.slice(1).includes("A")) return true;
  }
  return false;
}

function hasHooksPathOverride(args: readonly string[]): boolean {
  let i = 0;
  while (i < args.length && args[i]!.startsWith("-")) {
    const arg = args[i]!;
    const lower = arg.toLowerCase();
    if (arg === "-c" || arg === "--config-env") {
      const next = (args[i + 1] ?? "").toLowerCase();
      if (next === "core.hookspath" || next.startsWith("core.hookspath=")) return true;
      i += 2;
      continue;
    }
    if (lower.startsWith("-ccore.hookspath") || lower.startsWith("--config-env=core.hookspath=")) return true;
    i += GIT_VALUE_OPTS.has(arg) ? 2 : 1;
  }
  return false;
}

function isCommitHookBypass(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (arg === "--no-verify") return true;
    if (COMMIT_VALUE_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("-") && !arg.startsWith("--")) {
      for (const ch of arg.slice(1)) {
        if (ch === "n") return true;
        if (COMMIT_VALUE_SHORTS.has(ch)) break;
      }
    }
  }
  return false;
}

function hasNoVerifyFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (arg === "--no-verify") return true;
    if (arg === "-m" || arg === "--message" || arg === "-o" || arg === "--push-option") i += 1;
  }
  return false;
}

function isHooksPathConfigWrite(args: readonly string[]): boolean {
  let mutatingFlag = false;
  let removeSectionFlag = false;
  const positionals: string[] = [];
  let options = true;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (options && arg === "--") {
      options = false;
      continue;
    }
    if (options && arg.startsWith("-")) {
      if (CONFIG_MUTATE_FLAGS.has(arg)) mutatingFlag = true;
      if (arg === "--remove-section") removeSectionFlag = true;
      if (CONFIG_VALUE_FLAGS.has(arg)) i += 1;
      continue;
    }
    positionals.push(arg);
  }
  const first = (positionals[0] ?? "").toLowerCase();
  if (CONFIG_READ_SUBCOMMANDS.has(first)) return false;
  if (first === "remove-section" || removeSectionFlag) {
    const target = (first === "remove-section" ? positionals[1] : positionals[0])?.toLowerCase();
    return target === "core" || target === "core.hookspath";
  }
  if (CONFIG_MUTATE_SUBCOMMANDS.has(first)) {
    return (positionals[1] ?? "").toLowerCase() === "core.hookspath";
  }
  if (first !== "core.hookspath") return false;
  return mutatingFlag || positionals.length >= 2;
}

function isDisableValue(value: string | undefined): boolean {
  if (value === undefined) return false;
  const norm = value.trim().toLowerCase();
  return norm === "0" || norm === "false";
}

function isNonEmpty(value: string | undefined): boolean {
  return value !== undefined && value.trim() !== "";
}

const HOOKS_PATH_PARAM_RE = /(?:^|[\s'"])core\.hookspath(?=[='"\s]|$)/i;

function hasGitHooksPathEnv(env: ReadonlyMap<string, string>): boolean {
  for (const [key, value] of env) {
    if (key.startsWith("GIT_CONFIG_KEY_") && value.trim().toLowerCase() === "core.hookspath") return true;
  }
  const params = env.get("GIT_CONFIG_PARAMETERS");
  return params !== undefined && HOOKS_PATH_PARAM_RE.test(params);
}

function hasHookBypassEnv(env: ReadonlyMap<string, string>, name: string): boolean {
  if (isDisableValue(env.get("HUSKY")) || isDisableValue(env.get("HK")) || isDisableValue(env.get("LEFTHOOK"))) {
    return true;
  }
  if (SKIP_ENV_COMMANDS.has(name) && isNonEmpty(env.get("SKIP"))) return true;
  for (const [key, value] of env) {
    if (!isNonEmpty(value)) continue;
    if (key.startsWith("HK_SKIP") || key.startsWith("LEFTHOOK_SKIP") || key.startsWith("HUSKY_SKIP")) return true;
    if (key === "LEFTHOOK_EXCLUDE") return true;
  }
  return GIT_COMMANDS.has(name) && hasGitHooksPathEnv(env);
}

function deny(policy: "destructive" | "git_add_sweep" | "git_hook_bypass" | "approval_bypass", detail: string): Deny {
  return { kind: "deny", policy, reason: `This command ${detail}` };
}

function isHardReset(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === "--") break;
    if (arg === "--hard" || arg === "--merge") return true;
  }
  return false;
}

function isForceClean(args: readonly string[]): boolean {
  let dryRun = false;
  let forceOrIgnored = false;
  for (const arg of args) {
    if (arg === "--") break;
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--force") forceOrIgnored = true;
    else if (arg.startsWith("-") && !arg.startsWith("--")) {
      const flags = arg.slice(1);
      if (flags.includes("n")) dryRun = true;
      if (flags.includes("f") || flags.includes("x") || flags.includes("X")) forceOrIgnored = true;
    }
  }
  return forceOrIgnored && !dryRun;
}

const CHECKOUT_VALUE_FLAGS: ReadonlySet<string> = new Set(["-b", "-B", "--orphan", "--conflict", "--pathspec-from-file"]);
const RESTORE_VALUE_FLAGS: ReadonlySet<string> = new Set(["-s", "--source", "--conflict", "--pathspec-from-file"]);

function isTreeWideCheckout(args: readonly string[]): boolean {
  let options = true;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (options && arg === "--") {
      options = false;
      continue;
    }
    if (options && arg.startsWith("-")) {
      if (arg === "--force") return true;
      if (!arg.startsWith("--") && arg.slice(1).includes("f")) return true;
      if (CHECKOUT_VALUE_FLAGS.has(arg)) i += 1;
      continue;
    }
    if (arg === "." || arg === "./") return true;
  }
  return false;
}

function isTreeWideRestore(args: readonly string[]): boolean {
  let options = true;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (options && arg === "--") {
      options = false;
      continue;
    }
    if (options && arg.startsWith("-")) {
      if (RESTORE_VALUE_FLAGS.has(arg)) i += 1;
      continue;
    }
    if (arg === "." || arg === "./") return true;
  }
  return false;
}

function isStashDrop(args: readonly string[]): boolean {
  const first = args.find((arg) => !arg.startsWith("-"));
  return first === "drop" || first === "clear";
}

function wipeAsk(): Ask {
  return { kind: "ask", policy: "worktree_wipe", tier: 2, reason: `This command ${WORKTREE_WIPE_REASON}` };
}

export function checkWorktreeWipe(
  argv: readonly string[],
  env: ReadonlyMap<string, string> = new Map(),
): Decision | undefined {
  const name = commandName(argv[0]);
  if (!GIT_COMMANDS.has(name)) return undefined;
  const sub = gitSubcommand(argv.slice(1));
  if (!sub) return undefined;
  const [verb, args] = sub;
  if (verb === "clean" && isForceClean(args)) {
    if (name === "dotfiles") return deny("destructive", DOTFILES_CLEAN_REASON);
    return isBypassed(env, WIPE_BYPASS_VAR) ? undefined : wipeAsk();
  }
  if (isBypassed(env, WIPE_BYPASS_VAR)) return undefined;
  if (verb === "reset" && isHardReset(args)) return wipeAsk();
  if (verb === "checkout" && isTreeWideCheckout(args)) return wipeAsk();
  if (verb === "restore" && isTreeWideRestore(args)) return wipeAsk();
  if (verb === "stash" && isStashDrop(args)) return wipeAsk();
  return undefined;
}

export function checkDestructive(argv: readonly string[], env: ReadonlyMap<string, string> = new Map()): Deny | undefined {
  const name = commandName(argv[0]);
  if (HOOK_ENV_COMMANDS.has(name) && hasHookBypassEnv(env, name)) return deny("git_hook_bypass", HOOK_BYPASS_REASON);
  if (GIT_COMMANDS.has(name)) {
    const rest = argv.slice(1);
    if (hasHooksPathOverride(rest)) return deny("git_hook_bypass", HOOK_BYPASS_REASON);
    const sub = gitSubcommand(rest);
    if (sub?.[0] === "commit" && isCommitHookBypass(sub[1])) return deny("git_hook_bypass", HOOK_BYPASS_REASON);
    if (sub?.[0] === "commit-tree") return deny("git_hook_bypass", HOOK_BYPASS_REASON);
    if (sub?.[0] === "config" && isHooksPathConfigWrite(sub[1])) return deny("git_hook_bypass", HOOK_BYPASS_REASON);
    if (sub && NO_VERIFY_SUBCOMMANDS.has(sub[0]) && hasNoVerifyFlag(sub[1])) {
      return deny("git_hook_bypass", HOOK_BYPASS_REASON);
    }
    if (sub?.[0] === "push" && isForcePush(sub[1])) return deny("destructive", FORCE_PUSH_REASON);
    if (sub?.[0] === "add" && isAddSweep(sub[1])) return deny("git_add_sweep", ADD_SWEEP_REASON);
  } else if (name === "rm" && isRecursiveForceRm(argv.slice(1))) {
    return deny("destructive", RM_REASON);
  } else if (BB_COMMANDS.has(name) && isApprovalBypass(argv)) {
    return deny("approval_bypass", APPROVAL_BYPASS_REASON);
  } else if (isRawHttpInteractionBypass(argv)) {
    return deny("approval_bypass", APPROVAL_BYPASS_REASON);
  }
  return undefined;
}
